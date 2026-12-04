# Tokenhog relay: protocol plan

Status: decisions made (see below). Nothing here is built yet.

## Decisions

1. **Hosting:** Cloudflare Workers + Durable Objects on the free plan, at `relay.tokenhog.dev`
   (a Workers custom domain; the `tokenhog.dev` zone is on Cloudflare).
2. **The relay is the main way to send.** Direct connections to the hub stay as the fallback, and
   for pairing on the same network.
3. **Personal use only for now.** No team features.
4. **No full history over the relay:** a new machine sends at most its last 3 days. Older history
   stays on that machine.
5. **Address:** `https://relay.tokenhog.dev`. Machines learn it from sealed hub messages, so it can
   change later without breaking anything.

## Goal

Let a Tokenhog machine send its usage to its hub when the two can't reach each other directly:
different networks, cloud sandboxes, a laptop on the road. The data passes through the relay and is
held there until the hub collects it. The relay is trusted with availability only.
- **It can't read or change data.** Everything is sealed end-to-end with the keys from pairing, as today.
- **It never learns who you are.** There are no accounts, emails or names.
- **What it can do:** see sizes, timing and IP addresses, and refuse, delay or drop messages.
  Tokenhog notices a dropped batch, because no receipt comes back, and sends it again.

The relay is the main path. Direct connections to the hub stay as the fallback: for example when
the relay refuses (its free daily limits are shared by every user and reset at 00:00 UTC), or is
unreachable.

## Non-goals

- Direct connections set up through the relay (hole punching). The hub is often asleep, sandboxes
  are short-lived, and the data is small, so holding and forwarding is simpler and covers more cases.
- Any processing of usage on the relay. It stores opaque bytes and counts them.

## Sizes this is designed for

Tokenhog ships counts (tokens, models, timings, tool names and sizes), never prompts or outputs.
- **Daily volume:** heavy use is a few MB a day raw, a few hundred KB compressed.
- **First sync:** a machine's whole history can be tens of MB compressed.
- **What the relay normally holds:** next to nothing, because a hub that's awake collects within
  seconds.

## Pieces

| Piece | Where | What it is |
|---|---|---|
| Relay | new repo `tokenhog-relay` | A Cloudflare Worker (HTTP front door) plus one Durable Object per hub (the mailbox), in TypeScript |
| Relay transport | this repo, `ship.rs` / `hub.rs` | A second way to send and collect, next to direct HTTP |
| Internet pairing | both | Short codes that meet on the relay instead of the local network |

TypeScript because Workers run it natively. The relay never decrypts, so it needs no crypto beyond
SHA-256 (WebCrypto). Self-hosting means deploying the same Worker to your own Cloudflare account
(`wrangler deploy`). The free tier covers one person indefinitely.

## Identities and keys

All of these are derived or random. None is a name.

| Value | Made by | Relay sees | Purpose |
|---|---|---|---|
| `box` | hub, random 128-bit | yes | Mailbox ID, one per hub |
| `R` (read key) | hub, random 256-bit | SHA-256(R) only | Proves the hub owns the box: read, delete, register machines |
| `machine_id` | hub at pairing (as today, random 64-bit) | yes | Per-machine queues and caps |
| `S_m` (send key) | `derive("relay-send", machine_key)` | SHA-256(S_m) only | Lets one machine post to the box. The hub can compute it and needs no new secret |
| `machine_key` | hub at pairing (as today) | never | Seals everything between that machine and the hub |

- **Revoking a machine:** the hub deletes the machine's registration on the relay.
- **If the relay's storage leaks:** an attacker gets hashes, IDs and sealed bytes.

## Messages

The sealing format is unchanged: XChaCha20-Poly1305, with AAD from `wire::aad(kind, machine_id)`.
Three changes in Tokenhog:

1. **Compress before sealing.** Add `"enc": "zstd"` to the sealed envelope. Sealed bytes don't
   compress, and today's batches don't compress before sealing. This helps direct connections too.
2. **Freshness.** `open_json` rejects anything more than 10 minutes from the hub's clock. Relayed
   batches can be days old, so a relayed message instead carries `batch` (a per-machine counter,
   strictly increasing). The hub keeps the highest it has seen per machine and ignores older or
   repeated ones. Replays were already harmless, because imports are idempotent upserts. The counter
   just stops wasted work. Direct connections keep the 10-minute check.
3. **Asynchronous receipts.** Today the hub's sealed reply is the confirmation. Over the relay:
   - The machine remembers which watermarks each `batch` covers.
   - The hub's receipt (`aad("ingest-ok", machine_id)`, sealed) lists the `batch` IDs it imported.
   - Only then does the machine move `ship_state` forward. Anything unconfirmed is sent again.

## Relay API

The Worker routes each request to the mailbox's Durable Object, `box`. Keys go in
`Authorization: Bearer <hex>`. Bodies are raw bytes. Every response is small JSON, except where noted.

