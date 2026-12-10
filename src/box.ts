import { DurableObject } from "cloudflare:workers";
import { Meter, type Pool } from "./budget";
import { HOUR, LIMITS, MINUTE, ZERO, add, b64len, err, fits, isMachine, most, nextDay, respond, same, sub, utcDay, type Cost, type Out } from "./util";

type Receipt = { seq: number; data: string };
type Item = { seq: number; machine: string; data: string };
type Enroll = { id: string; data: string; reply: string | null; ts: number };
type Who = "hub" | "machine" | "invite" | null;
/** The day's counters, stored in meta under "q" after every call the box takes: what it used, and
 * what's left of its grant (`g`, from pool `p`), so a box Cloudflare unloads between calls (every
 * few seconds while its hub's WebSocket hibernates) picks up exactly where it was. */
type Day = { d: number; req: number; rw: number; rr: number; bad: number; np: number; g?: Cost; p?: Pool | null; l?: number };

/** What a WebSocket carries through hibernation: the order the hub's were accepted in (`k`), whose
 * it is (a machine's, `m`; else the hub's, which takes batches over it with `live`), when it
 * opened (`at`), the day's counters as last stored or after the last message (`q`), when the box
 * was made (`c`), and on a machine's, that a receipt may be stored for it (`r`). With these a
 * message needs no row read when the box wakes for it (`fromSockets`). Up to 16 KiB; gone with
 * the socket. */
type Att = { k: number; m?: string; live?: 1; at?: number; q?: Day; c?: number; r?: 1 };

const att = (ws: WebSocket): Att => (ws.deserializeAttachment() as Att | null) ?? { k: 0 };

function shut(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // already closing
  }
}

function send(ws: WebSocket, msg: string): void {
  try {
    ws.send(msg);
  } catch {
    // closed meanwhile
  }
}

/** Thrown inside a transaction to undo it when the box is full. */
class Full extends Error {}

/**
 * No indexes and no stored counters: a box holds at most a few hundred rows, so scanning them is
 * cheap, while every index entry and counter update is another row written, and rows written are
 * the scarcest thing on Cloudflare's free plan. Tables with a text key are WITHOUT ROWID, so a
 * write is one row, not a row and an index entry. A batch costs three rows: stored, deleted once
 * collected, and the machine's receipt replaced.
 */
const SCHEMA = [
  "CREATE TABLE meta (k TEXT PRIMARY KEY, v) WITHOUT ROWID",
  "CREATE TABLE machines (id TEXT PRIMARY KEY, send_hash TEXT NOT NULL) WITHOUT ROWID",
  "CREATE TABLE items (seq INTEGER PRIMARY KEY, machine TEXT NOT NULL, data TEXT NOT NULL, size INTEGER NOT NULL, ts INTEGER NOT NULL)",
  "CREATE TABLE receipts (seq INTEGER PRIMARY KEY, machine TEXT NOT NULL, data TEXT NOT NULL, ts INTEGER NOT NULL)",
  "CREATE TABLE enrolls (id TEXT PRIMARY KEY, data TEXT NOT NULL, reply TEXT, ts INTEGER NOT NULL) WITHOUT ROWID",
];

const REQ: Cost = { req: 1, rw: 0, rr: 0 };
/** the row that stores the day's counters, written after every call the box takes */
const COUNTERS: Cost = { req: 0, rw: 1, rr: 0 };

/**
 * One hub's mailbox. Machines post sealed batches into it; the hub reads them, then deletes what it
 * imported and leaves a sealed receipt for each machine. Everything it stores is either a hash, an
 * ID or bytes it cannot read.
 *
 * Every call is metered: one request plus the SQLite rows it actually read and wrote, as the
 * cursors count them. The owner's calls (hub, machines, invite holders) count against the box's
 * daily quota; calls with a wrong key against a separate, small allowance. Before a call does
 * anything, the box checks that its quota and its grant from the relay's daily budget cover the
 * call's worst case; the grant is drawn from the Budget object a chunk at a time.
 *
 * A box that was never created (or was deleted) has no tables at all, so a call to it writes
 * nothing.
 */
export class Box extends DurableObject<Cloudflare.Env> {
  private sql: SqlStorage;
  private live: boolean | undefined;
  private meta = new Map<string, SqlStorageValue>();
  /** id → send hash, loaded when first needed */
  private machines: Map<string, string> | null = null;
  private meter: Meter;
  /** the UTC day the counters below are for */
  private day = -1;
  /** the owner's use today, for the quota. After a restart, it includes what was left of the
   * grant when the counters were stored, so a restart never hands out more. */
  private used: Cost = { ...ZERO };
  /** calls with a wrong key today */
  private bad = 0;
  /** nameplates made today */
  private plates = 0;
  /** cursors of the current call, and rows no cursor sees (alarms set, other objects' work) */
  private cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  private extra: Cost = { ...ZERO };
  private alarmAt: number | null | undefined;
  /** LIMITS.boxDbBytes; a field so tests can lower it */
  private maxDb: number = LIMITS.boxDbBytes;
  /** the last sequence number handed out, in memory */
  private lastSeq = 0;
  /** the most any call has used beyond the worst case it was admitted for (tests check it stays
   * at or below zero: if it didn't, the grant could be overspent) */
  private over: Cost = { req: -Infinity, rw: -Infinity, rr: -Infinity };
  /** messages since the counters were last stored */
  private unsaved = 0;
  /** the UTC day the counters were taken from the sockets for, after a wake (`fromSockets`) */
  private socketsDay = -1;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.meter = new Meter(env, LIMITS.grant);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---- making a box ----

  /** Is this ID taken? Used before the Worker spends any per-address allowance. */
  async isTaken(): Promise<boolean> {
    const t = this.has();
    this.take();
    return t;
  }

