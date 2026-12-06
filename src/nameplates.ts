import { DurableObject } from "cloudflare:workers";
import { Meter } from "./budget";
import { HOUR, LIMITS, ZERO, add, nextDay, randomHex, same, sha256hex, utcDay, type Cost, type Out } from "./util";

export type Side = "hub" | "joiner";
type Plate = { n: number; box: string; read_hash: string; created: number; salt: string };
/** One calling address (an IPv4 address or IPv6 /48, hashed), counted in memory only. */
type Caller = { d: number; calls: number; h: number; posts: number };

const REQ: Cost = { req: 1, rw: 0, rr: 0 };
/** how many callers and per-nameplate counts are kept in memory before old ones are dropped */
const KEEP = 20_000;

const SCHEMA = [
  "CREATE TABLE plates (n INTEGER PRIMARY KEY, box TEXT NOT NULL, read_hash TEXT NOT NULL, created INTEGER NOT NULL, salt TEXT NOT NULL)",
  "CREATE INDEX plates_box ON plates (box)",
  // one row per message: no separate index for the key
  "CREATE TABLE msgs (n INTEGER NOT NULL, i INTEGER NOT NULL, side TEXT NOT NULL, data TEXT NOT NULL, src TEXT, dest TEXT, PRIMARY KEY (n, i)) WITHOUT ROWID",
];

/**
 * Short numbers two machines use to find each other when pairing across the internet. One object
 * holds all of them: they are few, small and live for ten minutes. An alarm deletes each one, with
 * its messages, when it expires.
 *
 * The messages are SPAKE2 messages and then data sealed with the key both sides agreed on, so the
 * relay sees only random-looking bytes.
 *
 * Anyone may post on the joiner side, so a stranger can post first. To keep that from spoiling the
 * real joiner's turn, each joiner gets its own two messages under a tag, and the hub sees which tag
 * sent each one (`from`). The hub can answer one joiner only (`to`): a joiner reads the hub's
 * messages addressed to it and those addressed to no one. A joiner's tag comes from the random
 * X-Joiner it sends (older clients: from its address), hashed with a random salt kept with the
 * nameplate, so the tag says nothing about the address.
 *
 * Callers are limited per address, in memory (nothing is written to count them): nameplate calls
 * of any kind per day, and joiner messages per hour, counted only on a live nameplate. Its rows and
 * requests come out of the relay's daily budget, from the nameplates' share.
 */
