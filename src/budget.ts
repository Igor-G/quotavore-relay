import { DurableObject } from "cloudflare:workers";
import { DAY, LIMITS, ZERO, add, ceilings, fits, least, nextDay, sub, utcDay, type Cost } from "./util";

/** Who draws: boxes younger than LIMITS.youngMs, older boxes, and the Nameplates object. */
export type Pool = "new" | "old" | "plates";

/** `old`: what older boxes were granted the day before, so new boxes can have what they won't need */
type Totals = { day: number; all: Cost; pools: Record<Pool, Cost>; old?: Cost };

export type Draw = { ok: true; grant: Cost; day: number; load: number } | { ok: false; until: number };

/**
 * How hard the relay's day is being spent, as a percent for machines to pace by: the share of the
 * ceiling (of the pool a box draws from, or of the whole budget) used, against the share of the UTC
 * day gone. At 80% of the pace that would use exactly the ceiling by midnight it is 50, where
 * machines start sending less often (`relay::pace` in Quotavore: every 30 minutes); at that pace
 * itself 70 (hourly), and 85 (every 4 hours) at 115% of it. So as more machines share the relay,
 * each gets news through less often, instead of all of them being refused for the rest of the day
 * once it's spent. The first three hours count as three hours, so the grants boxes hold at the
 * start of a day don't read as a rush.
 */
export function load(used: Cost, ceil: Cost, now: number): number {
  const f = Math.max((now % DAY) / DAY, 0.125);
  const r = Math.max(used.req / ceil.req, used.rw / ceil.rw, used.rr / ceil.rr) / f;
  return Math.max(0, Math.min(100, Math.round(r < 0.8 ? 62.5 * r : 50 + 100 * (r - 0.8))));
}

/**
 * What boxes younger than a week may have together today: their share of the ceilings, or
 * everything older boxes won't need (a quarter more than they had yesterday), whichever is more.
 * The share keeps a wave of new boxes from starving the people already using the relay; when few
 * of those are around (a relay just started, or a launch), new boxes needn't wait for them.
 */
export function newCap(ceil: Cost, old: Cost | undefined): Cost {
  const s = LIMITS.poolNew;
  const spare = (k: keyof Cost) => (old ? Math.floor(ceil[k] - 1.25 * old[k]) : 0);
  return {
    req: Math.max(Math.floor(ceil.req * s.req), spare("req")),
    rw: Math.max(Math.floor(ceil.rw * s.rw), spare("rw")),
    rr: Math.max(Math.floor(ceil.rr * s.rr), spare("rr")),
  };
}

const fresh = (day: number): Totals => ({ day, all: { ...ZERO }, pools: { new: { ...ZERO }, old: { ...ZERO }, plates: { ...ZERO } } });
const floor0 = (c: Cost): Cost => ({ req: Math.max(0, c.req), rw: Math.max(0, c.rw), rr: Math.max(0, c.rr) });

/**
 * The whole relay's daily budget of Durable Object requests, rows written and rows read: one
 * object for everyone. Boxes don't ask it per call: they draw a grant now and then, spend it
 * themselves, and give back what they didn't use at their next draw. What has been granted today
 * never exceeds the ceilings, and boxes younger than a week (and nameplates) together never get
 * more than their share, so a wave of new boxes can't starve the people already using the relay.
 *
 * It keeps its totals in memory and stores them once per grant. If it's evicted between the two,
 * nothing is lost; if it's evicted after a refusal, the refused draw's returns are forgotten,
 * which only makes the totals higher than they really are.
 */
export class Budget extends DurableObject<Cloudflare.Env> {
  private t: Totals | null = null;

  /**
   * Gives back `ret` (what's left of the caller's last grant, from `retPool`; negative if it
   * spent more), then grants `want` from `pool`, or less, but never less than `need`. Refuses
   * until the next UTC day once the ceiling or the pool's share can't cover `need`.
   */
  async draw(pool: Pool, day: number, retPool: Pool | null, ret: Cost | null, want: Cost, need: Cost): Promise<Draw> {
    const now = Date.now();
    const today = utcDay(now);
    if (!this.t) this.t = (await this.ctx.storage.get<Totals>("t")) ?? fresh(today);
    if (this.t.day !== today) this.t = this.next(today);
    const t = this.t;
    if (ret && retPool && day === today) {
      t.all = floor0(sub(t.all, ret));
      t.pools[retPool] = floor0(sub(t.pools[retPool], ret));
    }
    // this call itself: a request, a row read (once) and the row written below
    const own = LIMITS.drawCost;
    const ceil = ceilings(this.env);
    let room = sub(ceil, add(t.all, own));
    let cap: Cost | null = null;
    if (pool === "new") cap = newCap(ceil, t.old);
    else if (pool === "plates") {
      const share = LIMITS.poolPlates;
      cap = { req: Math.floor(ceil.req * share.req), rw: Math.floor(ceil.rw * share.rw), rr: Math.floor(ceil.rr * share.rr) };
    }
    if (cap) room = least(room, sub(cap, add(t.pools[pool], own)));
    if (!fits(need, room)) {
      t.all = add(t.all, { req: 1, rw: 0, rr: 0 });
      return { ok: false, until: nextDay(now) };
    }
    const grant = least(want, room);
    t.all = add(t.all, add(grant, own));
    t.pools[pool] = add(t.pools[pool], add(grant, own));
    await this.ctx.storage.put("t", t);
    const busy = Math.max(load(t.all, ceil, now), cap ? load(t.pools[pool], cap, now) : 0);
    return { ok: true, grant, day: today, load: busy };
  }