  /** Creates the box: 201, 409 if this ID is taken, or 429 if the relay's budget for new boxes is spent. */
  async init(readHash: string): Promise<Out> {
    if (this.has()) {
      this.take();
      return { s: 409 };
    }
    this.roll();
    const need = add(LIMITS.createCost, { req: 1, rw: 12, rr: 12 });
    const r = await this.meter.ensure("new", need, LIMITS.quotaYoung);
    if (!r.ok) {
      this.take();
      return { s: 429, e: "busy", until: r.until };
    }
    // made meanwhile, by a call that got in during the draw
    if (this.live) return { s: 409 };
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const s of SCHEMA) this.x(s);
      this.setMeta("read", readHash);
      this.setMeta("created", now);
    });
    this.live = true;
    this.machines = new Map();
    this.used = add(LIMITS.createCost, r.drew ? LIMITS.drawCost : ZERO);
    this.bad = 0;
    this.plates = 0;
    // a box nobody starts using deletes itself
    await this.alarmBy(now + LIMITS.emptyMs);
    this.saveDay();
    this.settle(true, true);
    return { s: 201 };
  }

  // ---- hub (read key) ----

  /** Counts a new nameplate against the box (the Worker then asks Nameplates for it). */
  async nameplate(readHash: string): Promise<Out> {
    return this.run(
      () => this.hubKey(readHash),
      () => add(LIMITS.nameplateCost, { req: 1, rw: 2, rr: 16 }),
      () => {
        if (this.plates >= LIMITS.nameplatesPerDay) return { s: 429, e: "quota", until: nextDay() };
        this.plates++;
        // the rows the Nameplates object writes for it
        this.extra = add(this.extra, LIMITS.nameplateCost);
        return { s: 204 };
      },
    );
  }

  async destroy(readHash: string): Promise<Out> {
    return this.run(
      () => this.hubKey(readHash),
      () => ({ req: 2, rw: this.rowCount() + 3, rr: LIMITS.opRowsRead }),
      async () => {
        await this.wipe();
        return { s: 204 };
      },
    );
  }

  async putMachine(readHash: string, id: string, sendHash: string): Promise<Out> {
    return this.run(
      () => this.hubKey(readHash),
      () => ({ req: 1, rw: 3, rr: LIMITS.opRowsRead }),
      () => {
        if (this.roleTaken(sendHash, "send", id)) return { s: 409 };
        const ms = this.machineMap();
        if (!ms.has(id) && (ms.size >= LIMITS.boxMachines || this.dbFull())) return { s: 507 };
        this.x("INSERT INTO machines (id, send_hash) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET send_hash = excluded.send_hash", id, sendHash);
        ms.set(id, sendHash);
        return { s: 204 };
      },
    );
  }

  async deleteMachine(readHash: string, id: string): Promise<Out> {
    return this.run(
      () => this.hubKey(readHash),
      () => {
        const n = this.x<{ n: number }>(
          "SELECT (SELECT COUNT(*) FROM items WHERE machine = ?) + (SELECT COUNT(*) FROM receipts WHERE machine = ?) AS n",
          id,
          id,
        ).one().n;
        return { req: 1, rw: n + 3, rr: LIMITS.opRowsRead };
      },
      () => {
        this.ctx.storage.transactionSync(() => {
          this.x("DELETE FROM items WHERE machine = ?", id);
          this.x("DELETE FROM receipts WHERE machine = ?", id);
          this.x("DELETE FROM machines WHERE id = ?", id);
        });
        this.machineMap().delete(id);
        for (const ws of this.ctx.getWebSockets(`m:${id}`)) shut(ws, 1000, "revoked");
        return { s: 204 };
      },
    );
  }

  /**
   * Items after `after`, oldest first, up to LIMITS.pageBytes and LIMITS.pageItems (always at least
   * one). `c` says this relay also takes `POST /collect` (see `collect`).
   */
  async read(readHash: string, after: number): Promise<Out<{ items: Item[]; more: boolean; c: 1 }>> {
    return this.run(
      () => this.hubKey(readHash),
      () => ({ req: 1, rw: 1, rr: LIMITS.opRowsRead }),
      () => ({ s: 200, b: { ...this.page(after), c: 1 } }),
    );
  }

  private page(after: number): { items: Item[]; more: boolean } {
    const items: Item[] = [];
    let bytes = 0;
    let more = false;
    const rows = this.x<Item & { size: number }>(
      "SELECT seq, machine, data, size FROM items WHERE seq > ? ORDER BY seq LIMIT ?",
      after,
      LIMITS.pageItems + 1,
    );
    for (const r of rows) {
      if (items.length >= LIMITS.pageItems || (items.length > 0 && bytes + r.size > LIMITS.pageBytes)) {
        more = true;
        break;
      }
      items.push({ seq: r.seq, machine: r.machine, data: r.data });
      bytes += r.size;
    }
    return { items, more };
  }

  /** Deletes items up to `upto` and queues a receipt for each machine named, in one transaction. */
  async done(readHash: string, upto: number, receipts: Record<string, string>): Promise<Out> {
    const named = Object.entries(receipts);
    return this.run(
      () => this.hubKey(readHash),
      () => this.confirmCost(upto, named.length, LIMITS.opRowsRead),
      async () => (await this.confirm(upto, named)) ?? { s: 204 },
    );
  }

  /**
   * `done` and `read` in one call: confirms what the hub took last time (`upto`, `receipts`; none
   * is fine) and returns what waits after it. A hub that confirms a page with its next collection
   * spends one call per collection instead of two, and the counters row is written once.
   */
  async collect(readHash: string, after: number, upto: number, receipts: Record<string, string>): Promise<Out<{ items: Item[]; more: boolean; c: 1 }>> {
    const named = Object.entries(receipts);
    return this.run(
      () => this.hubKey(readHash),
      () => this.confirmCost(upto, named.length, 2 * LIMITS.opRowsRead),
      async () => {
        const refused = await this.confirm(upto, named);
        if (refused) return refused;
        return { s: 200, b: { ...this.page(Math.max(after, upto)), c: 1 } };
      },
    );
  }

  private confirmCost(upto: number, receipts: number, rr: number): Cost {
    const n = upto > 0 ? this.x<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE seq <= ?", upto).one().n : 0;
    return { req: 1, rw: n + 2 * receipts + 3, rr };
  }

  /** The confirming part of `done` and `collect`: null when it's done, or why not (507). */
  private async confirm(upto: number, named: [string, string][]): Promise<{ s: 507 } | null> {
    const now = Date.now();
    try {
      this.ctx.storage.transactionSync(() => {
        this.x("DELETE FROM items WHERE seq <= ?", upto);
        if (named.length === 0) return;
        // receipts take room too, within the box's budget
        const size = named.reduce((t, [, d]) => t + d.length, 0);
        if (this.dbFull() || this.usedBytes() + size > LIMITS.boxBytes) throw new Full();
        const had = new Map<string, number[]>();
        for (const r of this.x<{ seq: number; machine: string }>("SELECT seq, machine FROM receipts")) {
          had.set(r.machine, [...(had.get(r.machine) ?? []), r.seq]);
        }
        const ms = this.machineMap();
        for (const [machine, data] of named) {
          // a machine revoked meanwhile gets nothing
          if (!ms.has(machine)) continue;
          // a receipt says everything the hub has from the machine, so only the newest matters:
          // it replaces the one before
          const seqs = had.get(machine) ?? [];
          if (seqs.length === 1) {
            this.x("UPDATE receipts SET seq = ?, data = ?, ts = ? WHERE seq = ?", this.next(), data, now, seqs[0]);
          } else {
            if (seqs.length > 1) this.x("DELETE FROM receipts WHERE machine = ?", machine);
            this.x("INSERT INTO receipts (seq, machine, data, ts) VALUES (?, ?, ?, ?)", this.next(), machine, data, now);
          }
          // its socket, if it has one open, deletes it when a newer one goes over it
          for (const ws of this.ctx.getWebSockets(`m:${machine}`)) ws.serializeAttachment({ ...att(ws), r: 1 });
        }
      });
    } catch (e) {
      if (e instanceof Full) return { s: 507 };
      throw e;
    }
    if (named.length > 0) await this.alarmBy(now + LIMITS.expiryMs);
    return null;
  }

  // ---- WebSockets ----
  //
  // The hub keeps one open (with the read key) to hear when something waits. A machine may keep
  // one too (with its send key, `live`): while the hub's says it takes batches (`?live=1`) and has
  // pinged lately, a machine's batch goes over its socket and the box passes it straight to the
  // hub, and the hub's receipt straight back, storing neither. Messages cost a twentieth of a
  // request and no rows, where a stored batch costs a request and three rows on each side. While
  // the hub is away (asleep, offline), machines are told so and keep their batches.

  /** A WebSocket: the hub's (read key, Worker sets X-Read-Hash) or a machine's (send key,
   * X-Send-Hash and X-Machine). */
  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return err(400);
    const sendHash = req.headers.get("x-send-hash");
    const o =
      sendHash === null
        ? await this.hubSocket(req.headers.get("x-read-hash") ?? "", new URL(req.url).searchParams.get("live") === "1")
        : await this.machineSocket(req.headers.get("x-machine") ?? "", sendHash);
    if (o.s === 101) return new Response(null, { status: 101, webSocket: o.b! });
    const res = respond(o);
    if (o.scope) res.headers.set("x-scope", o.scope);
    return res;
  }

  private hubSocket(readHash: string, live: boolean): Promise<Out<WebSocket>> {
    return this.run<WebSocket>(
      () => this.hubKey(readHash),
      () => ({ req: 1, rw: 1, rr: LIMITS.opRowsRead }),
      () => {
        const before = this.hubState();
        // each socket carries the order it was accepted in; beyond the cap, the oldest go
        const open = this.ctx.getWebSockets("hub").sort((a, b) => att(a).k - att(b).k);
        for (const old of open.slice(0, Math.max(0, open.length - (LIMITS.sockets - 1)))) shut(old, 1000, "replaced");
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server, ["hub"]);
        const a: Att = { k: open.length ? att(open[open.length - 1]).k + 1 : 1, at: Date.now(), c: this.created() };
        if (live) a.live = 1;
        server.serializeAttachment(a);
        const hello: Record<string, unknown> = { n: this.waiting(), e: this.enrollWaiting(), u: this.usedPct(), o: this.ownPct() };
        // which machines are there now (then `on` and `off` as they come and go)
        if (live) hello.m = this.present();
        server.send(JSON.stringify(hello));
        if (this.hubState() !== before) this.toMachines();
        return { s: 101, b: client };
      },
    );
  }

  private machineSocket(id: string, sendHash: string): Promise<Out<WebSocket>> {
    return this.run<WebSocket>(
      () => this.machineKey(id, sendHash),
      () => ({ req: 1, rw: 1, rr: LIMITS.opRowsRead }),
      () => {
        // one per machine: a new one replaces the last
        for (const old of this.ctx.getWebSockets(`m:${id}`)) shut(old, 1000, "replaced");
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server, ["m", `m:${id}`]);
        // a receipt stored while it was away
        const r = this.receiptsOf(id).pop();
        server.serializeAttachment({ k: 0, m: id, at: Date.now(), c: this.created(), ...(r ? { r: 1 as const } : {}) } satisfies Att);
        server.send(this.hubNote());
        if (r) server.send(JSON.stringify({ t: "receipt", data: r.data }));
        this.toHubs({ t: "on", m: id });
        return { s: 101, b: client };
      },
    );
  }

  /** "ping" is answered without waking the box (the auto-response); this sees anything else. */
  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
    if (msg === "ping") {
      ws.send("pong");
      return;
    }
    const a = att(ws);
    let v: Record<string, unknown> | null = null;
    try {
      if (typeof msg === "string") v = JSON.parse(msg);
    } catch {
      // not JSON
    }
    if (a.m !== undefined && v?.t === "batch" && (b64len(v.data) ?? Infinity) <= LIMITS.itemBytes) return this.batch(ws, a.m, v.data as string);
    if (a.m === undefined && a.live && v?.t === "receipt" && isMachine(v.m) && (b64len(v.data) ?? Infinity) <= LIMITS.receiptBytes) {
      return this.receipt(ws, v.m, v.data as string);
    }
    // nothing else is expected, and messages are billed
    shut(ws, 1008, "unexpected message");
  }

  /** A machine's batch: to the hub, or back to the machine with word that the hub is away. */
  private batch(ws: WebSocket, id: string, data: string): Promise<void> {
    return this.message(ws, ZERO, () => {
      const hub = this.liveHub();
      // (a revoked machine's socket is closed with it)
      if (hub) hub.send(JSON.stringify({ t: "batch", m: id, data }));
      else ws.send(this.hubNote());
    });
  }

  /** The hub's receipt for a machine: straight to it, or stored for it when it's gone. */
  private receipt(ws: WebSocket, id: string, data: string): Promise<void> {
    const there = this.ctx.getWebSockets(`m:${id}`);
    if (there.length === 0) return this.message(ws, () => this.confirmCost(0, 1, LIMITS.opRowsRead), async () => void (await this.confirm(0, [[id, data]])));
    const stored = there.some((s) => att(s).r);
    return this.message(
      ws,
      () => (stored ? { req: 0, rw: this.x<{ n: number }>("SELECT COUNT(*) AS n FROM receipts WHERE machine = ?", id).one().n, rr: LIMITS.opRowsRead } : ZERO),
      () => {
        const msg = JSON.stringify({ t: "receipt", data, u: this.usedPct(), o: this.ownPct() });
        for (const s of there) send(s, msg);
        // a stored one is older: it shouldn't come back when the machine reconnects
        if (stored) {
          this.x("DELETE FROM receipts WHERE machine = ?", id);
          for (const s of there) s.serializeAttachment({ ...att(s), r: undefined });
        }
      },
    );
  }

  /**
   * One message, metered like a call (`run`) but a twentieth of a request, and without storing the
   * counters every time: they travel in the sockets' attachments, which outlast hibernation, and
   * are stored every `msgSaveEvery` messages and when a socket closes.
   */
  private async message(ws: WebSocket, need: Cost | (() => Cost), body: () => void | Promise<void>): Promise<void> {
    if (!this.fromSockets() && !this.has()) {
      this.take();
      shut(ws, 1000, "deleted");
      return;
    }
    this.roll();
    const worst = add(add(typeof need === "function" ? need() : need, LIMITS.msgCost), COUNTERS);
    let save = false;
    try {
      const no = await this.admit(worst);
      if (no) {
        send(ws, JSON.stringify({ t: "busy", until: no.until, u: this.usedPct(), o: this.ownPct() }));
        return;
      }
      await body();
    } finally {
      save = ++this.unsaved >= LIMITS.msgSaveEvery;
      const m = add(add(this.take(), LIMITS.msgCost), save ? COUNTERS : ZERO);
      this.meter.spend(m);
      this.used = add(this.used, m);
      this.over = most(this.over, sub(m, worst));
      if (save) this.saveDay();
      else this.stamp();
    }
  }

  /**
   * A message the box woke for: the day's counters and the box's age from the sockets'
   * attachments, which every stored counters row and every message updates, so the message reads
   * no rows (loading the box's meta and machines would read about 20 per message, and messages
   * are the most frequent thing a box does). A socket open means the box exists: deleting it
   * closes them all. False when the box is loaded already, or the attachments don't say (a new
   * day): then it's loaded from storage as for a call.
   */
  private fromSockets(): boolean {
    if (this.live !== undefined) return false;
    const today = utcDay();
    if (this.socketsDay === today) return true;
    let q: Day | null = null;
    let c: number | undefined;
    for (const ws of this.ctx.getWebSockets()) {
      const a = att(ws);
      c ??= a.c;
      if (a.q?.d === today && a.q.req > (q?.req ?? -1)) q = a.q;
    }
    if (!q || c === undefined) return false;
    this.roll();
    this.used = { req: q.req, rw: q.rw, rr: q.rr };
    this.bad = q.bad;
    this.plates = q.np;
    if (q.g) this.meter.restore(this.day, q.g, q.p ?? null, q.l ?? 0);
    // (only what a message needs: a call loads the rest, and the counters again, from storage)
    this.meta.set("created", c);
    // they may be newer than the stored row
    this.unsaved = Math.max(this.unsaved, 1);
    this.socketsDay = today;
    return true;
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    shut(ws, code === 1005 ? 1000 : code, reason);
    this.closed(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.closed(ws);
  }

  /** A socket went: the hub hears a machine left, machines hear the hub did; and counters that
   * travelled only with the sockets are stored. */
  private closed(ws: WebSocket): void {
    const a = att(ws);
    if (a.m !== undefined) {
      if (!this.ctx.getWebSockets(`m:${a.m}`).some((s) => s !== ws)) this.toHubs({ t: "off", m: a.m });
    } else this.toMachines(ws); // (the closing socket may already be out of the list: no telling what changed)
    if (this.unsaved > 0 && this.has()) {
      this.roll();
      this.settle(true, false, true);
    }
  }

  /** The hub socket batches go to: the newest that takes them and has pinged lately. */
  private liveHub(except?: WebSocket): WebSocket | null {
    let best: WebSocket | null = null;
    for (const ws of this.ctx.getWebSockets("hub")) {
      if (ws === except || !att(ws).live || !this.fresh(ws)) continue;
      if (!best || att(ws).k > att(best).k) best = ws;
    }
    return best;
  }

  /** What machines do: send over their sockets (`live`), as before (`old`: the hub's app is older
   * and collects stored batches), or keep them (`away`). */
  private hubState(except?: WebSocket): "live" | "old" | "away" {
    if (this.liveHub(except)) return "live";
    return this.ctx.getWebSockets("hub").some((ws) => ws !== except && this.fresh(ws)) ? "old" : "away";
  }

  private fresh(ws: WebSocket): boolean {
    const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    return Math.max(pinged, att(ws).at ?? 0) > Date.now() - LIMITS.hubQuietMs;
  }

  private hubNote(except?: WebSocket): string {
    return JSON.stringify({ t: "hub", s: this.hubState(except), u: this.usedPct(), o: this.ownPct() });
  }

  /** Tells every machine's socket where the hub is. Outgoing messages are free. */
  private toMachines(except?: WebSocket): void {
    const msg = this.hubNote(except);
    for (const ws of this.ctx.getWebSockets("m")) send(ws, msg);
  }

  /** Tells the hub's sockets that take batches. */
  private toHubs(v: unknown): void {
    const msg = JSON.stringify(v);
    for (const ws of this.ctx.getWebSockets("hub")) if (att(ws).live) send(ws, msg);
  }

  /** Machines with a socket open. */
  private present(): string[] {
    return [...new Set(this.ctx.getWebSockets("m").map((ws) => att(ws).m!))];
  }

  /** The day's counters into every socket's attachment (no rows written). */
  private stamp(): void {
    const q = this.dayNow();
    for (const s of this.ctx.getWebSockets()) {
      try {
        s.serializeAttachment({ ...att(s), q });
      } catch {
        // closed meanwhile
      }
    }
  }

  // ---- machines (send key) ----

  async send(id: string, sendHash: string, data: string, size: number): Promise<Out<{ seq: number; receipts: Receipt[]; u: number; o: number }>> {
    return this.run(
      () => this.machineKey(id, sendHash),
      () => ({ req: 1, rw: 3, rr: LIMITS.opRowsRead }),
      async () => {
        // one pass over the queue: the box's and this machine's items and bytes
        const q = this.x<{ n: number; b: number; mn: number; mb: number }>(
          `SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b, COALESCE(SUM(machine = ?), 0) AS mn,
                  COALESCE(SUM(CASE WHEN machine = ? THEN size ELSE 0 END), 0) AS mb FROM items`,
          id,
          id,
        ).one();
        if (q.mn + 1 > LIMITS.machineItems || q.mb + size > LIMITS.machineBytes || q.n + 1 > LIMITS.boxItems) return { s: 507 };
        if (this.dbFull() || q.b + this.otherBytes() + size > LIMITS.boxBytes) return { s: 507 };
        const seq = this.next();
        const now = Date.now();
        this.x("INSERT INTO items (seq, machine, data, size, ts) VALUES (?, ?, ?, ?, ?)", seq, id, data, size, now);
        // the box is in use: from now on it isn't deleted for never having received anything
        if (!this.meta.has("fed")) this.setMeta("fed", 1);
        await this.alarmBy(now + LIMITS.expiryMs);
        this.notify(q.n + 1);
        // how much of the box's day is used: the machine sends less often as it fills
        return { s: 201, b: { seq, receipts: this.receiptsOf(id), u: this.usedPct(), o: this.ownPct() } };
      },
    );
  }

  async receipts(id: string, sendHash: string): Promise<Out<{ receipts: Receipt[]; u: number; o: number }>> {
    return this.run(
      () => this.machineKey(id, sendHash),
      () => ({ req: 1, rw: 0, rr: LIMITS.opRowsRead }),
      () => ({ s: 200, b: { receipts: this.receiptsOf(id), u: this.usedPct(), o: this.ownPct() } }),
    );
  }

  async ack(id: string, sendHash: string, upto: number): Promise<Out> {
    return this.run(
      () => this.machineKey(id, sendHash),
      () => ({ req: 1, rw: 2, rr: LIMITS.opRowsRead }),
      () => {
        this.x("DELETE FROM receipts WHERE machine = ? AND seq <= ?", id, upto);
        return { s: 204 };
      },
    );
  }

  // ---- invites: machines joining without a code ----
  //
  // The hub sets an enroll hash (of a key derived from its invite). A machine holding the invite
  // leaves one sealed request under a random ID; the hub reads the requests, and answers each one
  // under its ID. The relay can open neither: the request is sealed to the hub's public key.

  /** Sets (or with null, removes) the invite's key hash. Removing it also drops waiting requests. */
  async setEnroll(readHash: string, enrollHash: string | null): Promise<Out> {
    return this.run(
      () => this.hubKey(readHash),
      () => ({ req: 1, rw: this.enrollCount() + 3, rr: LIMITS.opRowsRead }),
      () => {
        // one key, one role: an invite key that is also the read key or a machine's send key would
        // give every invite holder that role too
        if (enrollHash !== null && this.roleTaken(enrollHash, "enroll")) return { s: 409 };
        this.ctx.storage.transactionSync(() => {
          const old = this.meta.get("enroll");
          // a new invite (or none): requests made with the old one go too
          if (enrollHash === null || old === undefined || !same(enrollHash, String(old))) this.x("DELETE FROM enrolls");
          if (enrollHash === null) {
            this.x("DELETE FROM meta WHERE k = 'enroll'");
            this.meta.delete("enroll");
          } else this.setMeta("enroll", enrollHash);
        });
        return { s: 204 };
      },
    );
  }

  /** Requests the hub hasn't answered yet. */
  async enrollments(readHash: string): Promise<Out<{ items: { id: string; data: string }[] }>> {
    return this.run(
      () => this.hubKey(readHash),
      () => ({ req: 1, rw: this.enrollCount() + 1, rr: LIMITS.opRowsRead }),
      () => {
        this.enrollPurge();
        const items = this.x<{ id: string; data: string }>("SELECT id, data FROM enrolls WHERE reply IS NULL ORDER BY ts, id").toArray();
        return { s: 200, b: { items } };
      },
    );
  }

  /** The hub's answer to one request. Each request is answered once. */
  async enrollReply(readHash: string, id: string, data: string): Promise<Out> {
    return this.run(
      () => this.hubKey(readHash),
      () => ({ req: 1, rw: this.enrollCount() + 2, rr: LIMITS.opRowsRead }),
      () => {
        this.enrollPurge();
        const r = this.x<Enroll>("SELECT * FROM enrolls WHERE id = ?", id).toArray()[0];
        if (!r) return { s: 404 };
        if (r.reply !== null) return { s: 409 };
        if (this.dbFull() || this.usedBytes() + data.length > LIMITS.boxBytes) return { s: 507 };
        this.x("UPDATE enrolls SET reply = ? WHERE id = ?", data, id);
        return { s: 204 };
      },
    );
  }

  /** A machine's request, with the invite's key. */
  async enroll(enrollHash: string, id: string, data: string): Promise<Out> {
    return this.run(
      () => this.inviteKey(enrollHash),
      () => ({ req: 1, rw: this.enrollCount() + 2, rr: LIMITS.opRowsRead }),
      async () => {
        this.enrollPurge();
        if (this.x("SELECT 1 FROM enrolls WHERE id = ?", id).toArray().length > 0) return { s: 409 };
        // answered ones count too (they're kept an hour): an hourly cap per box, after the key check
        const c = this.x<{ all: number; waiting: number }>(
          "SELECT COUNT(*) AS \"all\", COALESCE(SUM(reply IS NULL), 0) AS waiting FROM enrolls",
        ).one();
        if (c.waiting >= LIMITS.enrollPending || c.all >= LIMITS.enrollKept) return { s: 507 };
        if (this.dbFull() || this.usedBytes() + data.length > LIMITS.boxBytes) return { s: 507 };
        const now = Date.now();
        this.x("INSERT INTO enrolls (id, data, ts) VALUES (?, ?, ?)", id, data, now);
        // gone within the hour, even in a box nobody calls
        await this.alarmBy(now + LIMITS.enrollMs + 1000);
        this.notify();
        return { s: 201 };
      },
    );
  }

  /** The hub's answer, if there is one yet. Only with the invite's key and the request's ID. */
  async enrollAnswer(enrollHash: string, id: string): Promise<Out<{ reply: string | null }>> {
    return this.run(
      () => this.inviteKey(enrollHash),
      () => ({ req: 1, rw: this.enrollCount(), rr: LIMITS.opRowsRead }),
      () => {
        this.enrollPurge();
        const r = this.x<Enroll>("SELECT * FROM enrolls WHERE id = ?", id).toArray()[0];
        if (!r) return { s: 404 };
        return { s: 200, b: { reply: r.reply } };
      },
    );
  }

  // ---- housekeeping ----

  /**
   * Runs when the next thing expires: deletes items and receipts 7 days old and invite requests an
   * hour old, and the whole box when it was never used (no machine 48 hours after it was made, or
   * no batch ever after 14 days), when its hub is gone for 90 days, or when it was made before box
   * IDs were signed (nothing can reach it any more). Its rows come out of the relay's budget like
   * any call's, but not out of the box's quota; if the budget is spent, it tries again tomorrow.
   */
  async alarm(): Promise<void> {
    this.alarmAt = null;
    if (!this.has()) {
      this.take();
      return;
    }
    this.roll();
    const now = Date.now();
    const created = this.created();
    const fed = this.meta.has("fed");
    const gone =
      !(created > 0) ||
      this.seen() + LIMITS.abandonMs <= now ||
      (!fed && this.machineMap().size === 0 && now >= created + LIMITS.emptyMs) ||
      (!fed && now >= created + LIMITS.unfedMs);
    const cut = now - LIMITS.expiryMs;
    const need: Cost = gone
      ? { req: 3, rw: this.rowCount() + 3, rr: LIMITS.opRowsRead }
      : {
          req: 1,
          rw:
            this.x<{ n: number }>(
              `SELECT (SELECT COUNT(*) FROM items WHERE ts <= ?) + (SELECT COUNT(*) FROM receipts WHERE ts <= ?)
                    + (SELECT COUNT(*) FROM enrolls WHERE ts < ?) AS n`,
              cut,
              cut,
              now - LIMITS.enrollMs,
            ).one().n + 2,
          rr: LIMITS.opRowsRead,
        };
    const r = await this.meter.ensure(created > 0 ? this.pool() : "old", need);
    if (!r.ok) {
      // the relay's budget is spent for today: try again tomorrow, spread over an hour
      const at = r.until + Math.floor(Math.random() * HOUR);
      await this.ctx.storage.setAlarm(at);
      this.alarmAt = at;
      this.extra.rw++;
      this.settle(false, true);
      return;
    }
    if (r.drew) this.saveDay();
    if (gone) {
      await this.wipe();
      this.settle(false, true);
      return;
    }
    this.ctx.storage.transactionSync(() => {
      this.x("DELETE FROM items WHERE ts <= ?", cut);
      this.x("DELETE FROM receipts WHERE ts <= ?", cut);
    });
    this.enrollPurge();
    await this.schedule(now);
    this.settle(false, true);
  }

  // ---- metering ----

  /** sql.exec, keeping the cursor so the call can be charged the rows it read and wrote. */
  private x<T extends Record<string, SqlStorageValue>>(q: string, ...args: SqlStorageValue[]): SqlStorageCursor<T> {
    const c = this.sql.exec<T>(q, ...args);
    this.cursors.push(c as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>);
    return c;
  }

  /** What the current call has used so far, and start counting afresh. */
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

  /**
   * Charges the call: always against the grant, and the owner's calls against the quota too. With
   * `save`, then stores the counters, their row charged to this call.
   */
  private settle(owner: boolean, request: boolean, save = false): Cost {
    const m = add(add(this.take(), request ? REQ : ZERO), save ? COUNTERS : ZERO);
    this.meter.spend(m);
    if (owner) this.used = add(this.used, m);
    if (save) {
      this.saveDay();
      // already charged above
      this.cursors = [];
    }
    return m;
  }

  /**
   * One call: the box must exist; `who` checks the key (a wrong one counts as a stranger's call);
   * `need` is the call's worst case, which the quota and the grant must cover before `body` runs.
   * Calls refused after the key check are charged too.
   */
  private async run<T>(who: () => Who, need: () => Cost, body: () => Out<T> | Promise<Out<T>>): Promise<Out<T>> {
    if (!this.has()) {
      this.take();
      return { s: 404, scope: "gone" };
    }
    let owner = false;
    let admitted = false;
    let worst: Cost | null = null;
    try {
      this.roll();
      const w = who();
      if (w === null) return this.stranger();
      owner = true;
      // the call's own worst case, plus the row that stores the counters
      worst = add(need(), COUNTERS);
      const no = await this.admit(worst);
      if (no) return no;
      admitted = true;
      if (w === "hub") this.hubSeen();
      return await body();
    } finally {
      // (nothing to store in a box the call deleted)
      const m = this.settle(owner, true, admitted && this.live === true);
      if (worst) this.over = most(this.over, sub(m, worst));
    }
  }

  /** A wrong key: 401, and past the day's allowance for strangers, 429 without touching storage. */
  private stranger(): Out<never> {
    if (this.bad >= LIMITS.strangersPerDay) return { s: 429, until: nextDay(), scope: "key" };
    this.bad++;
    // stored once, so a restart doesn't hand out another allowance
    if (this.bad === LIMITS.strangersPerDay) this.saveDay();
    return { s: 401 };
  }

  /** Checks the quota and the grant against a call's worst case, drawing from the budget if needed. */
  private async admit(need: Cost): Promise<Out<never> | null> {
    const quota = this.young() ? LIMITS.quotaYoung : LIMITS.quotaOld;
    if (!fits(add(this.used, need), quota)) return { s: 429, e: "quota", until: nextDay(), scope: "box" };
    const r = await this.meter.ensure(this.pool(), need, sub(quota, this.used));
    if (!r.ok) return { s: 429, e: "busy", until: r.until, scope: "box" };
    // (stored with the counters at the end of the call)
    if (r.drew) this.used = add(this.used, LIMITS.drawCost);
    return null;
  }

  /** A new UTC day: the counters start over (and the grant, which was for yesterday). */
  private roll(): void {
    const d = utcDay();
    if (d === this.day) return;
    this.day = d;
    this.meter.roll(d);
    this.used = { ...ZERO };
    this.bad = 0;
    this.plates = 0;
  }

  /** Stores the day's counters, and what's left of the grant, in one meta row. */
  private saveDay(): void {
    this.setMeta("q", JSON.stringify(this.dayNow()));
    this.unsaved = 0;
    this.stamp();
  }

  private dayNow(): Day {
    return { d: this.day, ...this.used, bad: this.bad, np: this.plates, ...this.meter.held() };
  }

  /**
   * What machines pace by (`u`): how much of today's quota the box has used, in percent (its most
   * used part), or how hard the relay's day is being spent (`load` in budget.ts), whichever is more.
   * Since the relay is shared, the second slows everyone a little before anyone is refused.
   */
  private usedPct(): number {
    return Math.max(this.ownPct(), this.meter.load);
  }

  /** How much of today's quota the box has used, in percent (`o`, for showing). */
  private ownPct(): number {
    const quota = this.young() ? LIMITS.quotaYoung : LIMITS.quotaOld;
    const f = Math.max(this.used.req / quota.req, this.used.rw / quota.rw, this.used.rr / quota.rr);
    return Math.min(100, Math.ceil(f * 100));
  }

  private young(): boolean {
    return Date.now() - this.created() < LIMITS.youngMs;
  }

  private pool(): Pool {
    return this.young() ? "new" : "old";
  }

  // ---- internals ----

  private has(): boolean {
    if (this.live === undefined) {
      this.live = this.x("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
      if (this.live) this.loadMeta();
    }
    return this.live;
  }

  private loadMeta(): void {
    this.meta = new Map();
    for (const r of this.x<{ k: string; v: SqlStorageValue }>("SELECT k, v FROM meta")) this.meta.set(r.k, r.v);
    this.roll();
    try {
      let q = JSON.parse(String(this.meta.get("q") ?? "null")) as Day | null;
      if (q?.d !== this.day) q = null;
      // messages since then counted only in the sockets' attachments: the furthest along wins
      // (what's used only grows in a day)
      for (const ws of this.ctx.getWebSockets()) {
        const a = att(ws).q;
        if (a?.d === this.day && a.req > (q?.req ?? -1)) {
          q = a;
          this.unsaved = 1;
        }
      }
      if (q) {
        this.used = { req: q.req, rw: q.rw, rr: q.rr };
        this.bad = q.bad;
        this.plates = q.np;
        // stored before grants were (they counted it as used): no grant then
        if (q.g) this.meter.restore(this.day, q.g, q.p ?? null, q.l ?? 0);
      }
    } catch {
      // unreadable: start the day from nothing
    }
  }

  private setMeta(k: string, v: SqlStorageValue): void {
    this.x("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
    this.meta.set(k, v);
  }

  private created(): number {
    return Number(this.meta.get("created") ?? NaN);
  }

  private seen(): number {
    return Number(this.meta.get("seen") ?? this.created());
  }

  /** Notes that the hub called (written at most daily). */
  private hubSeen(): void {
    const now = Date.now();
    if (now - this.seen() > LIMITS.seenEveryMs) this.setMeta("seen", now);
  }

  private hubKey(readHash: string): Who {
    return same(readHash, String(this.meta.get("read"))) ? "hub" : null;
  }

  private inviteKey(enrollHash: string): Who {
    const want = this.meta.get("enroll");
    return want !== undefined && same(enrollHash, String(want)) ? "invite" : null;
  }

  /** An unknown machine and a wrong key look the same. */
  private machineKey(id: string, sendHash: string): Who {
    return same(sendHash, this.machineMap().get(id) ?? "0".repeat(64)) ? "machine" : null;
  }

  private machineMap(): Map<string, string> {
    if (!this.machines) {
      this.machines = new Map();
      for (const m of this.x<{ id: string; send_hash: string }>("SELECT id, send_hash FROM machines")) this.machines.set(m.id, m.send_hash);
    }
    return this.machines;
  }

  /**
   * The box's sequence numbers, shared by items and receipts: the time in microseconds, or one
   * more than the last if that's later. Nothing is stored for it (a stored counter would be a row
   * written on every batch). After a restart it starts above every number still in the box.
   */
  private next(): number {
    if (this.lastSeq === 0) {
      this.lastSeq = Math.max(
        this.x<{ n: number }>("SELECT COALESCE(MAX(seq), 0) AS n FROM items").one().n,
        this.x<{ n: number }>("SELECT COALESCE(MAX(seq), 0) AS n FROM receipts").one().n,
      );
    }
    this.lastSeq = Math.max(Date.now() * 1000, this.lastSeq + 1);
    return this.lastSeq;
  }

  /** Is this hash already the read key, the invite key, or another machine's send key? */
  private roleTaken(hash: string, as: "enroll" | "send", machine?: string): boolean {
    if (same(hash, String(this.meta.get("read")))) return true;
    const inv = this.meta.get("enroll");
    if (as === "send" && inv !== undefined && same(hash, String(inv))) return true;
    for (const [id, sh] of this.machineMap()) if (id !== machine && same(hash, sh)) return true;
    return false;
  }

  private enrollPurge(): void {
    this.x("DELETE FROM enrolls WHERE ts < ?", Date.now() - LIMITS.enrollMs);
  }

  private enrollCount(): number {
    return this.x<{ n: number }>("SELECT COUNT(*) AS n FROM enrolls").one().n;
  }

  private enrollWaiting(): number {
    return this.x<{ n: number }>("SELECT COUNT(*) AS n FROM enrolls WHERE reply IS NULL").one().n;
  }

  /** Every row the box holds: what deleting it writes. */
  private rowCount(): number {
    return this.x<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM items) + (SELECT COUNT(*) FROM receipts) + (SELECT COUNT(*) FROM machines)
            + (SELECT COUNT(*) FROM enrolls) + (SELECT COUNT(*) FROM meta) AS n`,
    ).one().n;
  }

  private receiptsOf(id: string): Receipt[] {
    return this.x<Receipt>("SELECT seq, data FROM receipts WHERE machine = ? ORDER BY seq", id).toArray();
  }

  /** Receipts, invite requests and replies: what the box holds besides batches. */
  private otherBytes(): number {
    return this.x<{ n: number }>(
      `SELECT (SELECT COALESCE(SUM(LENGTH(data)), 0) FROM receipts)
            + (SELECT COALESCE(SUM(LENGTH(data) + COALESCE(LENGTH(reply), 0)), 0) FROM enrolls) AS n`,
    ).one().n;
  }

  /** What the box holds against its budget: waiting batches, receipts, invite requests and replies. */
  private usedBytes(): number {
    return this.x<{ n: number }>("SELECT COALESCE(SUM(size), 0) AS n FROM items").one().n + this.otherBytes();
  }

  /** The database itself, indexes and all, has reached its ceiling. */
  private dbFull(): boolean {
    return this.ctx.storage.sql.databaseSize > this.maxDb;
  }

  private waiting(): number {
    return this.x<{ n: number }>("SELECT COUNT(*) AS n FROM items").one().n;
  }

  /** Tells the hub's sockets what waits. */
  private notify(n?: number): void {
    const sockets = this.ctx.getWebSockets("hub");
    if (sockets.length === 0) return;
    const msg = JSON.stringify({ n: n ?? this.waiting(), e: this.enrollWaiting(), u: this.usedPct(), o: this.ownPct() });
    for (const ws of sockets) {
      try {
        ws.send(msg);
      } catch {
        // closed meanwhile
      }
    }
  }

  /** Makes sure the alarm runs by `t`. */
  private async alarmBy(t: number): Promise<void> {
    if (this.alarmAt === undefined) this.alarmAt = await this.ctx.storage.getAlarm();
    if (this.alarmAt !== null && this.alarmAt <= t) return;
    await this.ctx.storage.setAlarm(t);
    this.alarmAt = t;
    this.extra.rw++;
  }

  /** Sets the alarm for the next thing that expires (at least a minute away). */
  private async schedule(now: number): Promise<void> {
    const m = this.x<{ a: number | null; b: number | null; c: number | null }>(
      "SELECT (SELECT MIN(ts) FROM items) AS a, (SELECT MIN(ts) FROM receipts) AS b, (SELECT MIN(ts) FROM enrolls) AS c",
    ).one();
    const created = this.created();
    const fed = this.meta.has("fed");
    const t = [this.seen() + LIMITS.abandonMs];
    if (!fed) t.push(created + LIMITS.unfedMs);
    if (!fed && this.machineMap().size === 0) t.push(created + LIMITS.emptyMs);
    if (m.a !== null) t.push(m.a + LIMITS.expiryMs);
    if (m.b !== null) t.push(m.b + LIMITS.expiryMs);
    if (m.c !== null) t.push(m.c + LIMITS.enrollMs + 1000);
    const at = Math.max(Math.min(...t), now + MINUTE);
    await this.ctx.storage.setAlarm(at);
    this.alarmAt = at;
    this.extra.rw++;
  }

  private async wipe(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1000, "deleted");
      } catch {
        // already closing
      }
    }
    // row by row, so the rows written are counted
    this.ctx.storage.transactionSync(() => {
      for (const t of ["items", "receipts", "machines", "enrolls", "meta"]) this.x(`DELETE FROM ${t}`);
    });
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.live = false;
    this.meta = new Map();
    this.machines = null;
    this.alarmAt = null;
    this.lastSeq = 0;
    // one fewer box alive: room for a new one
    await this.env.CENSUS.get(this.env.CENSUS.idFromName("all")).release();
    this.extra = add(this.extra, { req: 1, rw: 2, rr: 1 });
  }
}
