import { DurableObject } from "cloudflare:workers";

/**
 * A fixed-window counter, one object per (purpose, hashed IP address). It keeps one stored key
 * (the window's start and count together) and forgets it when the window ends.
 */
export class Limiter extends DurableObject<Cloudflare.Env> {
  private w: [number, number] | null | undefined;

  /** Counts one use. 0 if allowed; once `limit` uses happened in the current window, when it ends. */
  async hit(limit: number, windowMs: number): Promise<number> {
    const s = this.ctx.storage;
    const now = Date.now();
    if (this.w === undefined) this.w = (await s.get<[number, number]>("w")) ?? null;
    let [start, used] = this.w ?? [0, 0];
    if (now - start >= windowMs) {
      start = now;
      used = 0;
      await s.setAlarm(now + windowMs);
    }
    if (used >= limit) return start + windowMs;
    this.w = [start, used + 1];
    await s.put("w", this.w);
    return 0;
  }

  async alarm(): Promise<void> {
    this.w = null;
    await this.ctx.storage.deleteAll();
  }
}
