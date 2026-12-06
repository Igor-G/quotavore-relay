import { DurableObject } from "cloudflare:workers";
import { LIMITS, same, sha256hex, type Out } from "./util";

export type Side = "hub" | "joiner";
type Plate = { n: number; box: string; read_hash: string; created: number; last_i: number };

/**
 * Short numbers two machines use to find each other when pairing across the internet. One object
 * holds all of them: they are few, small and live for ten minutes.
 *
 * The messages are SPAKE2 messages and then data sealed with the key both sides agreed on, so the
 * relay sees only random-looking bytes.
 *
 * Anyone may post on the joiner side, so a stranger can post first. To keep that from spoiling the
 * real joiner's turn, each joining address gets its own two messages, and the hub sees which
 * address (as an opaque tag, `from`) sent each one. The hub can answer one joiner only (`to`): a
 * joiner reads the hub's messages addressed to it and those addressed to no one.
 */
export class Nameplates extends DurableObject<Cloudflare.Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS plates (
      n INTEGER PRIMARY KEY, box TEXT NOT NULL, read_hash TEXT NOT NULL,
      created INTEGER NOT NULL, last_i INTEGER NOT NULL DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS msgs (
      n INTEGER NOT NULL, i INTEGER NOT NULL, side TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (n, i))`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS plates_box ON plates (box, created)");
    // added later: who sent a joiner message, and who a hub message is for
    const cols = this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('msgs')").toArray().map((c) => c.name);
    if (!cols.includes("src")) this.sql.exec("ALTER TABLE msgs ADD COLUMN src TEXT");
    if (!cols.includes("dest")) this.sql.exec("ALTER TABLE msgs ADD COLUMN dest TEXT");
  }

  /** A new nameplate for a box whose read key the Worker has already checked. */
  async create(box: string, readHash: string): Promise<Out<{ nameplate: number }>> {
    this.purge();
    const mine = this.sql.exec<{ n: number }>("SELECT n FROM plates WHERE box = ? ORDER BY created, n", box).toArray();
    // a box keeps only its newest few: a new one replaces the oldest
    for (const { n } of mine.slice(0, Math.max(0, mine.length - (LIMITS.nameplatesPerBox - 1)))) this.drop(n);
    const n = this.free();
    if (n === null) return { s: 507 };
    this.sql.exec("INSERT INTO plates (n, box, read_hash, created) VALUES (?, ?, ?, ?)", n, box, readHash, Date.now());
    return { s: 201, b: { nameplate: n } };
  }

  /**
   * One message. A joiner's `caller` is its hashed address; the hub's `to` is a joiner's tag, or
   * null for every joiner.
   */
  async post(n: number, side: Side, readHash: string | null, data: string, caller: string, to: string | null = null): Promise<Out<{ i: number }>> {
    const p = this.plate(n, side, readHash);
    if (typeof p === "number") return { s: p };
    const src = side === "joiner" ? await this.tag(p, caller) : null;
    const count = (where: string, ...args: SqlStorageValue[]) =>
      this.sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM msgs WHERE n = ? AND ${where}`, n, ...args).one().c;
    if (side === "hub" && count("side = 'hub'") >= LIMITS.nameplateHubMsgs) return { s: 404 };
    if (side === "joiner" && (count("side = 'joiner'") >= LIMITS.nameplateJoinerMsgs || count("src = ?", src) >= LIMITS.nameplateMsgsPerJoiner)) {
      return { s: 404 };
    }
    const i = p.last_i + 1;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO msgs (n, i, side, data, src, dest) VALUES (?, ?, ?, ?, ?, ?)", n, i, side, data, src, side === "hub" ? to : null);
      this.sql.exec("UPDATE plates SET last_i = ? WHERE n = ?", i, n);
    });
    return { s: 201, b: { i } };
  }

  /** What the other side posted after `after`: for the hub, with each joiner's tag (`from`); for
   * a joiner, the hub's messages to it and to everyone. */
  async read(n: number, side: Side, readHash: string | null, after: number, caller: string): Promise<Out<{ msgs: { i: number; data: string; from?: string }[] }>> {
    const p = this.plate(n, side, readHash);
    if (typeof p === "number") return { s: p };
    if (side === "hub") {
      const msgs = this.sql
        .exec<{ i: number; data: string; from: string | null }>(
          "SELECT i, data, src AS \"from\" FROM msgs WHERE n = ? AND side = 'joiner' AND i > ? ORDER BY i",
          n,
          after,
        )
        .toArray()
        .map(({ i, data, from }) => (from === null ? { i, data } : { i, data, from }));
      return { s: 200, b: { msgs } };
    }
    const src = await this.tag(p, caller);
    const msgs = this.sql
      .exec<{ i: number; data: string }>(
        "SELECT i, data FROM msgs WHERE n = ? AND side = 'hub' AND i > ? AND (dest IS NULL OR dest = ?) ORDER BY i",
        n,
        after,
        src,
      )
      .toArray();
    return { s: 200, b: { msgs } };
  }

  /** A joiner's tag on one nameplate: 64 bits of a hash of its address, different on every
   * nameplate, so tags can't be followed across pairings. */
  private async tag(p: Plate, caller: string): Promise<string> {
    return (await sha256hex(`${p.n}:${p.created}:${caller}`)).slice(0, 16);
  }

  async remove(n: number, readHash: string): Promise<Out> {
    const p = this.plate(n, "hub", readHash);
    if (typeof p === "number") return { s: p };
    this.drop(n);
    return { s: 204 };
  }

  private plate(n: number, side: Side, readHash: string | null): Plate | number {
    this.purge();
    const p = this.sql.exec<Plate>("SELECT * FROM plates WHERE n = ?", n).toArray()[0];
    if (!p) return 404;
    // a wrong hub key looks like no nameplate at all, so the hub side can't tell which exist
    if (side === "hub" && !same(readHash ?? "", p.read_hash)) return 404;
    return p;
  }

  private free(): number | null {
    const taken = (n: number) => this.sql.exec("SELECT 1 FROM plates WHERE n = ?", n).toArray().length > 0;
    for (let tries = 0; tries < 16; tries++) {
      const n = 1 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9999);
      if (!taken(n)) return n;
    }
    // nearly full: take the lowest free number, if there is one
    const row = this.sql
      .exec<{ n: number }>(
        `WITH RECURSIVE k(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM k WHERE n < 9999)
         SELECT n FROM k WHERE n NOT IN (SELECT n FROM plates) LIMIT 1`,
      )
      .toArray()[0];
    return row?.n ?? null;
  }

  private drop(n: number): void {
    this.sql.exec("DELETE FROM msgs WHERE n = ?", n);
    this.sql.exec("DELETE FROM plates WHERE n = ?", n);
  }

  private purge(): void {
    const cut = Date.now() - LIMITS.nameplateMs;
    this.sql.exec("DELETE FROM msgs WHERE n IN (SELECT n FROM plates WHERE created < ?)", cut);
    this.sql.exec("DELETE FROM plates WHERE created < ?", cut);
  }
}
