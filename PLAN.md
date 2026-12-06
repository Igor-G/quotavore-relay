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
  Tokenhog notices a dropped batch, because the hub refuses the batch after it (each batch says
  where it starts and ends), and sends it again.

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

## Relay API (v1)

This section is the contract between the relay and Tokenhog.

**Conventions**
- IDs and keys are lowercase hex. A `box` is 32 hex characters (128 bits), a `machine_id` 16
  (64 bits), and a key 64 (256 bits).
- A key hash is `sha256(utf8(key_hex))` as lowercase hex. The relay stores only hashes.
- The key goes in `Authorization: Bearer <key_hex>`. The read key `R` belongs to the hub; the send
  key `S` belongs to one machine and comes with `X-Machine: <machine_id>`. A missing or malformed
  key, or a missing `X-Machine`, is `401`; a malformed `X-Machine` is `400`.
- `GET /v1` answers `{"relay": "tokenhog", "v": 1}`, for checking a relay URL.
- Sealed data travels as standard base64 inside JSON. The relay never looks inside it.
- Errors are `{"error": "<code>"}` with the HTTP status:

  | Status | Code | Meaning |
  |---|---|---|
  | 400 | `bad_request` | Malformed |
  | 401 | `unauthorized` | Missing or wrong key |
  | 404 | `not_found` | |
  | 413 | `too_large` | |
  | 415 | `json_only` | A JSON body sent without `Content-Type: application/json` |
  | 409 | `conflict` | Already there (an invite request ID, an answer), or a key that has another role |
  | 429 | `rate_limited` | |
  | 507 | `full` | The machine or box is at its cap: keep the data, try later |

  Anything else, including `500 {"error": "internal"}` and Cloudflare's own errors, means "try
  again later".

### Mailbox (one Durable Object per box)

| Call | Key | Body → response |
|---|---|---|
| `POST /v1/box` | none, limited per address (3 a day), from everyone (60 an hour) and in boxes alive (1,500) | `{"read_hash"}` → 201 `{"box"}`; `507` when the relay holds its maximum of boxes |
| `DELETE /v1/box/{box}` | R | → 204. Deletes everything |
| `PUT /v1/box/{box}/machines/{machine_id}` | R | `{"send_hash"}` → 204. Registers a machine, or changes its key |
| `DELETE /v1/box/{box}/machines/{machine_id}` | R | → 204. Revokes it and drops its queued items and receipts |
| `POST /v1/box/{box}/in` | S | `{"data"}` (sealed batch, ≤ 1 MiB decoded) → 201 `{"seq", "receipts": [{"seq", "data"}]}`. `seq` is the box's own counter |
| `GET /v1/box/{box}/receipts` | S | → 200 `{"receipts": [{"seq", "data"}]}`. For a machine with nothing to send |
| `POST /v1/box/{box}/receipts/ack` | S | `{"upto"}` → 204. Deletes this machine's receipt if its `seq ≤ upto`. Tokenhog 0.6 doesn't call it: a receipt is replaced by the next |
| `GET /v1/box/{box}/in?after={seq}` | R | → 200 `{"items": [{"seq", "machine", "data"}], "more"}`. Oldest first, at most 1 MiB per response (always at least one item) |
| `POST /v1/box/{box}/done` | R | `{"upto", "receipts": {"<machine_id>": "<data>"}}` → 204. Deletes items with `seq ≤ upto` and replaces each machine's receipt, in one transaction |
| `GET /v1/box/{box}/ws` | R | WebSocket upgrade. The relay sends `{"n": <items waiting>, "e": <invite requests waiting>}` on connect and whenever either arrives. It answers the text `ping` with `pong`. It hibernates while idle |

**Limits, checked inside the Durable Object so they hold exactly:**
- Per machine: 1 MiB of queued items and 100 items. Over that, `507`.
- Per box: 32 machines; 2 MiB for waiting items, receipts and invite requests with their replies,
  together; a database of at most 3 MiB. Over that, `507`. A `done` whose
  receipts don't fit is refused whole: nothing is deleted.
- Per box, 2,000 writes an hour (sends, `done`, acks, machine and invite changes), counted in
  memory; over that, `429`.
- Receipts: at most 16 KiB each, one per machine: a new one replaces the last in place (one row
  written). A receipt says everything the hub has from the machine, so only the newest matters. A
  receipt for a machine that isn't registered is dropped.
- Sequence numbers come from the clock (microseconds, or one more than the last), so no counter is
  written per batch. No indexes: a box holds a few dozen rows, and every index entry is another row
  written on Cloudflare's free plan.
- Expiry: items and receipts older than 7 days are deleted by an alarm.
- Abandoned boxes: a box whose hub hasn't called for 90 days deletes itself.
- Every call from the hub updates "hub last seen" (written at most once a day).
- At most 4 WebSockets per box; a new one closes the oldest.
- The Worker rejects malformed IDs, a missing key and oversized bodies before it wakes a mailbox.

