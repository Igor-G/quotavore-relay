import { DurableObject } from "cloudflare:workers";

/**
 * How many boxes are alive, so the relay as a whole can't be filled: each box is capped, and so
 * is the number of boxes. One object holds the count; it's called only when a box is created or
 * deleted. Boxes made before it existed aren't counted, so the count can only be low.
 */
export class Census extends DurableObject<Cloudflare.Env> {
  /** Takes a place for a new box. False if `max` boxes are alive. */
  async reserve(max: number): Promise<boolean> {
    const n = (await this.ctx.storage.get<number>("n")) ?? 0;
    if (n >= max) return false;
    await this.ctx.storage.put("n", n + 1);
    return true;
  }

  /** Gives a place back: a box was deleted, or never made. */
  async release(): Promise<void> {
    const n = (await this.ctx.storage.get<number>("n")) ?? 0;
    if (n > 0) await this.ctx.storage.put("n", n - 1);
  }

  async count(): Promise<number> {
    return (await this.ctx.storage.get<number>("n")) ?? 0;
  }
}
