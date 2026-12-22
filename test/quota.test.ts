import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DAY, HOUR, LIMITS, ZERO, type Cost } from "../src/util";
import { load, newCap } from "../src/budget";
import { addMachine, age, blob, boxStub, call, code, hash, hex, inBox, newBox, ok, send, setMeta } from "./helpers";

type Items = { items: { seq: number; machine: string; data: string }[]; more: boolean };
const budget = () => env.BUDGET.get(env.BUDGET.idFromName("all"));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const inBudget = <R>(f: (b: any) => R | Promise<R>) => runInDurableObject(budget(), f);
const nextMidnight = () => (Math.floor(Date.now() / DAY) + 1) * DAY;

describe("per-box quota", () => {
  it("refuses a box over its daily quota with 429 quota until midnight, and the Worker repeats it itself", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    await ok(send(h, a, blob(1)), 201);
    await inBox(h.box, (b) => {
      b.used = { ...b.used, rw: LIMITS.quotaYoung.rw - 2 };
    });
    const res = await send(h, a, blob(1));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "quota", until: nextMidnight() });
    const ra = Number(res.headers.get("retry-after"));
    expect(ra).toBeGreaterThan(0);
    expect(ra).toBeLessThanOrEqual(86_400);
    // the hub too: the quota is the box's
    expect(await code(call("GET", `/v1/box/${h.box}/in`, { key: h.R }))).toEqual([429, "quota"]);
    // from now on the Worker answers without waking the box
    const req = await inBox(h.box, (b) => b.used.req);
    for (let i = 0; i < 5; i++) expect(await code(send(h, a, blob(1)))).toEqual([429, "quota"]);
    expect(await inBox(h.box, (b) => b.used.req)).toBe(req);
  });

  it("is stronger for a box older than a week", async () => {
    const h = await newBox();
    await addMachine(h);
    await age(h.box, 8 * DAY);
    await inBox(h.box, (b) => {
      b.used = { ...b.used, rw: LIMITS.quotaYoung.rw + 100 };
    });
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
  });

  it("keeps its exact counters, and its grant, across a restart", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    // no grant left: the next call draws
    await inBox(h.box, (b) => {
      b.used = { req: 100, rw: 10, rr: 100 };
      b.meter.grant = { ...ZERO };
    });
    await ok(send(h, a, blob(1)), 201);
    const before = await inBox(h.box, (b) => ({ used: b.used, grant: b.meter.grant }));
    expect(before.grant.req).toBeGreaterThan(0);
    const drawn = (await inBudget((b) => b.totals())).all.req;
    await evictDurableObject(boxStub(h.box));
    // a fresh instance: exactly what was used, plus this call; the rest of the grant still there
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    const after = await inBox(h.box, (b) => ({ used: b.used, grant: b.meter.grant }));
    expect(after.used.req).toBe(before.used.req + 1);
    expect(after.grant.req).toBe(before.grant.req - 1);
    // so it didn't draw again
    expect((await inBudget((b) => b.totals())).all.req).toBe(drawn);
  });

  it("gives a box unloaded before every call its whole quota, no less and no more", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const start = await inBox(h.box, (b) => b.used.req);
    let served = 0;
    for (;;) {
      // what Cloudflare does a few seconds after each call while the hub's WebSocket hibernates
      await evictDurableObject(boxStub(h.box));
      const [s] = await code(call("GET", `/v1/box/${h.box}/receipts`, { key: a.S, machine: a.mid }));
      if (s === 429) break;
      expect(s).toBe(200);
      served++;
      expect(served).toBeLessThanOrEqual(LIMITS.quotaYoung.req);
    }
    expect(served).toBeLessThanOrEqual(LIMITS.quotaYoung.req - start);
    // each call counts one request; the draws now and then a few more
    expect(served).toBeGreaterThan((LIMITS.quotaYoung.req - start) * 0.9);
    const stored = await inBox(h.box, (_, state) => JSON.parse(String(state.storage.sql.exec("SELECT v FROM meta WHERE k = 'q'").one().v)));
    // (a draw's own request isn't in the worst case a call is admitted for)
    expect(stored.req).toBeLessThanOrEqual(LIMITS.quotaYoung.req + LIMITS.drawCost.req);
    expect(stored.req).toBeGreaterThan(LIMITS.quotaYoung.req - 5);
  });

  it("lasts a new box's busiest ordinary day with room to spare, unloaded between every call", async () => {
    // a main machine on a flaky connection, two machines sending every half hour, and one machine
    // joining with the invite while the main machine is away
    const h = await newBox();
    const a = await addMachine(h);
    const b = await addMachine(h);
    const E = hex(32);
    const evict = () => evictDurableObject(boxStub(h.box));
    const must = async (r: Promise<Response>, ...want: number[]) => {
      await evict();
      const res = await r;
      expect(want, `${res.status}: ${res.webSocket ? "" : await res.clone().text()}`).toContain(res.status);
      if (res.webSocket) {
        res.webSocket.accept();
        res.webSocket.close(1000, "dropped");
      }
      return res;
    };
    await must(call("PUT", `/v1/box/${h.box}/enroll`, { key: h.R, body: { enroll_hash: await hash(E) } }), 204);
    // the WebSocket dropping and coming back 100 times
    for (let i = 0; i < 100; i++) await must(call("GET", `/v1/box/${h.box}/ws`, { key: h.R, headers: { upgrade: "websocket" } }), 101);
    // 48 batches from each machine, collected every half hour
    for (let i = 0; i < 48; i++) {
      await must(send(h, a, blob(2000)), 201);
      await must(send(h, b, blob(2000)), 201);
      const page = await (await must(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200)).json<Items>();
      const upto = page.items[page.items.length - 1].seq;
      await must(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto, receipts: { [a.mid]: "cmVjZWlwdA==" } } }), 204);
      await must(call("GET", `/v1/box/${h.box}/receipts`, { key: a.S, machine: a.mid }), 200);
      await must(call("GET", `/v1/box/${h.box}/receipts`, { key: b.S, machine: b.mid }), 200);
    }
    // the joining machine asks, then looks for the answer 30 times before the main machine answers
    const id = hex(16);
    await must(call("POST", `/v1/box/${h.box}/enroll`, { key: E, body: { id, data: blob(100) } }), 201);
    for (let i = 0; i < 30; i++) await must(call("GET", `/v1/box/${h.box}/enroll/${id}`, { key: E }), 200);
    await must(call("GET", `/v1/box/${h.box}/enrollments`, { key: h.R }), 200);
    await must(call("POST", `/v1/box/${h.box}/enroll/${id}/reply`, { key: h.R, body: { data: blob(32) } }), 204);
    await must(call("GET", `/v1/box/${h.box}/enroll/${id}`, { key: E }), 200);

    const used = await inBox(h.box, (x) => x.used as Cost);
    const q = LIMITS.quotaYoung;
    const share = Math.max(used.req / q.req, used.rw / q.rw, used.rr / q.rr);
    // about 450 calls: a busy day, and still under 80% of a new box's quota
    expect(share, JSON.stringify(used)).toBeLessThan(0.8);
  });

  it("lasts a new box's worst day at the client's pace: three machines busy around the clock", async () => {
    // Quotavore's own pacing (relay::pace in the client): after a session the main machine hasn't
    // seen, and after anything else, minutes since the last send, by the `u` the relay last said;
    // the main machine collects at most every first one
    const pace = (u: number | undefined): [number, number] =>
      u === undefined ? [2, 10] : u < 50 ? [1, 10] : u < 70 ? [5, 30] : u < 85 ? [30, 60] : [240, 240];
    const h = await newBox();
    const ms = [await addMachine(h), await addMachine(h), await addMachine(h)];
    let u: number | undefined;
    const read = async (r: Promise<Response>, want: number) => {
      const res = await r;
      expect(res.status, res.webSocket ? "" : await res.clone().text()).toBe(want);
      if (res.webSocket) {
        res.webSocket.accept();
        res.webSocket.close(1000, "dropped");
        return {};
      }
      const b = want === 204 ? {} : await res.json<{ u?: number }>();
      if (typeof b.u === "number") u = b.u;
      return b;
    };
    const last = ms.map(() => -Infinity);
    const sent = ms.map(() => 0);
    let lastCollect = -Infinity;
    let waiting = 0;
    for (let t = 0; t < 24 * 60; t++) {
      // the WebSocket drops and comes back every quarter of an hour
      if (t % 15 === 0) await read(call("GET", `/v1/box/${h.box}/ws`, { key: h.R, headers: { upgrade: "websocket" } }), 101);
      for (const [i, m] of ms.entries()) {
        // always something new; a new session on each machine every half hour, at different times
        const fresh = (t + i * 10) % 30 === 0;
        const [quick, steady] = pace(u);
        if (t - last[i] >= steady || (fresh && t - last[i] >= quick)) {
          await read(send(h, m, blob(2000)), 201);
          last[i] = t;
          sent[i]++;
          waiting++;
        }
      }
      if (waiting > 0 && t - lastCollect >= pace(u)[0]) {
        const page = await read(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200) as Items;
        const upto = page.items[page.items.length - 1].seq;
        const receipts = Object.fromEntries(page.items.map((i) => [i.machine, "cmVjZWlwdA=="]));
        await read(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto, receipts } }), 204);
        lastCollect = t;
        waiting = 0;
      }
    }
    const used = await inBox(h.box, (x) => x.used as Cost);
    const q = LIMITS.quotaYoung;
    const share = Math.max(used.req / q.req, used.rw / q.rw, used.rr / q.rr);
    // never refused, with room left at the end of the day (about 88%), each machine sending about 60 times
    expect(share, JSON.stringify({ used, sent })).toBeLessThan(0.9);
    for (const n of sent) expect(n, JSON.stringify(sent)).toBeGreaterThan(30);
  });

  it("costs a round one call and a row less when the hub confirms with its next collection", async () => {
    const round = async (combined: boolean) => {
      const h = await newBox();
      const m = await addMachine(h);
      const before = await inBox(h.box, (x) => ({ ...(x.used as Cost) }));
      let pending: { upto: number; receipts: Record<string, string> } | null = null;
      for (let i = 0; i < 20; i++) {
        await ok(send(h, m, blob(2000)), 201);
        if (combined) {
          const page: Items = await ok<Items>(call("POST", `/v1/box/${h.box}/collect`, { key: h.R, body: pending ?? {} }), 200);
          pending = { upto: page.items[page.items.length - 1].seq, receipts: { [m.mid]: "cmVjZWlwdA==" } };
        } else {
          const page = await ok<Items>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
          await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: page.items[page.items.length - 1].seq, receipts: { [m.mid]: "cmVjZWlwdA==" } } }), 204);
        }
      }
      const after = await inBox(h.box, (x) => ({ ...(x.used as Cost) }));
      return { req: after.req - before.req, rw: after.rw - before.rw };
    };
    const two = await round(false);
    const one = await round(true);
    expect(one.req, JSON.stringify({ one, two })).toBeLessThanOrEqual(two.req - 20);
    expect(one.rw, JSON.stringify({ one, two })).toBeLessThanOrEqual(two.rw - 20);
  });

  it("gives strangers (wrong keys) their own small allowance, stored, without touching the owner's", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const owner = await inBox(h.box, (b) => b.used.req);
    for (let i = 0; i < LIMITS.strangersPerDay; i++) {
      const [s] = await code(i % 2 ? call("GET", `/v1/box/${h.box}/in`, { key: hex(32) }) : send(h, { mid: a.mid, S: hex(32) }, blob(1)));
      expect(s).toBe(401);
    }
    const res = await call("GET", `/v1/box/${h.box}/in`, { key: hex(32) });
    expect(res.status).toBe(429);
    expect((await res.json<{ until: number }>()).until).toBe(nextMidnight());
    expect(await inBox(h.box, (b) => b.used.req)).toBe(owner);
    // the owner still gets in
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    await ok(send(h, a, blob(1)), 201);
    // after a restart, still used up
    await evictDurableObject(boxStub(h.box));
    expect((await code(call("GET", `/v1/box/${h.box}/in`, { key: hex(32) })))[0]).toBe(429);
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
  });

  it("once strangers are spent, made-up keys stop waking the box, and the owner still gets in", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    await ok(send(h, a, blob(1)), 201);
    for (let i = 0; i < LIMITS.strangersPerDay; i++) expect((await code(call("GET", `/v1/box/${h.box}/in`, { key: hex(32) })))[0]).toBe(401);
    // the box says the allowance is spent once; then one new key gets through each 10 s, the
    // rest wait without waking it
    expect((await code(call("GET", `/v1/box/${h.box}/in`, { key: hex(32) })))[0]).toBe(429);
    expect((await code(call("GET", `/v1/box/${h.box}/in`, { key: hex(32) })))[0]).toBe(429);
    const before = await inBox(h.box, (b) => b.bad);
    const woke = async () => (await inBox(h.box, (b) => b.meter.grant.req));
    const g = await woke();
    for (let i = 0; i < 20; i++) {
      const res = await call(i % 2 ? "GET" : "POST", i % 2 ? `/v1/box/${h.box}/in` : `/v1/box/${h.box}/enroll`, { key: hex(32), body: i % 2 ? undefined : { id: hex(16), data: "AAAA" } });
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(10);
    }
    expect(await woke()).toBe(g);
    expect(await inBox(h.box, (b) => b.bad)).toBe(before);
    // keys that worked here pass at once
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    await ok(send(h, a, blob(1)), 201);
  });

  it("an owner's key this isolate hasn't seen yet waits seconds, not a day", async () => {
    const h = await newBox();
    for (let i = 0; i <= LIMITS.strangersPerDay; i++) await call("GET", `/v1/box/${h.box}/in`, { key: hex(32) });
    (await import("../src/index")).forgetRefusals();
    // a fresh isolate learns the allowance is spent from one more stranger; the next one uses
    // the 10-second slot
    expect((await code(call("GET", `/v1/box/${h.box}/in`, { key: hex(32) })))[0]).toBe(429);
    expect((await code(call("GET", `/v1/box/${h.box}/in`, { key: hex(32) })))[0]).toBe(429);
    const res = await call("GET", `/v1/box/${h.box}/in`, { key: h.R });
    expect(res.status).toBe(429);
    const wait = Number(res.headers.get("retry-after"));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(10);
  });

  it("covers what every call really costs, even in a full box", async () => {
    const h = await newBox();
    await age(h.box, 8 * DAY);
    const ms = [];
    for (let i = 0; i < 32; i++) ms.push(await addMachine(h));
    for (let i = 0; i < 200; i++) await ok(send(h, ms[i % 3], blob(10)), 201);
    const E = hex(32);
    await ok(call("PUT", `/v1/box/${h.box}/enroll`, { key: h.R, body: { enroll_hash: await hash(E) } }), 204);
    for (let i = 0; i < 8; i++) await ok(call("POST", `/v1/box/${h.box}/enroll`, { key: E, body: { id: hex(16), data: blob(8) } }), 201);
    const all = Object.fromEntries(ms.map((m) => [m.mid, "AAAA"]));
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 0, receipts: all } }), 204);
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 0, receipts: all } }), 204);
    // every kind of call, on a full box
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(await code(send(h, ms[5], blob(1)))).toEqual([507, "full"]);
    await ok(call("GET", `/v1/box/${h.box}/receipts`, { key: ms[0].S, machine: ms[0].mid }), 200);
    await ok(call("POST", `/v1/box/${h.box}/receipts/ack`, { key: ms[0].S, machine: ms[0].mid, body: { upto: 0 } }), 204);
    await ok(call("GET", `/v1/box/${h.box}/enrollments`, { key: h.R }), 200);
    await ok(call("PUT", `/v1/box/${h.box}/machines/${ms[3].mid}`, { key: h.R, body: { send_hash: await hash(hex(32)) } }), 204);
    await ok(call("DELETE", `/v1/box/${h.box}/machines/${ms[1].mid}`, { key: h.R }), 204);
    const p = await ok<Items>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: p.items.at(-1)!.seq, receipts: all } }), 204);
    await ok(call("PUT", `/v1/box/${h.box}/enroll`, { key: h.R, body: { enroll_hash: await hash(hex(32)) } }), 204);
    const over = await inBox(h.box, (b) => b.over as Cost);
    expect(over.req).toBeLessThanOrEqual(0);
    expect(over.rw).toBeLessThanOrEqual(0);
    expect(over.rr).toBeLessThanOrEqual(0);
    await ok(call("DELETE", `/v1/box/${h.box}`, { key: h.R }), 204);
  });
});