export class Nameplates extends DurableObject<Cloudflare.Env> {
  private sql: SqlStorage;
  private meter: Meter;
  private day = -1;
  private callers = new Map<string, Caller>();
  /** joiner messages per (nameplate, address) */
  private perAddress = new Map<string, number>();
  /** each nameplate's last message number */
  private lastI = new Map<number, number>();
  private cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  private extra: Cost = { ...ZERO };
  private alarmAt: number | null | undefined;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.meter = new Meter(env, LIMITS.platesGrant);
    // nameplates live ten minutes, so an older layout is simply replaced
    const cols = this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('plates')").toArray().map((c) => c.name);
    const msgs = this.sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'msgs'").toArray()[0]?.sql ?? "";
    if (!cols.includes("salt") || !/WITHOUT ROWID/i.test(msgs)) {
      ctx.storage.transactionSync(() => {
        this.sql.exec("DROP TABLE IF EXISTS msgs");
        this.sql.exec("DROP INDEX IF EXISTS plates_box");
        this.sql.exec("DROP TABLE IF EXISTS plates");
        for (const s of SCHEMA) this.sql.exec(s);
      });
    }
  }

  /** A new nameplate for a box whose read key (and daily nameplate count) the box has checked. */
  async create(box: string, readHash: string, caller: string): Promise<Out<{ nameplate: number }>> {
    return this.run(caller, { req: 1, rw: 2 * LIMITS.nameplateHubMsgs + 8, rr: 400 }, async () => {
      const mine = this.x<{ n: number }>("SELECT n FROM plates WHERE box = ? ORDER BY created, n", box).toArray();
      // a box keeps only its newest few: a new one replaces the oldest
      for (const { n } of mine.slice(0, Math.max(0, mine.length - (LIMITS.nameplatesPerBox - 1)))) this.drop(n);
      const n = this.free();
      if (n === null) return { s: 507 };
      const now = Date.now();
      this.x("INSERT INTO plates (n, box, read_hash, created, salt) VALUES (?, ?, ?, ?, ?)", n, box, readHash, now, randomHex(16));
      this.lastI.set(n, 0);
      await this.alarmBy(now + LIMITS.nameplateMs);
      return { s: 201, b: { nameplate: n } };
    });
  }

  /**
   * One message. `caller` is the hashed address; a joiner's `joiner` is its X-Joiner (or null); the
   * hub's `to` is a joiner's tag, or null for every joiner.
   */
  async post(
    n: number,
    side: Side,
    readHash: string | null,
    data: string,
    caller: string,
    joiner: string | null = null,
    to: string | null = null,
  ): Promise<Out<{ i: number }>> {
    return this.run(caller, { req: 1, rw: 2, rr: 400 }, async () => {
      const p = this.plate(n, side, readHash);
      if (!p) return { s: 404 };
      let src: string | null = null;
      if (side === "joiner") {
        // counted only now, on a live nameplate: a made-up number costs nothing but the call
        const c = this.caller(caller);
        const now = Date.now();
        if (now - c.h >= HOUR) {
          c.h = now;
          c.posts = 0;
        }
        if (c.posts >= LIMITS.joinsPerHour) return { s: 429, until: c.h + HOUR };
        c.posts++;
        const k = `${n}:${p.created}:${caller}`;
        const mine = this.perAddress.get(k) ?? 0;
        if (mine >= LIMITS.nameplateMsgsPerAddress) return { s: 404 };
        this.perAddress.set(k, mine + 1);
        if (this.perAddress.size > KEEP) this.perAddress.clear();
        src = await this.tag(p, joiner ?? caller);
      }
      const count = (where: string, ...args: SqlStorageValue[]) =>
        this.x<{ c: number }>(`SELECT COUNT(*) AS c FROM msgs WHERE n = ? AND ${where}`, n, ...args).one().c;
      if (side === "hub" && count("side = 'hub'") >= LIMITS.nameplateHubMsgs) return { s: 404 };
      if (side === "joiner" && (count("side = 'joiner'") >= LIMITS.nameplateJoinerMsgs || count("src = ?", src) >= LIMITS.nameplateMsgsPerJoiner)) {
        return { s: 404 };
      }
      const i = this.nextI(n);
      this.x("INSERT INTO msgs (n, i, side, data, src, dest) VALUES (?, ?, ?, ?, ?, ?)", n, i, side, data, src, side === "hub" ? to : null);
      return { s: 201, b: { i } };
    });
  }

  /** What the other side posted after `after`: for the hub, with each joiner's tag (`from`); for
   * a joiner, the hub's messages to it and to everyone. A joiner asking about a nameplate that
   * doesn't exist gets what a joiner of a live one with nothing new gets, so nameplates can't be
   * found by reading. */
  async read(
    n: number,
    side: Side,
    readHash: string | null,
    after: number,
    caller: string,
    joiner: string | null = null,
  ): Promise<Out<{ msgs: { i: number; data: string; from?: string }[] }>> {
    return this.run(caller, { req: 1, rw: 0, rr: 400 }, async () => {
      const p = this.plate(n, side, readHash);
      if (!p) return side === "hub" ? { s: 404 } : { s: 200, b: { msgs: [] } };
      if (side === "hub") {
        const msgs = this.x<{ i: number; data: string; from: string | null }>(
          "SELECT i, data, src AS \"from\" FROM msgs WHERE n = ? AND i > ? AND side = 'joiner' ORDER BY i",
          n,
          after,
        )
          .toArray()
          .map(({ i, data, from }) => (from === null ? { i, data } : { i, data, from }));
        return { s: 200, b: { msgs } };
      }
      const src = await this.tag(p, joiner ?? caller);
      const msgs = this.x<{ i: number; data: string }>(
        "SELECT i, data FROM msgs WHERE n = ? AND i > ? AND side = 'hub' AND (dest IS NULL OR dest = ?) ORDER BY i",
        n,
        after,
        src,
      ).toArray();
      return { s: 200, b: { msgs } };
    });
  }

  async remove(n: number, readHash: string, caller: string): Promise<Out> {
    return this.run(caller, { req: 1, rw: 2 * LIMITS.nameplateHubMsgs + 4, rr: 400 }, () => {
      if (!this.plate(n, "hub", readHash)) return { s: 404 };
      this.drop(n);
      return { s: 204 };
    });
  }

  /** Deletes nameplates that have expired, with their messages, then waits for the next. */
  async alarm(): Promise<void> {
    this.alarmAt = null;
    const now = Date.now();
    const cut = now - LIMITS.nameplateMs;
    const gone = this.x<{ n: number }>("SELECT n FROM plates WHERE created <= ?", cut).toArray();
    const rows = gone.length
      ? this.x<{ c: number }>("SELECT COUNT(*) AS c FROM msgs WHERE n IN (SELECT n FROM plates WHERE created <= ?)", cut).one().c
      : 0;
    this.roll();
    const r = await this.meter.ensure("plates", { req: 1, rw: rows + 2 * gone.length + 2, rr: 400 });
    if (!r.ok) {
      // expired nameplates already look like free numbers; delete them once there's budget again
      await this.setAlarm(now + HOUR);
    } else {
      for (const { n } of gone) this.drop(n);
      const next = this.x<{ t: number | null }>("SELECT MIN(created) AS t FROM plates").one().t;
      if (next !== null) await this.setAlarm(Math.max(next + LIMITS.nameplateMs, now + 1000));
    }
    this.meter.spend(add(this.take(), REQ));
  }

  // ---- internals ----

  /** One call: the caller's daily allowance, then the budget for the call's worst case. */
  private async run<T>(caller: string, need: Cost, body: () => Out<T> | Promise<Out<T>>): Promise<Out<T>> {
    try {
      this.roll();
      const c = this.caller(caller);
      if (c.calls >= LIMITS.nameplateCallsPerDay) return { s: 429, until: nextDay(), scope: "caller" };
      c.calls++;
      const r = await this.meter.ensure("plates", need);
      if (!r.ok) return { s: 429, e: "busy", until: r.until, scope: "plates" };
      return await body();
    } finally {
      this.meter.spend(add(this.take(), REQ));
    }
  }

  private roll(): void {
    const d = utcDay();
    if (d === this.day) return;
    this.day = d;
    this.meter.roll(d);
  }

  private caller(k: string): Caller {
    let c = this.callers.get(k);
    if (!c || c.d !== this.day) {
      c = { d: this.day, calls: 0, h: 0, posts: 0 };
      this.callers.delete(k);
      if (this.callers.size >= KEEP) {
        for (const [key, v] of this.callers) if (v.d !== this.day) this.callers.delete(key);
        // still full: drop the oldest tenth (a Map iterates in insertion order)
        if (this.callers.size >= KEEP) {
          let drop = KEEP / 10;
          for (const key of this.callers.keys()) {
            if (drop-- <= 0) break;
            this.callers.delete(key);
          }
        }
      }
      this.callers.set(k, c);
    }
    return c;
  }

  private x<T extends Record<string, SqlStorageValue>>(q: string, ...args: SqlStorageValue[]): SqlStorageCursor<T> {
    const c = this.sql.exec<T>(q, ...args);
    this.cursors.push(c as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>);
    return c;
  }

  private take(): Cost {
    let rw = 0;
    let rr = 0;
    for (const c of this.cursors) {
      rw += c.rowsWritten;
      rr += c.rowsRead;
    }
    this.cursors = [];
    const m = add({ req: 0, rw, rr }, this.extra);
    this.extra = { ...ZERO };
    return m;
  }

  /** A joiner's tag on one nameplate: 64 bits of sha256(salt:joiner id). The salt is random and
   * per nameplate, so tags can't be followed across pairings or turned back into an address. */
  private async tag(p: Plate, joiner: string): Promise<string> {
    return (await sha256hex(`${p.salt}:${joiner}`)).slice(0, 16);
  }

  /** A live nameplate, or null. A wrong hub key looks like no nameplate at all. */
  private plate(n: number, side: Side, readHash: string | null): Plate | null {
    const p = this.x<Plate>("SELECT * FROM plates WHERE n = ?", n).toArray()[0];
    if (!p || p.created + LIMITS.nameplateMs <= Date.now()) return null;
    if (side === "hub" && !same(readHash ?? "", p.read_hash)) return null;
    return p;
  }

  private nextI(n: number): number {
    let i = this.lastI.get(n);
    if (i === undefined) i = this.x<{ i: number }>("SELECT COALESCE(MAX(i), 0) AS i FROM msgs WHERE n = ?", n).one().i;
    this.lastI.set(n, i + 1);
    return i + 1;
  }

  private free(): number | null {
    const taken = (n: number) => this.x("SELECT 1 FROM plates WHERE n = ?", n).toArray().length > 0;
    for (let tries = 0; tries < 16; tries++) {
      const n = 1 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9999);
      if (!taken(n)) return n;
    }
    // nearly full: take the lowest free number, if there is one
    const row = this.x<{ n: number }>(
      `WITH RECURSIVE k(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM k WHERE n < 9999)
       SELECT n FROM k WHERE n NOT IN (SELECT n FROM plates) LIMIT 1`,
    ).toArray()[0];
    return row?.n ?? null;
  }

  private drop(n: number): void {
    this.x("DELETE FROM msgs WHERE n = ?", n);
    this.x("DELETE FROM plates WHERE n = ?", n);
    this.lastI.delete(n);
  }

  private async alarmBy(t: number): Promise<void> {
    if (this.alarmAt === undefined) this.alarmAt = await this.ctx.storage.getAlarm();
    if (this.alarmAt !== null && this.alarmAt <= t) return;
    await this.setAlarm(t);
  }

  private async setAlarm(t: number): Promise<void> {
    await this.ctx.storage.setAlarm(t);
    this.alarmAt = t;
    this.extra.rw++;
  }
}
