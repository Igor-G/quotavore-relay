# Tokenhog relay

A small mailbox that lets [Tokenhog](https://github.com/Igor-G/tokenhog) machines send their usage to
your main machine when they can't reach it directly: a laptop on another network, a cloud sandbox, a
server elsewhere.

Machines post sealed batches into a box. Your main machine (the hub) collects them, deletes them and
leaves a sealed receipt for each machine. The relay never sees inside: everything is encrypted on the
machine that sent it, with a key only that machine and your hub have.

It runs as a Cloudflare Worker with Durable Objects. The official relay is at
`https://relay.tokenhog.dev`; you can run your own on Cloudflare's free plan with one command.

## What the relay sees and what it doesn't

| The relay stores or sees | It never has |
|---|---|
| Random box and machine IDs | Your usage, prompts, project names or anything else Tokenhog collects |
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
- **Retention.** Items and receipts are deleted when the hub collects them, and after 7 days at the
  latest. A box whose hub hasn't called for 90 days deletes itself. The Worker writes no logs of its
  own.

## Limits

| | |
|---|---|
| One sealed batch | 1 MiB |
| Queued per machine | 2 MiB or 200 batches, then `507 full`: the machine keeps its data and tries later |
| Per box | 32 machines; 4 MiB for waiting batches, receipts and invite requests together; an 8 MiB database; 2,000 writes an hour |
| Receipts | 16 KiB each, a machine's newest 64, 512 per box |
| New boxes | 10 an hour per address, 60 an hour from everyone, 600 alive at once (`BOXES_PER_HOUR` and `MAX_BOXES` in `wrangler.toml`) |
| Every call | 300 a minute per address |
| Pairing | a nameplate lives 10 minutes; each joining address posts at most twice, 8 joiner and 8 hub messages in all; a box holds 2 at a time; 20 joiner messages an hour and 60 joiner calls a minute per address |

"Per address" means an IPv4 address, or an IPv6 /64. JSON bodies must be sent as
`application/json` (`415` otherwise), so a web page can't make its visitors' browsers call the relay.
| Invites | 4 KiB a request; per box 8 waiting and 16 kept, each kept an hour. Only invite holders can leave one |

The full API is in [PLAN.md](PLAN.md#relay-api-v1), the contract Tokenhog is built against.

## Run your own

You need a Cloudflare account (the free plan is enough) and Node.js 22 or later.

```sh
git clone https://github.com/Igor-G/tokenhog-relay && cd tokenhog-relay
npm ci
```

In `wrangler.toml`, delete the `routes` line, or change it to a hostname on a domain in your own
Cloudflare account. Without it the relay runs at `https://tokenhog-relay.<your-subdomain>.workers.dev`.

```sh
npx wrangler login
npm run deploy
```

Then point your hub at it: `tokenhog relay enable https://your-relay-url`. The join line your hub
shows carries the relay's address, so other machines follow it.

### What the free plan covers

Cloudflare's free plan allows 100,000 Worker requests, 100,000 Durable Object requests and 100,000
rows written a day, and 5 GB of storage. One hub with a few machines makes a few hundred requests a
day: machines send every few minutes while they're in use, and the hub waits on a hibernating
WebSocket, which costs nothing while idle. Rows written are the tighter allowance: each batch costs
about 15 rows (queued, confirmed, receipt picked up), so a machine sending all day writes about 1,500.
Your own relay is free; on the free plan the shared one fits a few dozen machines a day. If a daily
allowance runs out, machines fall back to direct connections or keep their data until the next day.

The caps above keep one caller from using up the account: a box can't grow past 8 MiB, and
`MAX_BOXES` × 8 MiB stays under the 5 GB. On the paid plan, raise `MAX_BOXES` to match its storage.
For a public relay, also add a rate limiting rule for the hostname in the Cloudflare dashboard
(Security › WAF): it stops a flood before it reaches the Worker, where every request counts.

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
