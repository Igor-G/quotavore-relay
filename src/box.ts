import { DurableObject } from "cloudflare:workers";
import { DAY, LIMITS, MINUTE, err, same, type Out } from "./util";

type Machine = { id: string; send_hash: string };
type Receipt = { seq: number; data: string };
type Item = { seq: number; machine: string; data: string };
type Enroll = { id: string; data: string; reply: string | null; ts: number };

/** Thrown inside a transaction to undo it when the box is full. */
class Full extends Error {}

/** Added after the first boxes were made: created on first use in those. */
const ENROLL_TABLE =
  "CREATE TABLE IF NOT EXISTS enrolls (id TEXT PRIMARY KEY, data TEXT NOT NULL, reply TEXT, ts INTEGER NOT NULL)";

/**
 * No indexes and no stored counters: a box holds a few dozen rows, so scanning them is cheap,
 * while every index entry and counter update is another row written, and rows written are the
 * scarcest thing on Cloudflare's free plan (100,000 a day for everyone). A batch costs three:
 * stored, deleted once collected, and the machine's receipt replaced.
 */
const SCHEMA = [
  "CREATE TABLE meta (k TEXT PRIMARY KEY, v)",
  "CREATE TABLE machines (id TEXT PRIMARY KEY, send_hash TEXT NOT NULL, q_bytes INTEGER NOT NULL DEFAULT 0, q_items INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE items (seq INTEGER PRIMARY KEY, machine TEXT NOT NULL, data TEXT NOT NULL, size INTEGER NOT NULL, ts INTEGER NOT NULL)",
  "CREATE TABLE receipts (seq INTEGER PRIMARY KEY, machine TEXT NOT NULL, data TEXT NOT NULL, ts INTEGER NOT NULL)",
  ENROLL_TABLE,
];

/** Indexes that boxes made before 0.6 have: dropped the first time such a box wakes up. */
const OLD_INDEXES = ["items_machine", "items_ts", "receipts_machine", "receipts_ts"];

/**
 * One hub's mailbox. Machines post sealed batches into it; the hub reads them, then deletes what it
 * imported and leaves a sealed receipt for each machine. Everything it stores is either a hash, an
 * ID or bytes it cannot read.
 *
 * A box that was never created (or was deleted) has no tables at all, so probing random box IDs
 * doesn't write anything.
 */
