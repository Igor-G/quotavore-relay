# Quotavore relay: protocol plan

Status: decisions made (see below). Nothing here is built yet.

## Decisions

1. **Hosting:** Cloudflare Workers + Durable Objects on the free plan, at `relay.quotavore.com`
   (a Workers custom domain; the `quotavore.com` zone is on Cloudflare).
2. **The relay is the main way to send.** Direct connections to the hub stay as the fallback, and
   for pairing on the same network.
3. **Personal use only for now.** No team features.
4. **No full history over the relay:** a new machine sends at most its last 3 days. Older history
   stays on that machine.
5. **Address:** `https://relay.quotavore.com`. Machines learn it from sealed hub messages, so it can
   change later without breaking anything.

## Goal

Let a Quotavore machine send its usage to its hub when the two can't reach each other directly:
different networks, cloud sandboxes, a laptop on the road. The data passes through the relay and is
held there until the hub collects it. The relay is trusted with availability only.
- **It can't read or change data.** Everything is sealed end-to-end with the keys from pairing, as today.
- **It never learns who you are.** There are no accounts, emails or names.
- **What it can do:** see sizes, timing and IP addresses, and refuse, delay or drop messages.
  Quotavore notices a dropped batch, because the hub refuses the batch after it (each batch says
  where it starts and ends), and sends it again.

The relay is the main path. Direct connections to the hub stay as the fallback: for example when
the relay refuses (its free daily limits are shared by every user and reset at 00:00 UTC), or is
unreachable.

## Non-goals

- Direct connections set up through the relay (hole punching). The hub is often asleep, sandboxes
  are short-lived, and the data is small, so holding and forwarding is simpler and covers more cases.
- Any processing of usage on the relay. It stores opaque bytes and counts them.

## Sizes this is designed for

Quotavore ships counts (tokens, models, timings, tool names and sizes), never prompts or outputs.
- **Daily volume:** heavy use is a few MB a day raw, a few hundred KB compressed.
- **First sync:** a machine's whole history can be tens of MB compressed.
- **What the relay normally holds:** next to nothing, because a hub that's awake collects within
  seconds.

## Pieces

| Piece | Where | What it is |
|---|---|---|
| Relay | new repo `quotavore-relay` | A Cloudflare Worker (HTTP front door) plus one Durable Object per hub (the mailbox), in TypeScript |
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
Three changes in Quotavore:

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

This section is the contract between the relay and Quotavore.

**Conventions**
- IDs and keys are lowercase hex. A `box` is 32 hex characters (128 bits), a `machine_id` 16
  (64 bits), and a key 64 (256 bits).
- A box ID is `r || tag`: `r = sha256("box-id:" + read_hash)[0:24 hex]` and
  `tag = HMAC-SHA256(BOX_SECRET, r)[0:8 hex]`. The Worker checks the tag in constant time and
  answers `404` for any other ID without waking a Durable Object. Boxes made before 0.7 had random
  IDs; they are gone.
- A key hash is `sha256(utf8(key_hex))` as lowercase hex. The relay stores only hashes.
- The key goes in `Authorization: Bearer <key_hex>`. The read key `R` belongs to the hub; the send
  key `S` belongs to one machine and comes with `X-Machine: <machine_id>`. A missing or malformed
  key, or a missing `X-Machine`, is `401`; a malformed `X-Machine` is `400`.
- `GET /v1` answers `{"relay": "quotavore", "v": 1, "pow": {"bits": N, "day": D}}`, for checking
  a relay URL and for the proof of work a new box needs. `D` is the UTC day number
  (`floor(ms / 86400000)`).
- Sealed data travels as standard base64 inside JSON. The relay never looks inside it.
- Errors are `{"error": "<code>"}` with the HTTP status. A `429` also carries `"until"` (ms since
  the epoch) and a `Retry-After` header (seconds); come back no sooner.

  | Status | Code | Meaning |
  |---|---|---|
  | 400 | `bad_request` | Malformed |
  | 401 | `unauthorized` | Missing or wrong key |
  | 403 | `pow` | `POST /v1/box` without a valid proof of work: `{"error": "pow", "bits", "day"}` |
  | 404 | `not_found` | |
  | 413 | `too_large` | |
  | 415 | `json_only` | A JSON body sent without `Content-Type: application/json` |
  | 409 | `conflict` | Already there (an invite request ID, an answer), or a key that has another role |
  | 429 | `rate_limited` | Too many calls from this address, or wrong keys for this box |
  | 429 | `quota` | The box used its quota for the UTC day; `until` is the next midnight UTC |
  | 429 | `busy` | The relay's daily budget is spent (for boxes of this age); `until` is the next midnight UTC |
  | 503 | `unavailable` | The relay isn't set up to make boxes (no `BOX_SECRET`) |
  | 507 | `full` | The machine or box is at its cap: keep the data, try later |

  Anything else, including `500 {"error": "internal"}` and Cloudflare's own errors, means "try
  again later".