describe("items", () => {
  it("holds 200 items per box, and pages 100 at a time", async () => {
    const h = await newBox();
    await age(h.box, 8 * DAY);
    const ms = [await addMachine(h), await addMachine(h), await addMachine(h)];
    for (let i = 0; i < 200; i++) await ok(send(h, ms[i % 3], blob(1)), 201);
    // each machine has room (67 of 100), the box doesn't
    for (const m of ms) expect(await code(send(h, m, blob(1)))).toEqual([507, "full"]);
    const p1 = await ok<Items>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect([p1.items.length, p1.more]).toEqual([100, true]);
    const p2 = await ok<Items>(call("GET", `/v1/box/${h.box}/in?after=${p1.items[99].seq}`, { key: h.R }), 200);
    expect([p2.items.length, p2.more]).toEqual([100, false]);
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: p1.items[99].seq } }), 204);
    await ok(send(h, ms[0], blob(1)), 201);
  });
});

describe("budget", () => {
  it("says how hard the day is being spent: 50 at 80% of the pace that uses exactly the ceiling by midnight", () => {
    const ceil = { req: 1000, rw: 1000, rr: 1000 };
    const noon = 10 * DAY + DAY / 2;
    expect(load({ req: 400, rw: 0, rr: 0 }, ceil, noon)).toBe(50);
    expect(load({ req: 0, rw: 500, rr: 0 }, ceil, noon)).toBe(70);
    expect(load({ req: 0, rw: 0, rr: 575 }, ceil, noon)).toBe(85);
    expect(load({ req: 0, rw: 200, rr: 0 }, ceil, noon)).toBe(25);
    expect(load({ req: 1000, rw: 0, rr: 0 }, ceil, noon)).toBe(100);
    // the first three hours count as three: grants drawn at midnight aren't a rush
    expect(load({ req: 50, rw: 0, rr: 0 }, ceil, 10 * DAY + HOUR)).toBe(25);
  });

  it("lets new boxes have what older ones won't need, and never less than their share", () => {
    const ceil = { req: 1000, rw: 1000, rr: 1000 };
    const share = { req: 1000 * LIMITS.poolNew.req, rw: 1000 * LIMITS.poolNew.rw, rr: 1000 * LIMITS.poolNew.rr };
    // not known (no day before): the share
    expect(newCap(ceil, undefined)).toEqual(share);
    // older boxes had little yesterday: all but a quarter more than that
    expect(newCap(ceil, { req: 100, rw: 200, rr: 0 })).toEqual({ req: 875, rw: 750, rr: 1000 });
    // they had most of it: the share
    expect(newCap(ceil, { req: 900, rw: 900, rr: 900 })).toEqual(share);
  });

  it("carries what older boxes had into the next day", async () => {
    const b = env.BUDGET.get(env.BUDGET.idFromName("carry-test"));
    const day = Math.floor(Date.now() / DAY);
    const one = { req: 1, rw: 1, rr: 1 };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inIt = <R>(f: (o: any) => R | Promise<R>) => runInDurableObject(b, f);
    await inIt(async (o) => {
      await o.totals();
      o.t.day = day - 1;
      o.t.pools.old = { req: 10_000, rw: 20_000, rr: 0 };
    });
    // a new box's draw on the new day may take more than the share: older boxes needed 20,000 rows
    const want = { req: 70_000, rw: 70_000, rr: 70_000 };
    const r = await b.draw("new", day, null, null, want, one);
    expect(r.ok && r.grant.rw).toBe(LIMITS.budget.rw - 25_000 - LIMITS.drawCost.rw);
    expect((await b.totals()).old).toEqual({ req: 10_000, rw: 20_000, rr: 0 });
  });

  it("slows a box's machines when the relay as a whole is being spent fast, though the box has used little", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    // everyone else has spent the new boxes' share faster than it would last the day (at 85% of the
    // pace that uses it all by midnight, so there's some left to draw however late it is)
    const f = Math.max((Date.now() % DAY) / DAY, 0.125);
    const pace = Math.floor(LIMITS.budget.rw * LIMITS.poolNew.rw * f * 0.85);
    let rw = 0;
    await inBudget(async (b) => {
      await b.totals();
      rw = Math.max(0, pace - b.t.pools.new.rw);
      b.t.pools.new = { ...b.t.pools.new, rw: b.t.pools.new.rw + rw };
      b.t.all = { ...b.t.all, rw: b.t.all.rw + rw };
    });
    // the box draws again when its grant runs out, and hears how things are
    await inBox(h.box, (b) => {
      b.meter.grant = { ...ZERO };
    });
    const r = (await ok(send(h, a, blob(1)), 201)) as { u: number; o: number };
    expect(r.o).toBeLessThan(10);
    expect(r.u).toBeGreaterThanOrEqual(50);
    // a new day starts calm
    await inBox(h.box, (b) => {
      b.meter.roll(b.meter.day + 1);
      expect(b.meter.load).toBe(0);
    });
    // give it back: the tests after this need some
    await inBudget((b) => {
      b.t.pools.new = { ...b.t.pools.new, rw: b.t.pools.new.rw - rw };
      b.t.all = { ...b.t.all, rw: b.t.all.rw - rw };
    });
  });

  it("never grants more than its ceilings, keeps new boxes to their share, and takes back what isn't used", async () => {
    const b = env.BUDGET.get(env.BUDGET.idFromName("pools-test"));
    const day = Math.floor(Date.now() / DAY);
    const want = { req: 1000, rw: 1000, rr: 50_000 };
    const one = { req: 1, rw: 1, rr: 1 };
    let fromNew = { ...ZERO };
    for (;;) {
      const r = await b.draw("new", day, null, null, want, one);
      if (!r.ok) {
        expect(r.until).toBe(nextMidnight());
        break;
      }
      fromNew = { req: fromNew.req + r.grant.req, rw: fromNew.rw + r.grant.rw, rr: fromNew.rr + r.grant.rr };
    }
    let t = await b.totals();
    // their share of the default ceilings (here requests run out first), draws' own costs included
    expect(t.pools.new.req).toBeLessThanOrEqual(LIMITS.budget.req * LIMITS.poolNew.req);
    expect(t.pools.new.rw).toBeLessThanOrEqual(LIMITS.budget.rw * LIMITS.poolNew.rw);
    expect(t.pools.new.req).toBeGreaterThan(LIMITS.budget.req * LIMITS.poolNew.req - 1000);
    // older boxes still get theirs
    const old = await b.draw("old", day, null, null, want, one);
    expect(old.ok).toBe(true);
    // give back unused grant: there's room again for a new box
    const back = await b.draw("new", day, "new", { req: 500, rw: 500, rr: 50_000 }, { req: 10, rw: 10, rr: 10 }, { req: 10, rw: 10, rr: 10 });
    expect(back.ok).toBe(true);
    // and the whole relay stops at the ceiling
    for (;;) {
      const r = await b.draw("old", day, null, null, want, one);
      if (!r.ok) break;
    }
    t = await b.totals();
    // grants stop at the ceiling; each refusal is a request too (two so far), counted on top
    expect(t.all.req).toBeLessThanOrEqual(LIMITS.budget.req + 2);
    expect(t.all.rw).toBeLessThanOrEqual(LIMITS.budget.rw);
    expect(t.all.rr).toBeLessThanOrEqual(LIMITS.budget.rr);
    // a box that spent more than it was granted reports it: that counts too
    const over = await b.draw("old", day, "old", { req: -5, rw: -5, rr: 0 }, one, one);
    expect(over.ok).toBe(false);
    // it's stored with every grant: a fresh instance knows
    await evictDurableObject(b);
    expect((await b.draw("old", day, null, null, one, one)).ok).toBe(false);
  });

  it("answers 429 busy to a new box when new boxes' share is spent, while older boxes go on", async () => {
    const young = await newBox();
    const older = await newBox();
    await addMachine(young);
    await addMachine(older);
    await age(older.box, 8 * DAY);
    const saved = await inBudget((b) => structuredClone(b.t));
    try {
      await inBudget((b) => {
        b.t.pools.new = { ...LIMITS.budget };
      });
      for (const h of [young, older]) {
        await inBox(h.box, (b) => {
          b.meter.grant = { ...ZERO };
        });
      }
      const res = await call("GET", `/v1/box/${young.box}/in`, { key: young.R });
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ error: "busy", until: nextMidnight() });
      expect(res.headers.get("retry-after")).toBeTruthy();
      await ok(call("GET", `/v1/box/${older.box}/in`, { key: older.R }), 200);
      // no new boxes either, and nothing is made
      const R = hex(32);
      const { proof } = await import("./helpers");
      expect(await code(call("POST", "/v1/box", { body: await proof(await hash(R)), ip: "192.0.2.230" }))).toEqual([429, "busy"]);
    } finally {
      await inBudget((b) => {
        const now = b.t;
        b.t = { ...now, pools: { ...now.pools, new: saved.pools.new } };
      });
    }
  });
});

