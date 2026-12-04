import { DurableObject } from "cloudflare:workers";

/**
 * A fixed-window counter, one object per (purpose, hashed IP address). It forgets everything
 * when the window ends, so it stores nothing for long.
 */
export class Limiter extends DurableObject<Cloudflare.Env> {
  /** Counts one use. False once `limit` uses happened in the current window. */
  async hit(limit: number, windowMs: number): Promise<boolean> {
    const s = this.ctx.storage;
    const now = Date.now();
    let start = (await s.get<number>("start")) ?? 0;
    let used = (await s.get<number>("used")) ?? 0;
    if (now - start >= windowMs) {
      start = now;
      used = 0;
      await s.setAlarm(now + windowMs);
    }
    if (used >= limit) return false;
    await s.put({ start, used: used + 1 });
    return true;
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