### Nameplates, for pairing across the internet

A nameplate is a small number that lets two machines meet, a decimal from 1 to 9999. It lives
10 minutes and carries one pairing attempt. The code the user types is the nameplate plus today's
short code, for example `42-K7QM-4TZP`. Only `42` reaches the relay. The rest is the SPAKE2
password, so the relay sees only random-looking bytes. A relay that sits in the middle gets one
guess per attempt, like anyone else; this is how magic-wormhole does it.

| Call | Key | Body → response |
|---|---|---|
| `POST /v1/box/{box}/nameplate` | R | → 201 `{"nameplate"}`. The relay remembers which box owns it |
| `POST /v1/nameplate/{n}/{side}` | `side=hub`: R of the owning box; `side=joiner`: none | `{"data", "to"?}` (≤ 4 KiB decoded) → 201 `{"i"}`. `to`, hub side only: a joiner's tag (16 hex) |
| `GET /v1/nameplate/{n}/{side}?after={i}` | as above | → 200 `{"msgs": [{"i", "data", "from"?}]}`. The messages the **other** side posted after `i`. The hub gets each joiner message's `from` tag; a joiner gets the hub messages addressed `to` it or to no one |
| `DELETE /v1/nameplate/{n}` | R of the owning box | → 204 |

- **Joiner tags.** Anyone can post on the joiner side, so a stranger may post first. Each joining
  address (IPv4, or IPv6 /64) gets a tag on that nameplate: 64 bits of a hash of the nameplate, its
  creation time and the hashed address. Tags differ between nameplates, and say nothing about the
  address. The hub sees which tag sent each message and can answer one joiner with `to`, so a
  stranger's message doesn't spoil the real joiner's exchange. A hub that never sends `to` works as
  before: every joiner sees all its messages.
- At most 2 messages per joiner tag, 32 from the joiner side in all, and 64 from the hub side. Over
  that `404`, as for an expired or deleted nameplate.
- The hub side is limited per address like the joiner side, and a wrong hub key gets `404` like a
  nameplate that doesn't exist, so neither side can be used to find live nameplates.
- A box holds at most 2 live nameplates; creating a third deletes the oldest.
- The joiner side needs no key, so its calls are limited per address: 20 messages an hour, and 60
  calls (reads and messages) a minute, so nameplates can't be scanned.
- **The exchange:**
  1. The joiner sends `{"t": "pake", "msg"}`.
  2. The hub answers `{"t": "pake", "msg"}`.
  3. The joiner sends `{"t": "hello", "sealed"}`, sealed with the key agreed through SPAKE2, AAD
     `pair:<nameplate>`.
  4. The hub answers `{"t": "reply", "sealed"}`, or `{"t": "fail"}`.

  Each message is JSON, sent base64-encoded as the nameplate message's `data`.
- **The relay URL for joining** is the official relay unless the joiner gives `--relay URL`. A
  self-hosted hub shows its relay in the join line.

### Invites, for machines that join by themselves