  /** A new day's totals, carrying what older boxes had: only from the day just over (not known
   * after a day nobody drew, so new boxes get their share and no more). */
  private next(day: number): Totals {
    const t = fresh(day);
    if (this.t && this.t.day === day - 1) t.old = { ...this.t.pools.old };
    return t;
  }

  /** Today's totals, for tests and curious operators. */
  async totals(): Promise<Totals> {
    if (!this.t) this.t = (await this.ctx.storage.get<Totals>("t")) ?? fresh(utcDay());
    if (this.t.day !== utcDay()) this.t = this.next(utcDay());
    return this.t;
  }
}

/**
 * A Durable Object's side of the budget: the grant it holds for today, and drawing more. Only one
 * draw runs at a time; calls that arrive meanwhile wait for it.
 */
export class Meter {
  grant: Cost = { ...ZERO };
  day = -1;
  /** how hard the relay's day is being spent, as the last draw said (`load`) */
  load = 0;
  /** the budget refused: don't ask again before this */
  busyUntil = 0;
  private pool: Pool | null = null;
  private lock: Promise<void> | null = null;

  constructor(
    private env: Cloudflare.Env,
    private chunk: Cost,
  ) {}

  /** A new UTC day: yesterday's grant is void (the budget has started over too). */
  roll(day: number): void {
    if (day === this.day) return;
    this.day = day;
    this.grant = { ...ZERO };
    this.pool = null;
    this.busyUntil = 0;
    this.load = 0;
  }

  /** What's left of today's grant and its pool, to store with the box's counters. */
  held(): { g: Cost; p: Pool | null; l: number } {
    return { g: { ...this.grant }, p: this.pool, l: this.load };
  }

  /** The grant stored with the counters, after the box was unloaded: still good today. */
  restore(day: number, grant: Cost, pool: Pool | null, load = 0): void {
    this.day = day;
    this.grant = { ...grant };
    this.pool = pool;
    this.load = load;
  }

  spend(c: Cost): void {
    this.grant = sub(this.grant, c);
  }

  /**
   * Makes sure the grant covers `need`, drawing max(chunk, need) (at most `cap`, if given) when it
   * doesn't. `drew` says whether a draw happened, so the caller can count its cost.
   */
  async ensure(pool: Pool, need: Cost, cap?: Cost): Promise<{ ok: true; drew: boolean } | { ok: false; until: number }> {
    for (;;) {
      if (fits(need, this.grant)) return { ok: true, drew: false };
      if (Date.now() < this.busyUntil) return { ok: false, until: this.busyUntil };
      if (!this.lock) break;
      await this.lock;
    }
    let release = () => {};
    this.lock = new Promise<void>((r) => (release = r));
    try {
      let want = add(this.chunk, ZERO);
      want = { req: Math.max(want.req, need.req), rw: Math.max(want.rw, need.rw), rr: Math.max(want.rr, need.rr) };
      if (cap) want = { req: Math.max(need.req, Math.min(want.req, cap.req)), rw: Math.max(need.rw, Math.min(want.rw, cap.rw)), rr: Math.max(need.rr, Math.min(want.rr, cap.rr)) };
      const ret = this.grant;
      const budget = this.env.BUDGET.get(this.env.BUDGET.idFromName("all"));
      const r = await budget.draw(pool, this.day, this.pool, ret, want, need);
      if (!r.ok) {
        this.busyUntil = r.until;
        // what was left went back; spending meanwhile still counts against us
        this.grant = sub(this.grant, ret);
        this.pool = null;
        return { ok: false, until: r.until };
      }
      // calls that ran during the draw spent from the old grant: keep that
      this.grant = add(r.grant, sub(this.grant, ret));
      this.pool = pool;
      this.load = r.load;
      if (r.day !== this.day) this.day = r.day;
      return { ok: true, drew: true };
    } finally {
      this.lock = null;
      release();
    }
  }
}