export class Box extends DurableObject<Cloudflare.Env> {
  private sql: SqlStorage;
  private live: boolean | undefined;
  private alarmSet = false;
  /** writes in the current hour, counted in memory: counting them in storage would be a write too */
  private writes = 0;
  private writesFrom = 0;
  /** LIMITS.boxDbBytes; a field so tests can lower it */
  private maxDb: number = LIMITS.boxDbBytes;
  /** the last sequence number handed out, in memory */
  private lastSeq = 0;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    const old = this.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .toArray()
      .map((r) => r.name);
    for (const name of old) if (OLD_INDEXES.includes(name)) this.sql.exec(`DROP INDEX ${name}`);
  }

  // ---- hub (read key) ----

  /** Creates the box. False if this ID is already taken. */
  async init(readHash: string): Promise<boolean> {
    if (this.exists()) return false;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const s of SCHEMA) this.sql.exec(s);
      this.set("read", readHash);
      this.set("seq", 0);
      this.set("seen", now);
    });
    this.live = true;
    await this.ensureAlarm();
    return true;
  }

  /** Checks the read key and notes that the hub called. Used before creating a nameplate. */
  async hub(readHash: string): Promise<Out> {
    return { s: this.hubAuth(readHash) ?? 204 };
  }

  async destroy(readHash: string): Promise<Out> {
    const bad = this.hubAuth(readHash);
    if (bad) return { s: bad };
    await this.wipe();
    return { s: 204 };
  }

  async putMachine(readHash: string, id: string, sendHash: string): Promise<Out> {
    const bad = this.hubAuth(readHash);
    if (bad) return { s: bad };
    if (this.roleTaken(sendHash, "send", id)) return { s: 409 };
    if (!this.spend()) return { s: 429 };
    const known = this.sql.exec("SELECT 1 FROM machines WHERE id = ?", id).toArray().length > 0;
    if (known) {
      this.sql.exec("UPDATE machines SET send_hash = ? WHERE id = ?", sendHash, id);
    } else {
      const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM machines").one().n;
      if (n >= LIMITS.boxMachines || this.dbFull()) return { s: 507 };
      this.sql.exec("INSERT INTO machines (id, send_hash) VALUES (?, ?)", id, sendHash);
    }
    return { s: 204 };
  }

  async deleteMachine(readHash: string, id: string): Promise<Out> {
    const bad = this.hubAuth(readHash);
    if (bad) return { s: bad };
    if (!this.spend()) return { s: 429 };
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM items WHERE machine = ?", id);
      this.sql.exec("DELETE FROM receipts WHERE machine = ?", id);
      this.sql.exec("DELETE FROM machines WHERE id = ?", id);
    });
    return { s: 204 };
  }

  /** Items after `after`, oldest first, up to LIMITS.pageBytes (always at least one). */
  async read(readHash: string, after: number): Promise<Out<{ items: Item[]; more: boolean }>> {
    const bad = this.hubAuth(readHash);
    if (bad) return { s: bad };
    const items: Item[] = [];
    let bytes = 0;
    let more = false;
    const rows = this.sql.exec<Item & { size: number }>(
      "SELECT seq, machine, data, size FROM items WHERE seq > ? ORDER BY seq",
      after,
    );
    for (const r of rows) {
      if (items.length > 0 && bytes + r.size > LIMITS.pageBytes) {
        more = true;
        break;
      }
      items.push({ seq: r.seq, machine: r.machine, data: r.data });
      bytes += r.size;
    }
    return { s: 200, b: { items, more } };
  }

  /** Deletes items up to `upto` and queues a receipt for each machine named, in one transaction. */
  async done(readHash: string, upto: number, receipts: Record<string, string>): Promise<Out> {
    const bad = this.hubAuth(readHash);
    if (bad) return { s: bad };
    if (!this.spend()) return { s: 429 };
    const now = Date.now();
    try {
      this.ctx.storage.transactionSync(() => {
        this.deleteItems("seq <= ?", upto);
        const named = Object.entries(receipts);
        if (named.length === 0) return;
        // receipts take room too, within the box's budget
        const size = named.reduce((t, [, d]) => t + d.length, 0);
        if (this.dbFull() || this.used() + size > LIMITS.boxBytes) throw new Full();
        for (const [machine, data] of named) {
          // a machine revoked meanwhile gets nothing
          if (this.sql.exec("SELECT 1 FROM machines WHERE id = ?", machine).toArray().length === 0) continue;
          // a receipt says everything the hub has from the machine, so only the newest matters:
          // it replaces the one before (one row written, not an insert and a delete)
          const had = this.sql.exec<{ seq: number }>("SELECT seq FROM receipts WHERE machine = ?", machine).toArray();
          if (had.length === 1) {
            this.sql.exec("UPDATE receipts SET seq = ?, data = ?, ts = ? WHERE seq = ?", this.next(), data, now, had[0].seq);
          } else {
            if (had.length > 1) this.sql.exec("DELETE FROM receipts WHERE machine = ?", machine);
            this.sql.exec("INSERT INTO receipts (seq, machine, data, ts) VALUES (?, ?, ?, ?)", this.next(), machine, data, now);
          }
        }
      });
    } catch (e) {
      if (e instanceof Full) return { s: 507 };
      throw e;
    }
    await this.ensureAlarm();
    return { s: 204 };
  }

  /** The hub's WebSocket. The Worker has already checked the request and put the key's hash in X-Read-Hash. */
  async fetch(req: Request): Promise<Response> {
    const bad = this.hubAuth(req.headers.get("x-read-hash") ?? "");
    if (bad) return err(bad);
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return err(400);
    // each socket carries the order it was accepted in; beyond the cap, the oldest go
    const order = (ws: WebSocket) => (ws.deserializeAttachment() as { k?: number } | null)?.k ?? 0;
    const open = this.ctx.getWebSockets().sort((a, b) => order(a) - order(b));
    for (const old of open.slice(0, Math.max(0, open.length - (LIMITS.sockets - 1)))) {
      try {
        old.close(1000, "replaced");
      } catch {
        // already closing
      }
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ k: open.length ? order(open[open.length - 1]) + 1 : 1 });
    server.send(JSON.stringify({ n: this.waiting(), e: this.enrollWaiting() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
    // "ping" is answered by the auto-response without waking us; this covers anything that slips by
    if (msg === "ping") ws.send("pong");
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, reason);
    } catch {
      // the runtime already answered the close
    }
  }

  // ---- machines (send key) ----

  async send(id: string, sendHash: string, data: string, size: number): Promise<Out<{ seq: number; receipts: Receipt[] }>> {
    const m = this.machine(id, sendHash);
    if (typeof m === "number") return { s: m };
    const q = this.sql
      .exec<{ n: number; b: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM items WHERE machine = ?", id)
      .one();
    if (q.n + 1 > LIMITS.machineItems || q.b + size > LIMITS.machineBytes) return { s: 507 };
    if (this.dbFull() || this.used() + size > LIMITS.boxBytes) return { s: 507 };
    if (!this.spend()) return { s: 429 };
    const seq = this.next();
    this.sql.exec("INSERT INTO items (seq, machine, data, size, ts) VALUES (?, ?, ?, ?, ?)", seq, id, data, size, Date.now());
    await this.ensureAlarm();
    this.notify();
    return { s: 201, b: { seq, receipts: this.receiptsOf(id) } };
  }

  async receipts(id: string, sendHash: string): Promise<Out<{ receipts: Receipt[] }>> {
    const m = this.machine(id, sendHash);
    if (typeof m === "number") return { s: m };
    return { s: 200, b: { receipts: this.receiptsOf(id) } };
  }

  async ack(id: string, sendHash: string, upto: number): Promise<Out> {
    const m = this.machine(id, sendHash);
    if (typeof m === "number") return { s: m };
    if (!this.spend()) return { s: 429 };
    this.sql.exec("DELETE FROM receipts WHERE machine = ? AND seq <= ?", id, upto);
    return { s: 204 };
  }

  // ---- invites: machines joining without a code ----
  //
  // The hub sets an enroll hash (of a key derived from its invite). A machine holding the invite
  // leaves one sealed request under a random ID; the hub reads the requests, and answers each one
  // under its ID. The relay can open neither: the request is sealed to the hub's public key.

  /** Sets (or with null, removes) the invite's key hash. Removing it also drops waiting requests. */
  async setEnroll(readHash: string, enrollHash: string | null): Promise<Out> {
    const bad = this.hubAuth(readHash);
    if (bad) return { s: bad };
    // one key, one role: an invite key that is also the read key or a machine's send key would
    // give every invite holder that role too
    if (enrollHash !== null && this.roleTaken(enrollHash, "enroll")) return { s: 409 };
    if (!this.spend()) return { s: 429 };
    this.enrollTable();
    this.ctx.storage.transactionSync(() => {
      const old = this.get("enroll");
      // a new invite (or none): requests made with the old one go too
      if (enrollHash === null || old === undefined || !same(enrollHash, String(old))) this.sql.exec("DELETE FROM enrolls");
      if (enrollHash === null) this.sql.exec("DELETE FROM meta WHERE k = 'enroll'");
      else this.set("enroll", enrollHash);
    });
    return { s: 204 };
  }

  /** Requests the hub hasn't answered yet. */
  async enrollments(readHash: string): Promise<Out<{ items: { id: string; data: string }[] }>> {
    const bad = this.hubAuth(readHash);
    if (bad) return { s: bad };
    this.enrollPurge();
    const items = this.sql
      .exec<{ id: string; data: string }>("SELECT id, data FROM enrolls WHERE reply IS NULL ORDER BY ts, id")
      .toArray();
    return { s: 200, b: { items } };
  }

  /** The hub's answer to one request. Each request is answered once. */
  async enrollReply(readHash: string, id: string, data: string): Promise<Out> {
    const bad = this.hubAuth(readHash);
    if (bad) return { s: bad };
    this.enrollPurge();
    const r = this.sql.exec<Enroll>("SELECT * FROM enrolls WHERE id = ?", id).toArray()[0];
    if (!r) return { s: 404 };
    if (r.reply !== null) return { s: 409 };
    if (this.dbFull() || this.used() + data.length > LIMITS.boxBytes) return { s: 507 };
    if (!this.spend()) return { s: 429 };
    this.sql.exec("UPDATE enrolls SET reply = ? WHERE id = ?", data, id);
    return { s: 204 };
  }

  /** A machine's request, with the invite's key. */
  async enroll(enrollHash: string, id: string, data: string): Promise<Out> {
    const bad = this.enrollAuth(enrollHash);
    if (bad) return { s: bad };
    if (this.sql.exec("SELECT 1 FROM enrolls WHERE id = ?", id).toArray().length > 0) return { s: 409 };
    // answered ones count too (they're kept an hour): an hourly cap per box, after the key check
    const c = this.sql
      .exec<{ all: number; waiting: number }>("SELECT COUNT(*) AS \"all\", COALESCE(SUM(reply IS NULL), 0) AS waiting FROM enrolls")
      .one();
    if (c.waiting >= LIMITS.enrollPending || c.all >= LIMITS.enrollKept) return { s: 507 };
    if (this.dbFull() || this.used() + data.length > LIMITS.boxBytes) return { s: 507 };
    if (!this.spend()) return { s: 429 };
    const now = Date.now();
    this.sql.exec("INSERT INTO enrolls (id, data, ts) VALUES (?, ?, ?)", id, data, now);
    // gone within the hour, even in a box nobody calls: wake up then, not just at the daily alarm
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > now + LIMITS.enrollMs + MINUTE) {
      await this.ctx.storage.setAlarm(now + LIMITS.enrollMs + MINUTE);
      this.alarmSet = true;
    }
    this.notify();
    return { s: 201 };
  }

  /** The hub's answer, if there is one yet. Only with the invite's key and the request's ID. */
  async enrollAnswer(enrollHash: string, id: string): Promise<Out<{ reply: string | null }>> {
    const bad = this.enrollAuth(enrollHash);
    if (bad) return { s: bad };
    const r = this.sql.exec<Enroll>("SELECT * FROM enrolls WHERE id = ?", id).toArray()[0];
    if (!r) return { s: 404 };
    return { s: 200, b: { reply: r.reply } };
  }

  // ---- housekeeping ----

  /** Daily: drop items and receipts older than 7 days, and the whole box once its hub is gone for 90. */
  async alarm(): Promise<void> {
    this.alarmSet = false;
    if (!this.exists()) return;
    const now = Date.now();
    if (Number(this.get("seen")) + LIMITS.abandonMs < now) {
      await this.wipe();
      return;
    }
    const cut = now - LIMITS.expiryMs;
    this.ctx.storage.transactionSync(() => {
      this.deleteItems("ts < ?", cut);
      this.sql.exec("DELETE FROM receipts WHERE ts < ?", cut);
    });
    this.enrollPurge();
    await this.ctx.storage.setAlarm(now + DAY);
    this.alarmSet = true;
  }

  // ---- internals ----

  private exists(): boolean {
    if (this.live === undefined) {
      this.live =
        this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
    }
    return this.live;
  }

  private get(k: string): SqlStorageValue | undefined {
    return this.sql.exec<{ v: SqlStorageValue }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v;
  }

  private set(k: string, v: SqlStorageValue): void {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }

  /**
   * The box's sequence numbers, shared by items and receipts: the time in microseconds, or one
   * more than the last if that's later. Nothing is stored for it (a stored counter would be a row
   * written on every batch). After a restart it starts above every number still in the box, and
   * above the counter boxes kept before 0.6, so numbers only ever grow.
   */
  private next(): number {
    if (this.lastSeq === 0) {
      this.lastSeq = Math.max(
        Number(this.get("seq") ?? 0),
        this.sql.exec<{ n: number }>("SELECT COALESCE(MAX(seq), 0) AS n FROM items").one().n,
        this.sql.exec<{ n: number }>("SELECT COALESCE(MAX(seq), 0) AS n FROM receipts").one().n,
      );
    }
    this.lastSeq = Math.max(Date.now() * 1000, this.lastSeq + 1);
    return this.lastSeq;
  }

  /** 404 if there's no box, 401 for a wrong key, else null. Notes that the hub called. */
  private hubAuth(readHash: string): number | null {
    if (!this.exists()) return 404;
    if (!same(readHash, String(this.get("read")))) return 401;
    const now = Date.now();
    if (now - Number(this.get("seen")) > LIMITS.seenEveryMs) this.set("seen", now);
    return null;
  }

  /** 404 if there's no box, 401 for a wrong invite key or none set, else null. Purges old requests. */
  private enrollAuth(enrollHash: string): number | null {
    if (!this.exists()) return 404;
    const want = this.get("enroll");
    if (want === undefined || !same(enrollHash, String(want))) return 401;
    this.enrollPurge();
    return null;
  }

  /** Is this hash already the read key, the invite key, or another machine's send key? */
  private roleTaken(hash: string, as: "enroll" | "send", machine?: string): boolean {
    if (same(hash, String(this.get("read")))) return true;
    const inv = this.get("enroll");
    if (as === "send" && inv !== undefined && same(hash, String(inv))) return true;
    const sends = this.sql.exec<{ id: string; send_hash: string }>("SELECT id, send_hash FROM machines").toArray();
    return sends.some((m) => m.id !== machine && same(hash, m.send_hash));
  }

  private enrollTable(): void {
    this.sql.exec(ENROLL_TABLE);
  }

  private enrollPurge(): void {
    this.enrollTable();
    this.sql.exec("DELETE FROM enrolls WHERE ts < ?", Date.now() - LIMITS.enrollMs);
  }

  private enrollWaiting(): number {
    this.enrollTable();
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM enrolls WHERE reply IS NULL").one().n;
  }

  private machine(id: string, sendHash: string): Machine | number {
    if (!this.exists()) return 404;
    const m = this.sql.exec<Machine>("SELECT * FROM machines WHERE id = ?", id).toArray()[0];
    // an unknown machine and a wrong key look the same
    if (!same(sendHash, m?.send_hash ?? "0".repeat(64))) return 401;
    return m;
  }

  private receiptsOf(id: string): Receipt[] {
    return this.sql.exec<Receipt>("SELECT seq, data FROM receipts WHERE machine = ? ORDER BY seq", id).toArray();
  }

  private deleteItems(where: string, arg: number): void {
    this.sql.exec(`DELETE FROM items WHERE ${where}`, arg);
  }

  /** What the box holds against its budget: waiting batches, receipts, invite requests and replies. */
  private used(): number {
    this.enrollTable();
    return this.sql
      .exec<{ n: number }>(
        `SELECT (SELECT COALESCE(SUM(size), 0) FROM items)
              + (SELECT COALESCE(SUM(LENGTH(data)), 0) FROM receipts)
              + (SELECT COALESCE(SUM(LENGTH(data) + COALESCE(LENGTH(reply), 0)), 0) FROM enrolls) AS n`,
      )
      .one().n;
  }

  /** The database itself, indexes and all, has reached its ceiling. */
  private dbFull(): boolean {
    return this.ctx.storage.sql.databaseSize > this.maxDb;
  }

  /** Counts one write against the box's hourly allowance. False once it's used up. */
  private spend(): boolean {
    const now = Date.now();
    if (now - this.writesFrom >= LIMITS.hourMs) {
      this.writesFrom = now;
      this.writes = 0;
    }
    if (this.writes >= LIMITS.boxWritesPerHour) return false;
    this.writes++;
    return true;
  }

  private waiting(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM items").one().n;
  }

  private notify(): void {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const msg = JSON.stringify({ n: this.waiting(), e: this.enrollWaiting() });
    for (const ws of sockets) {
      try {
        ws.send(msg);
      } catch {
        // closed meanwhile
      }
    }
  }

  private async ensureAlarm(): Promise<void> {
    if (this.alarmSet) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + DAY);
    this.alarmSet = true;
  }

  private async wipe(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1000, "deleted");
      } catch {
        // already closing
      }
    }
    const was = this.exists();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.live = false;
    this.alarmSet = false;
    // one fewer box alive: room for a new one
    if (was) await this.env.CENSUS.get(this.env.CENSUS.idFromName("all")).release();
  }
}