The hub can give out an invite (in Tokenhog, a private skill on the user's claude.ai account). It
holds a secret `E` and the hub's X25519 public key. The invite key is `hex(derive("relay-enroll", E))`,
and the relay stores its hash, like other keys. A machine with the invite leaves one sealed request
under a random ID; the hub answers under the same ID. The request is sealed to the hub's public key
and the answer to the machine's one-time key, so the relay can read neither.

| Call | Key | Body → response |
|---|---|---|
| `PUT /v1/box/{box}/enroll` | R | `{"enroll_hash"}` → 204. Sets the invite's key; a different one drops the old one's requests. `409` if it's the read key or a send key |
| `DELETE /v1/box/{box}/enroll` | R | → 204. Removes it and drops its requests |
| `POST /v1/box/{box}/enroll` | the invite key | `{"id", "data"}` (`id` 32 hex, `data` ≤ 4 KiB decoded) → 201. `409` if the ID is taken; `507` with 8 waiting or 16 kept |
| `GET /v1/box/{box}/enroll/{id}` | the invite key | → 200 `{"reply": <data> or null}` |
| `GET /v1/box/{box}/enrollments` | R | → 200 `{"items": [{"id", "data"}]}`. Requests not answered yet |
| `POST /v1/box/{box}/enroll/{id}/reply` | R | `{"data"}` (≤ 16 KiB decoded) → 204. Once per request: `409` after that |

- `409` is `conflict` in the error table.
- Requests and answers are deleted an hour after the request (the box wakes up for it).
- A box keeps at most 16 requests, answered or not, so 16 an hour. That's counted after the
  invite key is checked: a caller without it writes nothing, and there is no per-address limit
  (it would have to write before checking the key).
- Each key has one role: a machine's send key can't be the read key, the invite key or another
  machine's (`409`), nor the invite key one of those.
- The WebSocket message also says how many requests wait: `{"n", "e"}`.
- A box without an invite answers `401` to the invite calls; one that doesn't exist, `404`.

### What Tokenhog puts inside the sealed data

- **Batches:** a machine → hub batch is sealed with `machine_key`, AAD `tokenhog-v1:ingest:<machine_id>`.
  The plaintext is the existing envelope `{"ts", "body"}` with `body.batch` added, compressed with
  zstd. A plaintext that starts with `{` is uncompressed JSON. Anything else is a zstd frame.
- **Receipts:** a hub → machine receipt is sealed with `machine_key`, AAD
  `tokenhog-v1:ingest-ok:<machine_id>`. It carries `{"batches": [...], "urls": [...], "relay": {...}}`.
- **Freshness:** a relayed batch is accepted at any age. The hub ignores a `batch` that isn't higher
  than the last one it imported from that machine.

**How the hub collects:** it holds the WebSocket open while awake. It collects on connect and when
told to. If the socket can't stay open, it polls every 15 minutes.

**First sync over the relay:** a new machine sends only rows from its last 3 days, in batches of at
most 1 MiB, one batch waiting at a time while the relay is full. Older history stays on that
machine.

**How often machines send:** at most every 30 minutes while there's something new. The hub
collects at most every 30 minutes, so batches that arrive meanwhile are collected together.

## How Tokenhog chooses where to send

For each batch:
1. **The relay first.**
2. **Direct if the relay refuses or is unreachable,** to the hub's addresses, as today.
3. **Neither works:** keep the data locally. The watermark doesn't move, so nothing is lost.
   Try again later.

The hub runs both: its direct HTTP server, and a relay client while a box exists.

**Sandboxes:** an optional SessionEnd hook (`tokenhog flush --relay`) sends what that session used
before the sandbox stops.

## Later: applying recommendations on other machines

Today a recommendation is applied on the machine where you click Apply. A hub sees every machine's
recommendations but can't apply them elsewhere. The relay's receipts give the hub a sealed channel
back to each machine, so the hub could ask a machine to apply one. Because Claude Code settings can
include hooks, which run commands, this channel must never carry settings themselves:

- **Off by default.** It's turned on separately on each machine ("let my main machine apply
  recommendations here").
- **Only Tokenhog's own recommendation IDs travel.** The machine rebuilds the change from its own
  rules and its own data. The hub never sends file paths, values or commands. If the machine doesn't
  find that recommendation in its own data, it refuses.
- **Recorded and undoable on that machine,** with a note saying which hub asked. Undo stays local.
- **Sessions with no Tokenhog inside** (Claude Code on the web, short-lived sandboxes) are out of
  reach. For those, a recommendation can offer to write the project's committed
  `.claude/settings.json` instead, which travels with the repository.

## Abuse and cost

**Abuse controls:**
- Creating boxes (3 a day) and joiner messages are limited per address (IPv4, or IPv6 /48), by a
  small Durable Object per hashed address. Box creation is also capped for everyone together (60 an
  hour) and in boxes alive (1,500, counted by one Durable Object), so the account's storage can't be
  filled. A box that fails to start gives its place back.
- Every call (per IPv4 or IPv6 /64), and nameplate calls on either side (per IPv4 or IPv6 /48), are
  also limited per address with Cloudflare's rate limiting binding (300 and 60 a minute): counted in
  memory, without storage.
- The relay answers only at its own hostname (no workers.dev or preview address), so a zone
  rate-limiting rule sees every request.
- Per box: a byte budget that covers receipts and invite requests too, a database ceiling, and an
  hourly write allowance. Deleting nothing writes nothing.
- JSON bodies need `Content-Type: application/json`, so a web page can't call the relay through its
  visitors' browsers (that needs a CORS preflight, which the relay never answers).
- Size caps above.
- The Worker rejects oversized bodies and malformed IDs before waking a mailbox.
- Nothing is logged beyond Cloudflare's defaults.

**Cloudflare free tier:**
- **Limits:** 100k Worker requests a day, 100k Durable Object requests a day, 100k rows written a
  day, 5 GB stored.
- **Each user needs:** with the WebSocket design, a few hundred requests a day for one hub and two
  machines. Rows written are tighter: about 15 per batch, so a machine sending all day writes about
  1,500.
- **So:** one person's own relay is free. On Free, the shared relay at `relay.tokenhog.dev` fits a
  few dozen machines a day.
- **Beyond that:** the Workers Paid plan, $5 a month, covers far more (rows written are billed, not
  capped); raise `MAX_BOXES` with it. Until then, when a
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
