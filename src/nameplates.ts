import { DurableObject } from "cloudflare:workers";
import { LIMITS, same, type Out } from "./util";

export type Side = "hub" | "joiner";
type Plate = { n: number; box: string; read_hash: string; created: number; last_i: number };

/**
 * Short numbers two machines use to find each other when pairing across the internet. One object
 * holds all of them: they are few, small and live for ten minutes.
 *
 * The messages are SPAKE2 messages and then data sealed with the key both sides agreed on, so the
 * relay sees only random-looking bytes. Each side may post twice; after that the nameplate is spent.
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

  async post(n: number, side: Side, readHash: string | null, data: string): Promise<Out<{ i: number }>> {
    const p = this.plate(n, side, readHash);
    if (typeof p === "number") return { s: p };
    const sent = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM msgs WHERE n = ? AND side = ?", n, side).one().c;
    if (sent >= LIMITS.nameplateMsgsPerSide) return { s: 404 };
    const i = p.last_i + 1;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO msgs (n, i, side, data) VALUES (?, ?, ?, ?)", n, i, side, data);
      this.sql.exec("UPDATE plates SET last_i = ? WHERE n = ?", i, n);
    });
    return { s: 201, b: { i } };
  }

  /** What the other side posted after `after`. */
  async read(n: number, side: Side, readHash: string | null, after: number): Promise<Out<{ msgs: { i: number; data: string }[] }>> {
    const p = this.plate(n, side, readHash);
    if (typeof p === "number") return { s: p };
    const msgs = this.sql
      .exec<{ i: number; data: string }>("SELECT i, data FROM msgs WHERE n = ? AND side <> ? AND i > ? ORDER BY i", n, side, after)
      .toArray();
    return { s: 200, b: { msgs } };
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
    if (side === "hub" && !same(readHash ?? "", p.read_hash)) return 401;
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