describe("empty boxes", () => {
  const census = () => env.CENSUS.get(env.CENSUS.idFromName("all"));

  it("sets an alarm for 48 hours after it's made, and deletes a box with no machine then", async () => {
    const h = await newBox();
    const at = await inBox(h.box, (_, state) => state.storage.getAlarm());
    expect(Math.abs(at! - (Date.now() + LIMITS.emptyMs))).toBeLessThan(60_000);
    const n = await census().count();
    await age(h.box, LIMITS.emptyMs + HOUR);
    await runDurableObjectAlarm(boxStub(h.box));
    expect(await code(call("GET", `/v1/box/${h.box}/in`, { key: h.R }))).toEqual([404, "not_found"]);
    expect(await census().count()).toBe(n - 1);
  });

  it("keeps a box with a machine past 48 hours, and deletes it if it never gets a batch in 14 days", async () => {
    const h = await newBox();
    await addMachine(h);
    await age(h.box, LIMITS.emptyMs + HOUR);
    await runDurableObjectAlarm(boxStub(h.box));
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    // the next look is at 14 days
    const at = await inBox(h.box, (_, state) => state.storage.getAlarm());
    expect(Math.abs(at! - (Date.now() - LIMITS.emptyMs - HOUR + LIMITS.unfedMs))).toBeLessThan(60_000);
    await age(h.box, LIMITS.unfedMs + HOUR);
    await runDurableObjectAlarm(boxStub(h.box));
    expect(await code(call("GET", `/v1/box/${h.box}/in`, { key: h.R }))).toEqual([404, "not_found"]);
  });

  it("keeps a box that has received a batch, and wakes when its oldest item expires", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    await ok(send(h, a, blob(1)), 201);
    await age(h.box, LIMITS.unfedMs + HOUR);
    await setMeta(h.box, "seen", Date.now());
    await runDurableObjectAlarm(boxStub(h.box));
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    const { ts, at } = await inBox(h.box, async (_, state) => ({
      ts: state.storage.sql.exec<{ ts: number }>("SELECT MIN(ts) AS ts FROM items").one().ts,
      at: await state.storage.getAlarm(),
    }));
    expect(Math.abs(at! - (ts + LIMITS.expiryMs))).toBeLessThan(60_000);
  });

  it("deletes a box made before IDs were signed at its next alarm", async () => {
    const h = await newBox();
    await addMachine(h);
    await inBox(h.box, (b, state) => {
      state.storage.sql.exec("DELETE FROM meta WHERE k = 'created'");
      b.meta.delete("created");
    });
    await runDurableObjectAlarm(boxStub(h.box));
    expect(await code(call("GET", `/v1/box/${h.box}/in`, { key: h.R }))).toEqual([404, "not_found"]);
  });
});
