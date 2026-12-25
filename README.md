# Quotavore relay

A small mailbox that lets [Quotavore](https://github.com/Igor-G/quotavore) machines send their usage to
your main machine when they can't reach it directly: a laptop on another network, a cloud sandbox, a
server elsewhere.

Machines post sealed batches into a box. Your main machine (the hub) collects them, deletes them and
leaves a sealed receipt for each machine. The relay never sees inside: everything is encrypted on the
machine that sent it, with a key only that machine and your hub have.

It runs as a Cloudflare Worker with Durable Objects. The official relay is at
`https://relay.quotavore.com`; you can run your own on Cloudflare's free plan with one command.

## What the relay sees and what it doesn't

| The relay stores or sees | It never has |
|---|---|
| Box IDs (derived from the read key's hash and signed by the relay) and random machine IDs | Your usage, prompts, project names or anything else Quotavore collects |
| SHA-256 hashes of the keys | The keys themselves, or the key that seals your data |
| Sealed bytes, their sizes and when they arrive | Your pairing code |
| The IP addresses that call it (as any web server does) | Your name, email or Claude account |

- **Sealing.** Each machine seals its batches with XChaCha20-Poly1305 under a key shared only with the
  hub at pairing. The machine's ID is bound into every message, so the relay can't move data between
  machines or forge it.
- **Keys.** The hub holds a random 256-bit read key; each machine has its own send key. The relay
  keeps only their hashes, so a leak of its storage gives an attacker hashes, IDs and sealed bytes.
- **What a dishonest relay could do:** drop or delay data, or replay it. Replays do nothing: the hub
  ignores a batch number it has already seen, and imports are idempotent anyway. Dropped data isn't
  lost: a machine only forgets data once the hub's sealed receipt says it was imported. It could also
  see when, and roughly how much, you use Claude Code.
- **Pairing across the internet** uses a short code like `42-K7QM-4TZP`. Only `42`, the nameplate,
  reaches the relay. The rest is a SPAKE2 password: the relay sees random-looking bytes and, like
  anyone else, gets one guess per attempt.
- **Invites** let a machine join by itself. The relay keeps the hash of the invite's key, so only
  invite holders can leave a request. The request is sealed to the hub's public key and the answer
  to the machine's one-time key: the relay can read neither, and can't pose as the hub.
- **Retention.** Items are deleted when the hub collects them, and 7 days after they arrive at the
  latest. A machine has one receipt, replaced by the next, and deleted 7 days after it was written.
  Invite requests and answers last an hour, nameplates 10 minutes. A box with no machine 48 hours
  after it was made, one that hasn't received a batch 14 days after it was made, and one whose hub
  hasn't called for 90 days delete themselves. The Worker writes no logs of its own.

## Limits

| | |
|---|---|
| One sealed batch | 1 MiB |
| Queued per machine | 1 MiB or 100 batches, then `507 full`: the machine keeps its data and tries later |
| Per box | 32 machines; 200 waiting batches; 2 MiB for waiting batches, receipts and invite requests together; a 3 MiB database |
| Per box, per UTC day | a box younger than 7 days: 600 calls, 1,200 rows written, 40,000 rows read; older: 2,000, 3,600 and 150,000. Then `429 quota` until midnight UTC |
| Wrong keys | 100 calls a day per box, then `429` until midnight UTC; they don't count against the box's own quota. After that, the Worker lets a key it hasn't seen work on the box reach it at most once every 10 seconds (keys that have worked pass at once), so made-up keys don't keep waking it |
| Receipts | 16 KiB each, one per machine (each replaces the last) |
| One collection page | 1 MiB or 100 batches (always at least one batch) |
| Invites | 4 KiB a request; per box 8 waiting and 16 kept, each kept an hour. Only invite holders can leave one |
| New boxes | a proof of work (28 bits); 3 a day per address, 240 an hour from everyone, 1,500 alive at once |
| Every call | 120 a minute per address |
| Pairing | a nameplate lives 10 minutes; a box makes at most 20 a day and holds 2 at a time; 32 joiner and 64 hub messages per nameplate, 2 per joiner and 4 per address; 20 joiner messages an hour and 600 nameplate calls a day per address; 60 nameplate calls a minute per address on either side |

"Per address" means an IPv4 address or an IPv6 /48 (a tunnel broker hands out whole /48s for free).
JSON bodies must be sent as `application/json` (`415` otherwise), so a web page can't make its
visitors' browsers call the relay. Every `429` says when to come back: `{"error", "until"}` (ms
since the epoch) and a `Retry-After` header.

The full API is in [PLAN.md](PLAN.md#relay-api-v1), the contract Quotavore is built against.

## Run your own

You need a Cloudflare account (the free plan is enough) and Node.js 22 or later.

```sh
git clone https://github.com/Igor-G/quotavore-relay && cd quotavore-relay
npm ci
```

In `wrangler.toml`, change the `routes` line to a hostname on a domain in your own Cloudflare
account. To run it at `https://quotavore-relay.<your-subdomain>.workers.dev` instead, delete the
`routes` line and set `workers_dev = true`.

```sh
npx wrangler login
npm run deploy
```

Before the first deploy, give the relay its secret for signing box IDs. Without it the relay makes
no boxes (`503`) and answers `404` for every box:

```sh
openssl rand -hex 32 | npx wrangler secret put BOX_SECRET
```

Keep it: changing it makes every existing box unreachable (their hubs make new ones). For
`npm run dev`, copy `.dev.vars.example` to `.dev.vars` (it's ignored by git).

`wrangler.toml` has a few settings under `[vars]`:

| Variable | Default | |
|---|---|---|
| `POW_BITS` | 28 | Proof of work for a new box: leading zero bits. Each bit doubles the work |
| `BUDGET_REQUESTS` | 80000 | The most Durable Object requests the boxes may use in a UTC day |
| `BUDGET_ROWS_WRITTEN` | 80000 | The same for rows written |
| `BUDGET_ROWS_READ` | 4000000 | The same for rows read |

The defaults are 80% of the free plan's daily allowance. On the paid plan, raise them along with
`MAX_BOXES` (the rate limits and other caps are in `wrangler.toml` and `src/util.ts`).

Then point your hub at it: `quotavore relay enable https://your-relay-url`. The join line your hub
shows carries the relay's address, so other machines follow it.

### What the free plan covers

Cloudflare's free plan allows, each day, 100,000 Worker requests, 100,000 Durable Object requests
(WebSocket messages count 1 for 20), 100,000 rows written and 5,000,000 rows read, and 5 GB of
storage. Quotavore is built to fit several hundred users or more in that: machines send a new
session within a minute and the rest every 10 minutes while there's room, and less often as their
box's day fills or the relay as a whole gets busy (every answer to them says how far, `u`); the hub
collects as often at most and otherwise waits on a hibernating WebSocket, which costs nothing while
idle. A machine in use 8 hours a day costs about 175 calls and 410 rows written. If an allowance
runs out, machines fall back to direct connections or keep their data until the next day.

A round (a machine's batch, collected and confirmed) costs the box about 2.4 calls and 5.4 rows
written: the send, then one `POST /collect` that confirms the hub's last collection and takes this
one (before Quotavore 0.10.14, `GET /in` and `POST /done`: 3.4 and 6.4). A machine left idle with a
Claude Code session open sends nothing new and so nothing at all, except one batch an hour, which
also brings its receipts.

**Live (Quotavore 0.10.15).** Each machine also keeps a hibernating WebSocket to its box. While the
hub's socket is there, a batch goes over the machine's socket and the box passes it straight to the
hub, and the receipt straight back, storing neither: a round costs two WebSocket messages, a tenth of
a call, and no rows, so machines send every 2 minutes (a new session within 15 seconds). While the hub
is away (asleep or offline), machines keep their batches instead of storing them, and send them when
it's back; after 3 hours away they store one at most every 3 hours, in case the two are never on at
the same time. The box's day counters, and its age, ride in the sockets' attachments, so a message
neither writes the counters row nor, when the box wakes from hibernation for it, reads its meta and
machines (about 20 rows a round otherwise). Older apps, and anything that can't open a socket, use
the stored way above.

Measured against the relay's code, a machine in use 8 hours a day then costs about 34 calls (240
rounds and its reconnects) and 22 rows written (its reconnects and counter saves), and next to no
rows read, against about 175 calls and 410 rows written stored: the budget's requests cover about
2,300 such machines, or some 1,700 users, where rows written stopped the stored way at about 200
users. While a main machine is off, its other machines cost nothing.

**Sharing it as it fills.** The budget (below) tells each box, with every grant, how hard the day is
being spent: the share of the ceiling used against the share of the day gone. A box answers `u` as
the larger of its own share of its quota and that, so as the relay gets busy every machine slows
down a little (every 30 minutes from 80% of the pace that would spend the day exactly, hourly at
that pace) instead of all of them being refused for the rest of the day once it's spent. Simulated
over a UTC day, with users across time zones, each with 1 to 3 machines in use 8 hours a day: 200
users (273 machines) get news every 15 minutes or so and 300 every half hour, none refused; at 400
and more, every 30 to 60 minutes, and the budget runs out in the day's last half hour or so.

So that no one can use the allowance up for everyone:

- **Quotas per box.** Every call is counted against its box: one request, plus the rows SQLite
  reports it read and wrote. Before it runs, a call's worst case must fit the box's quota for the UTC
  day (table above); refused calls count too. The counters, and what's left of the box's grant, are
  kept in one row of the box, written after every call it takes (that row counts too). Cloudflare
  unloads a box seconds after each call while its hub's WebSocket hibernates, so the box picks up
  exactly where it was: nothing is reset, and nothing is counted twice.
- **One budget for all.** Boxes draw their allowance from a single budget in small grants (30
  requests, 20 rows written, 2,000 read), good for one UTC day; a box gives back what it didn't use
  at its next draw. The budget stops at `BUDGET_*` (80% of the free plan). Boxes younger than 7
  days share 20% of it (30% of the rows written), or everything older boxes won't need (all but a
  quarter more than they were granted the day before) if that's more, and nameplates their own
  small share: a crowd of new boxes can't starve the boxes people have used for weeks, and when
  few of those are around (a launch) new boxes needn't wait for them. When the budget is spent, calls get
  `429 {"error": "busy", "until": <next midnight UTC>}`: machines keep their data, hubs try again
  the next day.
- **Signed box IDs.** A box ID is derived from the hash of the hub's read key and carries an HMAC
  tag made with `BOX_SECRET`. The Worker checks the tag before anything else, so made-up IDs get
  `404` without waking any Durable Object.
- **Proof of work for new boxes.** `GET /v1` gives the difficulty and the day; making a box takes
  about 2^28 SHA-256 hashes (several seconds on one core), checked before any counter is touched. With 3
  boxes a day per address, 240 an hour in all and 1,500 alive, the storage can't be filled. The
  1,500 places can be taken, though: by someone with about 500 addresses who keeps the boxes in
  use. New users then get `507` until places free up (`MAX_BOXES` raises the limit).
- **Empty boxes go.** A box that has no machine 48 hours after it was made, or hasn't received a
  batch in 14 days, deletes itself and gives its place back.
- **Remembered refusals.** A `429` with a time to come back is remembered by the Worker, which
  answers the same caller itself until then, without waking the Durable Object.

The worst one address can do in a day is make 3 boxes and use their quotas (1,800 requests, 3,600
rows written, 120,000 rows read), plus 600 nameplate calls. Using up what new boxes may have takes
at least 20 boxes, so 7 addresses, and using up the nameplates' share takes 20; older boxes keep
a quarter more than they had the day before.

What code can't protect is the **Worker requests** themselves: Cloudflare counts each one before
any code runs, and the rate limit above (120 a minute per address) is best effort, counted per
Cloudflare location. A flood from many addresses can still use up the 100,000 a day; the relay then
answers Cloudflare's own error until midnight UTC, and Quotavore falls back as above. For a public
relay, add a rate limiting rule for the hostname in the Cloudflare dashboard (Security › WAF): it
stops a flood before it reaches the Worker, and requests it blocks aren't counted. Only the paid
plan, where requests are billed instead of capped, removes the ceiling.

## Development

```sh
npm ci
npm test              # the whole API against a local Workers runtime
npm run typecheck
npm run dev           # a local relay at http://localhost:8787, no Cloudflare account needed
```

```
src/index.ts        the Worker: routing, validation, size limits, per-address limits
src/box.ts          one Durable Object per box: the queue, receipts, caps, expiry, WebSocket
src/nameplates.ts   short-lived nameplates for pairing across the internet
src/budget.ts       the daily budget all boxes draw from, and each box's grant
src/ids.ts          signed box IDs and the proof of work
src/limiter.ts      per-address counters
src/census.ts       how many boxes are alive
src/util.ts         limits, validation and responses
test/               tests (Vitest in the Workers runtime)
PLAN.md             the protocol and API
```

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or [MIT license](LICENSE-MIT)
at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in this
project by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without any
additional terms or conditions.