### Mailbox (one Durable Object per box)

| Call | Key | Body → response |
|---|---|---|
| `POST /v1/box` | none: a proof of work, then limited per address (3 a day), from everyone (60 an hour) and in boxes alive (1,500) | `{"read_hash", "day", "nonce"}` → 201 `{"box"}`. `403 pow` without a valid proof, `409` if the box exists, `429` over a limit, `507` when the relay holds its maximum of boxes |
| `DELETE /v1/box/{box}` | R | → 204. Deletes everything |
| `PUT /v1/box/{box}/machines/{machine_id}` | R | `{"send_hash"}` → 204. Registers a machine, or changes its key |
| `DELETE /v1/box/{box}/machines/{machine_id}` | R | → 204. Revokes it and drops its queued items and receipts |
| `POST /v1/box/{box}/in` | S | `{"data"}` (sealed batch, ≤ 1 MiB decoded) → 201 `{"seq", "receipts": [{"seq", "data"}], "u", "o"}`. `seq` is the box's own counter; `u` paces the machine: the percent of the box's day used, or how hard the relay's day is being spent, whichever is more; `o`, the box's own share alone (for showing) |
| `GET /v1/box/{box}/receipts` | S | → 200 `{"receipts": [{"seq", "data"}], "u", "o"}`. For a machine with nothing to send |
| `POST /v1/box/{box}/receipts/ack` | S | `{"upto"}` → 204. Deletes this machine's receipt if its `seq ≤ upto`. Quotavore 0.6 doesn't call it: a receipt is replaced by the next |
| `GET /v1/box/{box}/in?after={seq}` | R | → 200 `{"items": [{"seq", "machine", "data"}], "more", "c": 1}`. Oldest first, at most 1 MiB and 100 items per response (always at least one item). `c`: this relay takes `POST /collect` |
| `POST /v1/box/{box}/done` | R | `{"upto", "receipts": {"<machine_id>": "<data>"}}` → 204. Deletes items with `seq ≤ upto` and replaces each machine's receipt, in one transaction |
| `POST /v1/box/{box}/collect` | R | `{"after", "upto", "receipts"}` (each optional) → 200, as `GET /in`. `/done` and then `/in` after the larger of `after` and `upto`, in one call: a hub confirms each collection with its next one (Quotavore 0.10.14), so a round costs one call and one counters row less |
| `GET /v1/box/{box}/ws` | R | WebSocket upgrade. The relay sends `{"n": <items waiting>, "e": <invite requests waiting>, "u", "o"}` (`u` and `o` as for `POST /in`) on connect and whenever either arrives. It answers the text `ping` with `pong`; any other message closes the socket (`1008`). It hibernates while idle. Each upgrade counts as a call of the box. With `?live=1` (Quotavore 0.10.15) the hub also takes batches over it: the first message adds `"m": [<machines with a socket open>]`, then `{"t": "on"\|"off", "m"}` as they come and go, `{"t": "batch", "m", "data"}` for each batch a machine sends; the hub answers `{"t": "receipt", "m", "data"}` |
| `GET /v1/box/{box}/live` | S | A machine's WebSocket upgrade (Quotavore 0.10.15). The relay sends `{"t": "hub", "s": "live"\|"old"\|"away", "u", "o"}` on connect and when the hub's sockets come and go (`old`: the hub's app collects stored batches; `away`: no hub socket has pinged in 150 seconds), then a receipt stored while it was away, `{"t": "receipt", "data"}`. While `live`, the machine sends `{"t": "batch", "data"}` and the relay passes it to the hub's newest live socket without storing it, and the hub's receipt back (`{"t": "receipt", "data", "u", "o"}`), storing that only if the machine's socket is gone. A batch while the hub is away gets `{"t": "hub", "s": "away"}` back. Each message counts as a twentieth of a call, with no row written; `{"t": "busy", "until"}` if the box's day is spent. One per machine: a new one closes the last |

**Proof of work.** `nonce` is 1 to 32 lowercase hex characters, `day` is `D` from `GET /v1` or the
day before, and `sha256("quotavore-box:" + read_hash + ":" + day + ":" + nonce)` must start with at
least `bits` zero bits. It's checked before any counter is touched. The box ID follows from
`read_hash`, so one read key makes one box.

**Limits, checked inside the Durable Object so they hold exactly:**
- Per machine: 1 MiB of queued items and 100 items. Over that, `507`.
- Per box: 32 machines; 200 waiting items; 2 MiB for waiting items, receipts and invite requests
  with their replies, together; a database of at most 3 MiB. Over that, `507`. A `done` whose
  receipts don't fit is refused whole: nothing is deleted.
- **Quota per box and UTC day.** Every call counts 1 request plus the rows SQLite reports it read
  and wrote (and 1 row written for each alarm it sets). A box younger than 7 days has 600 requests,
  1,200 rows written and 40,000 rows read; an older one 2,000, 3,600 and 150,000. A call must fit with
  its worst case before it runs; refused calls count too. Over that, `429 quota` until midnight
  UTC. The counters are stored in one row with what's left of the grant, written after every
  call the box takes (1 row written, counted), so a box Cloudflare unloads between calls, as it
  does every few seconds while the hub's WebSocket hibernates, resumes exactly where it was.
  (Counting the unspent grant as used instead, to save that row, cost a box a whole grant per
  reload: a new box was out after about 17 calls.)
- **Wrong keys** count separately: 100 a day per box (`401`), then `429 rate_limited` until
  midnight UTC. They don't use the box's quota, so a stranger can't lock its owner out. Each
  refusal would still wake the box, and each key is remembered on its own, so once the box says
  its allowance is spent the Worker remembers that for the box: a key it hasn't seen work there
  gets through at most once every 10 seconds (`strangerWait`), and one that has worked passes at
  once. The owner is never shut out for the day, at worst made to wait a few seconds.
- **The budget.** Boxes draw what they use from one daily budget for the relay, in grants of 30
  requests, 20 rows written and 2,000 read. When it's spent, `429 busy` until midnight UTC. Boxes
  younger than 7 days share at most 20% of it (30% of the rows written).
- Receipts: at most 16 KiB each, one per machine: a new one replaces the last in place (one row
  written). A receipt says everything the hub has from the machine, so only the newest matters. A
  receipt for a machine that isn't registered is dropped.
- Sequence numbers come from the clock (microseconds, or one more than the last), so no counter is
  written per batch. No indexes: a box holds a few dozen rows, and every index entry is another row
  written on Cloudflare's free plan.
- Expiry: an alarm deletes items and receipts 7 days after they were written (it runs when the
  oldest one is due, and at least a minute apart).
- Empty boxes: a box with no machine 48 hours after it was made deletes itself, and so does one that
  hasn't received an item 14 days after it was made.
- Abandoned boxes: a box whose hub hasn't called for 90 days deletes itself.
- Every call from the hub updates "hub last seen" (written at most once a day).
- At most 4 hub WebSockets per box (a new one closes the oldest), and one per machine.
- The Worker rejects malformed IDs, a missing key and oversized bodies before it wakes a mailbox.

### Nameplates, for pairing across the internet

A nameplate is a small number that lets two machines meet, a decimal from 1 to 9999. It lives
10 minutes and carries one pairing attempt. The code the user types is the nameplate plus today's
short code, for example `42-K7QM-4TZP`. Only `42` reaches the relay. The rest is the SPAKE2
password, so the relay sees only random-looking bytes. A relay that sits in the middle gets one
guess per attempt, like anyone else; this is how magic-wormhole does it.

| Call | Key | Body → response |
|---|---|---|
| `POST /v1/box/{box}/nameplate` | R | → 201 `{"nameplate"}`. The relay remembers which box owns it. It counts against the box's quota (4 rows written), at most 20 a day per box (`429 quota`) |
| `POST /v1/nameplate/{n}/{side}` | `side=hub`: R of the owning box; `side=joiner`: none | `{"data", "to"?}` (≤ 4 KiB decoded) → 201 `{"i"}`. `to`, hub side only: a joiner's tag (16 hex) |
| `GET /v1/nameplate/{n}/{side}?after={i}` | as above | → 200 `{"msgs": [{"i", "data", "from"?}]}`. The messages the **other** side posted after `i`. The hub gets each joiner message's `from` tag; a joiner gets the hub messages addressed `to` it or to no one. A joiner reading a nameplate that doesn't exist gets `{"msgs": []}`, like a live one with nothing new; the hub gets `404` |
| `DELETE /v1/nameplate/{n}` | R of the owning box | → 204 |

- **Joiner tags.** Anyone can post on the joiner side, so a stranger may post first. A joiner sends
  `X-Joiner: <16 hex>`, random and new for each attempt, on all its nameplate calls. Its tag is
  `sha256(salt + ":" + joiner)[0:16 hex]`, where `salt` is 16 random bytes the relay keeps with the
  nameplate. Without `X-Joiner` (older clients), the caller's hashed address (IPv4, or IPv6 /48)
  stands in for it. Tags differ between nameplates and say nothing about the address, and one
  joiner keeps its tag if its address changes. The hub sees which tag sent each message and can
  answer one joiner with `to`, so a stranger's message doesn't spoil the real joiner's exchange. A
  hub that never sends `to` works as before: every joiner sees all its messages. A malformed
  `X-Joiner` is `400`.
- At most 2 messages per joiner tag, 4 per address, 32 from the joiner side in all, and 64 from
  the hub side. Over that `404`, as for an expired or deleted nameplate. A message for a nameplate
  that doesn't exist is `404` and writes or counts nothing.
- The hub side is limited per address like the joiner side, and a wrong hub key gets `404` like a
  nameplate that doesn't exist, so neither side can be used to find live nameplates.
- A box holds at most 2 live nameplates; creating a third deletes the oldest. An alarm deletes an
  expired nameplate and its messages within a minute.
- Per address: 20 joiner messages an hour (counted only on live nameplates, `429` with `until`),
  600 nameplate calls a day (`429` until midnight UTC), and 60 calls a minute on any nameplate
  route, `DELETE` included, so nameplates can't be scanned.
- Nameplates draw from their own share of the budget (`429 busy` when it's spent).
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

The hub can give out an invite (in Quotavore, a private skill on the user's claude.ai account). It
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

### What Quotavore puts inside the sealed data

- **Batches:** a machine → hub batch is sealed with `machine_key`, AAD `quotavore-v1:ingest:<machine_id>`.
  The plaintext is the existing envelope `{"ts", "body"}` with `body.batch` added, compressed with
  zstd. A plaintext that starts with `{` is uncompressed JSON. Anything else is a zstd frame.
- **Receipts:** a hub → machine receipt is sealed with `machine_key`, AAD
  `quotavore-v1:ingest-ok:<machine_id>`. It carries `{"batches": [...], "urls": [...], "relay": {...}}`.
- **Freshness:** a relayed batch is accepted at any age. The hub ignores a `batch` that isn't higher
  than the last one it imported from that machine.

**How the hub collects:** it holds the WebSocket open while awake. It collects on connect and when
told to. If the socket can't stay open, it polls every 15 minutes.

**Live (Quotavore 0.10.15):** each machine keeps a WebSocket of its own open too. While the hub's is
there, a machine's batch goes over its socket and the relay passes it straight to the hub, and the
receipt straight back: no row stored or written, a twentieth of a call per message, so a round costs
about a tenth of a call instead of 2.4 calls and 5.4 rows. Machines then send a new session within 15
seconds and the rest every 2 minutes (slower as the day fills, `relay::pace_live`). While the hub is
away (no socket, or none that pinged in 150 seconds: asleep or offline), machines keep their
batches, trying again every 5 minutes if they have something new (a hub that wakes on the same
connection isn't announced again; one that notices it slept reconnects), and after 3 hours away
store one batch at most every 3 hours, so their data still arrives if the two machines are never on
together. A hub or machine from before 0.10.15, or one that can't open its socket, works as before.
The box's counters travel in the sockets' attachments between messages (no row written), and are
stored every 200 messages and when a socket closes. With them goes the box's age, so a message the
box wakes for reads no rows either: a socket open means the box exists (deleting it closes them
all), and a machine's socket is marked when a receipt is stored for it, so passing one on only
deletes a stored one when there is one.

**First sync over the relay:** a new machine sends only rows from its last 3 days, in batches of at
most 1 MiB, one batch waiting at a time while the relay is full. Older history stays on that
machine.

**How often machines send:** by how much of the box's day is used (`u`, in the answers to a send,
to reading receipts and in the WebSocket messages). Under 50%: a new Claude Code session within a
minute of the last send, anything else every 10 minutes; from 50% 5 and 30 minutes; from 70% 30
and 60; from 85% four hours. The hub collects at most as often as the first, so batches that
arrive meanwhile are collected together. A new box's worst day (three machines busy around the
clock) ends under 90% of its allowance.

## How Quotavore chooses where to send

For each batch:
1. **The relay first.**
2. **Direct if the relay refuses or is unreachable,** to the hub's addresses, as today.
3. **Neither works:** keep the data locally. The watermark doesn't move, so nothing is lost.
   Try again later.

The hub runs both: its direct HTTP server, and a relay client while a box exists.

**Sandboxes:** an optional SessionEnd hook (`quotavore flush --relay`) sends what that session used
before the sandbox stops.

## Later: applying recommendations on other machines

Today a recommendation is applied on the machine where you click Apply. A hub sees every machine's
recommendations but can't apply them elsewhere. The relay's receipts give the hub a sealed channel
back to each machine, so the hub could ask a machine to apply one. Because Claude Code settings can
include hooks, which run commands, this channel must never carry settings themselves:

- **Off by default.** It's turned on separately on each machine ("let my main machine apply
  recommendations here").
- **Only Quotavore's own recommendation IDs travel.** The machine rebuilds the change from its own
  rules and its own data. The hub never sends file paths, values or commands. If the machine doesn't
  find that recommendation in its own data, it refuses.
- **Recorded and undoable on that machine,** with a note saying which hub asked. Undo stays local.
- **Sessions with no Quotavore inside** (Claude Code on the web, short-lived sandboxes) are out of
  reach. For those, a recommendation can offer to write the project's committed
  `.claude/settings.json` instead, which travels with the repository.

## Abuse and cost

**Abuse controls:**
- Box IDs are signed (`BOX_SECRET`): a made-up ID never reaches a Durable Object.
- Making a box takes a proof of work (28 bits by default, `POW_BITS`), checked before anything is
  counted. Then 3 a day per address (IPv4, or IPv6 /48), counted by a small Durable Object per
  hashed address that stores one key; 60 an hour from everyone; 1,500 alive, counted by one Durable
  Object, so the account's storage can't be filled. A box that fails to start gives its place back.
- Every box has a daily quota and draws from one daily budget for the relay (80% of the free
  plan's allowance, `BUDGET_*`), with at most 20% for boxes younger than 7 days. See the mailbox
  limits above.
- Empty boxes delete themselves after 48 hours (no machine) or 14 days (no item).
- Every call is limited to 120 a minute per IPv4 address or IPv6 /48, and nameplate calls to 60,
  with Cloudflare's rate limiting binding: counted in memory, without storage, per location.
- A `429` with `until` is remembered by the Worker (in memory, a bounded map), which answers it
  itself until then.
- The relay answers only at its own hostname (no workers.dev or preview address), so a zone
  rate-limiting rule sees every request.
- JSON bodies need `Content-Type: application/json`, so a web page can't call the relay through its
  visitors' browsers (that needs a CORS preflight, which the relay never answers).
- Size caps above. The Worker rejects oversized bodies and malformed IDs before waking a mailbox.
- Nothing is logged beyond Cloudflare's defaults.
- Code can't protect Worker requests: Cloudflare counts them before the Worker runs. Only a WAF
  rate-limiting rule (requests it blocks aren't counted) or the paid plan helps there.

**Cloudflare free tier:**
- **Limits:** 100k Worker requests a day, 100k Durable Object requests a day (WebSocket messages
  count 1 for 20), 100k rows written and 5M rows read a day, 5 GB stored.
- **Each user needs:** with the WebSocket design, about 55 requests, 55 rows written and 1,500 rows
  read a day for a hub and machines busy 8 hours.
- **So:** one person's own relay is free, and the shared relay fits about a thousand active users.
- **Beyond that:** the Workers Paid plan, $5 a month, covers far more (rows written are billed, not
  capped); raise `MAX_BOXES` with it. Until then, when a
  daily limit runs out, machines fall back to direct connections or keep their data locally.
- **To confirm:** the per-object storage limit on Free (the docs say both 1 GB and 10 GB) and the
  Durable Object CPU limit on Free.

## Build order

1. **Quotavore prep, useful without a relay:**
   - zstd before sealing;
   - `batch` counters and asynchronous receipts behind a transport interface;
   - a separate freshness rule for relayed messages.
2. **The relay repo:**
   - the Worker and Durable Object, the API above, caps and alarms;
   - tests with Miniflare;
   - a one-command deploy.
3. **The relay transport in Quotavore:**
   - `quotavore relay enable [URL]` on the hub creates the box;
   - pairing replies carry it;
   - the shipper falls back to it.
4. **Internet pairing** with nameplates, in the CLI, the app and the join skill.
5. **Sandboxes:** `relay: always`, the SessionEnd flush, and documentation.
6. **Threat model and self-hosting guide** in both READMEs. Update Quotavore's privacy section:
   sealed data now passes through the relay.

## Still open

- **Per-object storage on the free plan:** the docs say both 1 GB and 10 GB. Either is far above our
  caps, but check it.
- **Durable Object CPU limit on the free plan:** check it with a load test before launch.