| Call | Key | What it does |
|---|---|---|
| `POST /v1/box` | none (rate-limited per IP) | Body `{read_hash}`. Creates a box and returns `{box}` |
| `PUT /v1/box/{box}/m/{machine_id}` | R | Body `{send_hash}`. Registers a machine. `DELETE` revokes it |
| `POST /v1/box/{box}/in` | S_m + header `X-Machine` | Body: one sealed batch (≤ 1 MB). 201 stored, 507 full (keep it locally, try later), 403 unknown. The response carries any receipts waiting for this machine |
| `POST /v1/box/{box}/ack-out` | S_m | Body `{upto}`. Deletes this machine's receipts up to `upto` |
| `GET /v1/box/{box}/ws` | R | WebSocket the hub holds open while awake. The relay sends `{"n": count}` when something arrives. It hibernates while idle, which costs nothing |
| `GET /v1/box/{box}/in?after=…` | R | Next waiting batches, at most 4 MB per call, as `[{machine_id, seq, bytes}]` |
| `POST /v1/box/{box}/done` | R | Body `{upto: {machine_id: seq}, receipts: {machine_id: sealed}}`. Deletes collected batches and queues each machine's sealed receipt, in one transaction |

**Limits, all checked in the Durable Object, so they hold exactly even with many machines at once:**
- **Per machine:** 2 MB stored, 200 items, and 1 MB per batch.
- **Per box:** 32 machines, 16 MB total.
- **Expiry:** after 7 days, set with an alarm.
- **Abandoned boxes:** a box whose hub hasn't connected for 90 days is deleted.
- **Ephemeral sandboxes:** a machine flagged as one at registration may go 256 KB over its cap with
  a final batch, once a day, so a sandbox's last session isn't lost while the hub sleeps.

**How the hub collects:** it opens the WebSocket on start and on wake. It collects whenever told to,
and once on connect. If the socket can't stay open, it falls back to polling every 15 minutes.

**First sync over the relay:** a new machine sends at most its last 3 days, in batches of at most
1 MB. It sends the next one only after the relay accepts the previous one. Older history stays on
that machine.

**How often machines send:** every 5 minutes while there's something new, plus once at the end of a
session. Not continuously, because each send uses part of the shared free daily limits.

## Internet pairing

Today's short code (`K7QM-4TZP`, 40 bits, SPAKE2) is found with a broadcast on the local network.
Over the relay, the code needs a meeting place, but the relay must not be able to work out the code.
The way magic-wormhole does it:
- **The relay assigns a short number (the "nameplate").** The hub asks for one. The code becomes
  `42-K7QM-4TZP`. Only `42` goes to the relay.
- **The 8-character part is the SPAKE2 password.** It never leaves the two machines. The relay
  forwards the SPAKE2 messages and then the sealed hello and reply. It sees only random-looking
  bytes. A relay that sits in the middle gets one guess per attempt, the same as anyone else.
- **Calls:**
  - `POST /v1/nameplate` (hub, R) returns `{nameplate}`.
  - `POST /v1/nameplate/{n}/msg` and `GET /v1/nameplate/{n}/msg` (both sides): a small exchange,
    at most 4 messages each way.
- **Limits:** a nameplate lasts 10 minutes, allows at most 3 joiner attempts and is used once. On
  top of that, the hub cancels the code after 3 failed hellos, as now.
- **The sealed pairing reply** carries the relay URL and `box`, so a machine that joins this way
  starts out knowing its relay. The relay URL passes the same check as hub addresses (`clean_urls`),
  but must be `https`.

## How Tokenhog chooses where to send

For each batch:
1. **The relay first.**
2. **Direct if the relay refuses or is unreachable,** to the hub's addresses, as today.
3. **Neither works:** keep the data locally. The watermark doesn't move, so nothing is lost.
   Try again later.

The hub runs both: its direct HTTP server, and a relay client while a box exists.

**Sandboxes:** an optional SessionEnd hook (`tokenhog flush --relay`) sends what that session used
before the sandbox stops.

## Abuse and cost

**Abuse controls:**
- Creating boxes is limited per IP address (Cloudflare rate limiting).
- Size caps above.
- The Worker rejects oversized bodies and malformed IDs before waking a mailbox.
- Nothing is logged beyond Cloudflare's defaults.

**Cloudflare free tier:**
- **Limits:** 100k Worker requests a day, 100k Durable Object requests a day, 100k rows written a
  day, 5 GB stored.
- **Each user needs:** with the WebSocket design, a few hundred requests and writes a day for one
  hub and two machines.
- **So:** one person's own relay is free. The shared relay at `relay.tokenhog.dev` fits a few
  hundred active users.
- **Beyond that:** the Workers Paid plan, $5 a month, covers about a thousand. Until then, when a
  daily limit runs out, machines fall back to direct connections or keep their data locally.
- **To confirm:** the per-object storage limit on Free (the docs say both 1 GB and 10 GB) and the
  Durable Object CPU limit on Free.

## Build order

1. **Tokenhog prep, useful without a relay:**
   - zstd before sealing;
   - `batch` counters and asynchronous receipts behind a transport interface;
   - a separate freshness rule for relayed messages.
2. **The relay repo:**
   - the Worker and Durable Object, the API above, caps and alarms;
   - tests with Miniflare;
   - a one-command deploy.
3. **The relay transport in Tokenhog:**
   - `tokenhog relay enable [URL]` on the hub creates the box;
   - pairing replies carry it;
   - the shipper falls back to it.
4. **Internet pairing** with nameplates, in the CLI, the app and the join skill.
5. **Sandboxes:** `relay: always`, the SessionEnd flush, and documentation.
6. **Threat model and self-hosting guide** in both READMEs. Update Tokenhog's privacy section:
   sealed data now passes through the relay.

## Still open

- **Per-object storage on the free plan:** the docs say both 1 GB and 10 GB. Either is far above our
  caps, but check it.
- **Durable Object CPU limit on the free plan:** check it with a load test before launch.
