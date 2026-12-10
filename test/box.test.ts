import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DAY, KiB, LIMITS, MiB } from "../src/util";
import { addMachine, age, blob, boxIdOf, boxStub, call, code, hash, hex, inBox, newBox, ok, send, setMeta } from "./helpers";

type Items = { items: { seq: number; machine: string; data: string }[]; more: boolean };
type Receipts = { receipts: { seq: number; data: string }[] };

describe("mailbox", () => {
  it("carries batches from machines to the hub and receipts back", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const b = await addMachine(h);

    const s1 = await ok<{ seq: number; receipts: unknown[]; u: number }>(send(h, a, blob(10)), 201);
    const s2 = await ok<{ seq: number }>(send(h, b, blob(20)), 201);
    expect(s1.receipts).toEqual([]);
    // how much of the box's day is used, for the machine to pace itself by
    expect(s1.u).toEqual(expect.any(Number));
    expect(s2.seq).toBeGreaterThan(s1.seq);

    const page = await ok<Items>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(page.more).toBe(false);
    expect(page.items.map((i) => [i.seq, i.machine, i.data])).toEqual([
      [s1.seq, a.mid, blob(10)],
      [s2.seq, b.mid, blob(20)],
    ]);
    const after = await ok<Items>(call("GET", `/v1/box/${h.box}/in?after=${s1.seq}`, { key: h.R }), 200);
    expect(after.items.map((i) => i.seq)).toEqual([s2.seq]);

    // the hub imported the first one: delete it and leave a's receipt, together
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: s1.seq, receipts: { [a.mid]: "cmVjZWlwdA==" } } }), 204);
    const left = await ok<Items>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(left.items.map((i) => i.seq)).toEqual([s2.seq]);

    // a sees its receipt with its next send, or by asking; b sees nothing
    const s3 = await ok<{ seq: number; receipts: { seq: number; data: string }[] }>(send(h, a, blob(5)), 201);
    expect(s3.receipts.map((r) => r.data)).toEqual(["cmVjZWlwdA=="]);
    const ra = await ok<Receipts & { u: number }>(call("GET", `/v1/box/${h.box}/receipts`, { key: a.S, machine: a.mid }), 200);
    expect(ra.receipts).toEqual(s3.receipts);
    expect(ra.u).toEqual(expect.any(Number));
    const rb = await ok<Receipts>(call("GET", `/v1/box/${h.box}/receipts`, { key: b.S, machine: b.mid }), 200);
    expect(rb.receipts).toEqual([]);

    await ok(call("POST", `/v1/box/${h.box}/receipts/ack`, { key: a.S, machine: a.mid, body: { upto: ra.receipts[0].seq } }), 204);
    const gone = await ok<Receipts>(call("GET", `/v1/box/${h.box}/receipts`, { key: a.S, machine: a.mid }), 200);
    expect(gone.receipts).toEqual([]);
  });

  it("confirms the last collection and collects the next in one call", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const b = await addMachine(h);
    const s1 = await ok<{ seq: number }>(send(h, a, blob(10)), 201);
    // a page says the relay takes POST /collect
    const first = await ok<Items & { c?: number }>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(first.c).toBe(1);
    expect(first.items.map((i) => i.seq)).toEqual([s1.seq]);
    // nothing to confirm yet: it's a plain collection
    const same = await ok<Items & { c: number }>(call("POST", `/v1/box/${h.box}/collect`, { key: h.R, body: {} }), 200);
    expect(same.items.map((i) => i.seq)).toEqual([s1.seq]);
    expect(same.c).toBe(1);

    const s2 = await ok<{ seq: number }>(send(h, b, blob(20)), 201);
    // confirm s1 with a's receipt, and get what came after it
    const next = await ok<Items>(call("POST", `/v1/box/${h.box}/collect`, { key: h.R, body: { upto: s1.seq, receipts: { [a.mid]: "cmVjZWlwdA==" } } }), 200);
    expect(next.items.map((i) => [i.seq, i.machine, i.data])).toEqual([[s2.seq, b.mid, blob(20)]]);
    expect(next.more).toBe(false);
    const ra = await ok<Receipts>(call("GET", `/v1/box/${h.box}/receipts`, { key: a.S, machine: a.mid }), 200);
    expect(ra.receipts.map((r) => r.data)).toEqual(["cmVjZWlwdA=="]);
    const left = await ok<Items>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(left.items.map((i) => i.seq)).toEqual([s2.seq]);
    // `after` past what's confirmed still pages from there
    const past = await ok<Items>(call("POST", `/v1/box/${h.box}/collect`, { key: h.R, body: { after: s2.seq } }), 200);
    expect(past.items).toEqual([]);

    // the hub's key only, and the same checks as /done
    expect(await code(call("POST", `/v1/box/${h.box}/collect`, { key: a.S, body: {} }))).toEqual([401, "unauthorized"]);
    expect((await call("POST", `/v1/box/${h.box}/collect`, { key: h.R, body: { upto: -1 } })).status).toBe(400);
    expect((await call("POST", `/v1/box/${h.box}/collect`, { key: h.R, body: { after: "x" } })).status).toBe(400);
    expect((await call("POST", `/v1/box/${h.box}/collect`, { key: h.R, body: { receipts: { nope: "eA==" } } })).status).toBe(400);
  });

  it("checks keys: read key for the hub, send key and machine for a machine", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const b = await addMachine(h);
    const wrong = hex(32);

    expect(await code(call("GET", `/v1/box/${h.box}/in`))).toEqual([401, "unauthorized"]);
    expect(await code(call("GET", `/v1/box/${h.box}/in`, { key: wrong }))).toEqual([401, "unauthorized"]);
    expect(await code(call("GET", `/v1/box/${h.box}/in`, { key: a.S }))).toEqual([401, "unauthorized"]);
    expect(await code(call("GET", `/v1/box/${h.box}/in`, { key: h.R.toUpperCase() }))).toEqual([401, "unauthorized"]);

    expect(await code(send(h, { mid: a.mid, S: wrong }, blob(1)))).toEqual([401, "unauthorized"]);
    expect(await code(send(h, { mid: b.mid, S: a.S }, blob(1)))).toEqual([401, "unauthorized"]);
    expect(await code(send(h, { mid: hex(8), S: a.S }, blob(1)))).toEqual([401, "unauthorized"]);
    expect(await code(send(h, { mid: a.mid, S: h.R }, blob(1)))).toEqual([401, "unauthorized"]);
    expect(await code(call("POST", `/v1/box/${h.box}/in`, { key: a.S, body: { data: blob(1) } }))).toEqual([401, "unauthorized"]);
    expect(await code(call("POST", `/v1/box/${h.box}/in`, { key: a.S, machine: "XYZ", body: { data: blob(1) } }))).toEqual([
      400,
      "bad_request",
    ]);
    // a machine can't act as the hub
    expect(await code(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: a.S, body: { send_hash: await hash(a.S) } }))).toEqual([
      401,
      "unauthorized",
    ]);
    expect(await code(call("POST", `/v1/box/${h.box}/done`, { key: a.S, body: { upto: 99 } }))).toEqual([401, "unauthorized"]);

    // a box that doesn't exist
    expect(await code(call("GET", `/v1/box/${hex(16)}/in`, { key: h.R }))).toEqual([404, "not_found"]);
    expect(await code(send({ box: hex(16), R: h.R }, a, blob(1)))).toEqual([404, "not_found"]);
  });

  it("changes a machine's key and revokes a machine with everything it left", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const b = await addMachine(h);
    const s = await ok<{ seq: number }>(send(h, a, blob(10)), 201);
    await ok(send(h, b, blob(10)), 201);
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 0, receipts: { [a.mid]: "AAAA" } } }), 204);

    // new key: the old one stops working
    const S2 = hex(32);
    await ok(call("PUT", `/v1/box/${h.box}/machines/${a.mid}`, { key: h.R, body: { send_hash: await hash(S2) } }), 204);
    expect((await code(send(h, a, blob(1))))[0]).toBe(401);
    const a2 = { mid: a.mid, S: S2 };
    const r = await ok<Receipts>(call("GET", `/v1/box/${h.box}/receipts`, { key: S2, machine: a.mid }), 200);
    expect(r.receipts).toHaveLength(1);

    await ok(call("DELETE", `/v1/box/${h.box}/machines/${a.mid}`, { key: h.R }), 204);
    expect((await code(send(h, a2, blob(1))))[0]).toBe(401);
    const page = await ok<Items>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(page.items.map((i) => i.machine)).toEqual([b.mid]);
    expect(page.items.some((i) => i.seq === s.seq)).toBe(false);
    await runInDurableObject(boxStub(h.box), (_, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM receipts").one().n).toBe(0);
    });

    // receipts for a machine that isn't registered are dropped
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 0, receipts: { [a.mid]: "AAAA" } } }), 204);
    await runInDurableObject(boxStub(h.box), (_, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM receipts").one().n).toBe(0);
    });
  });

  it("deletes a box and everything in it", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    await ok(send(h, a, blob(10)), 201);
    expect(await code(call("DELETE", `/v1/box/${h.box}`, { key: hex(32) }))).toEqual([401, "unauthorized"]);
    await ok(call("DELETE", `/v1/box/${h.box}`, { key: h.R }), 204);
    expect(await code(call("GET", `/v1/box/${h.box}/in`, { key: h.R }))).toEqual([404, "not_found"]);
    expect(await code(send(h, a, blob(1)))).toEqual([404, "not_found"]);
    await runInDurableObject(boxStub(h.box), (_, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").one().n).toBe(0);
    });
  });

  it("doesn't store anything for a box ID nobody created", async () => {
    // signed, so it gets past the Worker, but never made
    const box = await boxIdOf(await hash(hex(32)));
    expect(await code(call("GET", `/v1/box/${box}/in`, { key: hex(32) }))).toEqual([404, "not_found"]);
    await runInDurableObject(boxStub(box), (_, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master").one().n).toBe(0);
    });
  });
});

describe("limits", () => {
  it("refuses a batch over 1 MiB before it reaches the mailbox", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    await ok(send(h, a, blob(MiB)), 201);
    expect(await code(send(h, a, blob(MiB + 1)))).toEqual([413, "too_large"]);
  });

  it("holds 1 MiB or 100 items per machine, then says full until the hub collects", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const b = await addMachine(h);
    await ok(send(h, a, blob(MiB - 10)), 201);
    expect(await code(send(h, a, blob(11)))).toEqual([507, "full"]);
    await ok(send(h, a, blob(10)), 201);
    expect(await code(send(h, a, blob(1)))).toEqual([507, "full"]);
    // other machines are unaffected
    await ok(send(h, b, blob(1)), 201);

    for (let i = 0; i < 99; i++) await ok(send(h, b, blob(1)), 201);
    expect(await code(send(h, b, blob(1)))).toEqual([507, "full"]);

    // the hub collects everything (two pages): room again
    const p1 = await ok<Items>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(p1.more).toBe(true);
    const p2 = await ok<Items>(call("GET", `/v1/box/${h.box}/in?after=${p1.items.at(-1)!.seq}`, { key: h.R }), 200);
    expect(p2.more).toBe(false);
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: p2.items.at(-1)!.seq } }), 204);
    await ok(send(h, a, blob(MiB)), 201);
    await ok(send(h, b, blob(1)), 201);
  });

  it("holds 2 MiB per box, receipts included", async () => {
    const h = await newBox();
    const ms = [];
    for (let i = 0; i < 3; i++) ms.push(await addMachine(h));
    const t = await ok<{ seq: number }>(send(h, ms[2], blob(100)), 201);
    // 1 MiB per machine: fill the box to exactly 2 MiB
    const big = await ok<{ seq: number }>(send(h, ms[0], blob(MiB)), 201);
    await ok(send(h, ms[1], blob(MiB - 100)), 201);
    expect(await code(send(h, ms[2], blob(1)))).toEqual([507, "full"]);
    // a receipt takes room too: deleting the 100-byte batch doesn't make room for 16 KiB, so the
    // whole call is refused and nothing is deleted
    const r = { [ms[2].mid]: blob(16 * KiB) };
    expect(await code(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: t.seq, receipts: r } }))).toEqual([507, "full"]);
    expect((await ok<Items>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200)).items[0].seq).toBe(t.seq);
    // once the hub collects more, there's room for both
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: big.seq, receipts: r } }), 204);
    await ok(send(h, ms[2], blob(1)), 201);
  });

  it("keeps one receipt per machine: a new one replaces it, in place", async () => {
    const h = await newBox();
    // an older box's quota, for this many rows
    await age(h.box, 8 * DAY);
    const ms = [];
    for (let i = 0; i < 32; i++) ms.push(await addMachine(h));
    const all = Object.fromEntries(ms.map((m) => [m.mid, "AAAA"]));
    for (let i = 0; i < 5; i++) await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 0, receipts: all } }), 204);
    const rows = () => runInDurableObject(boxStub(h.box), (_, state) => state.storage.sql.exec("SELECT 1 FROM receipts").toArray().length);
    expect(await rows()).toBe(32);
    const before = await ok<Receipts>(call("GET", `/v1/box/${h.box}/receipts`, { key: ms[0].S, machine: ms[0].mid }), 200);
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 0, receipts: { [ms[0].mid]: "QkJCQg==" } } }), 204);
    const after = await ok<Receipts>(call("GET", `/v1/box/${h.box}/receipts`, { key: ms[0].S, machine: ms[0].mid }), 200);
    expect(after.receipts).toHaveLength(1);
    expect(after.receipts[0].data).toBe("QkJCQg==");
    // its number grows, so an old machine's ack of the one before doesn't delete it
    expect(after.receipts[0].seq).toBeGreaterThan(before.receipts[0].seq);
    await ok(call("POST", `/v1/box/${h.box}/receipts/ack`, { key: ms[0].S, machine: ms[0].mid, body: { upto: before.receipts[0].seq } }), 204);
    expect(await rows()).toBe(32);
  });

  it("writes nothing new once the database reaches its ceiling", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    await runInDurableObject(boxStub(h.box), (box) => {
      Object.assign(box, { maxDb: 1 });
    });
    expect(await code(send(h, a, blob(1)))).toEqual([507, "full"]);
    expect(await code(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, body: { send_hash: await hash(hex(32)) } }))).toEqual([
      507,
      "full",
    ]);
    expect(await code(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 0, receipts: { [a.mid]: "AAAA" } } }))).toEqual([
      507,
      "full",
    ]);
    // what's there can still be collected and deleted
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    await ok(call("DELETE", `/v1/box/${h.box}/machines/${a.mid}`, { key: h.R }), 204);
  });

  it("registers at most 32 machines, but still lets one change its key", async () => {
    const h = await newBox();
    const ms = [];
    for (let i = 0; i < 32; i++) ms.push(await addMachine(h));
    expect(await code(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, body: { send_hash: await hash(hex(32)) } }))).toEqual([
      507,
      "full",
    ]);
    await ok(call("PUT", `/v1/box/${h.box}/machines/${ms[0].mid}`, { key: h.R, body: { send_hash: await hash(hex(32)) } }), 204);
    await ok(call("DELETE", `/v1/box/${h.box}/machines/${ms[1].mid}`, { key: h.R }), 204);
    await addMachine(h);
  });

  it("pages at 1 MiB, always at least one item", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const b = await addMachine(h);
    await ok(send(h, a, blob(MiB / 2)), 201);
    await ok(send(h, a, blob(MiB / 2)), 201);
    await ok(send(h, b, blob(MiB)), 201);
    const p1 = await ok<Items>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(p1.items).toHaveLength(2);
    expect(p1.more).toBe(true);
    const p2 = await ok<Items>(call("GET", `/v1/box/${h.box}/in?after=${p1.items[1].seq}`, { key: h.R }), 200);
    expect(p2.items).toHaveLength(1);
    expect(p2.more).toBe(false);
  });

  it("keeps receipts to 16 KiB each, and only a machine's newest", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    expect(await code(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 0, receipts: { [a.mid]: blob(16 * KiB + 1) } } }))).toEqual([
      413,
      "too_large",
    ]);
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 0, receipts: { [a.mid]: blob(16 * KiB) } } }), 204);
    for (let i = 0; i < 5; i++) {
      const data = btoa(`r${String(i).padStart(2, "0")}`);
      await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 0, receipts: { [a.mid]: data } } }), 204);
    }
    const r = await ok<Receipts>(call("GET", `/v1/box/${h.box}/receipts`, { key: a.S, machine: a.mid }), 200);
    expect(r.receipts.map((x) => atob(x.data))).toEqual(["r04"]);
  });
});

describe("housekeeping", () => {
  it("deletes items and receipts older than 7 days", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const old = await ok<{ seq: number }>(send(h, a, blob(MiB - 100)), 201);
    await ok(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 0, receipts: { [a.mid]: "AAAA" } } }), 204);
    const stub = boxStub(h.box);
    await runInDurableObject(stub, (_, state) => {
      const t = Date.now() - 8 * DAY;
      state.storage.sql.exec("UPDATE items SET ts = ?", t);
      state.storage.sql.exec("UPDATE receipts SET ts = ?", t);
    });
    const fresh = await ok<{ seq: number }>(send(h, a, blob(10)), 201);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const page = await ok<Items>(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(page.items.map((i) => i.seq)).toEqual([fresh.seq]);
    expect(page.items.some((i) => i.seq === old.seq)).toBe(false);
    const r = await ok<Receipts>(call("GET", `/v1/box/${h.box}/receipts`, { key: a.S, machine: a.mid }), 200);
    expect(r.receipts).toEqual([]);
    // the space it took is free again
    await ok(send(h, a, blob(MiB - 100)), 201);
    // and the next run is scheduled
    await runInDurableObject(stub, async (_, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it("deletes a box whose hub hasn't called for 90 days", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    await ok(send(h, a, blob(10)), 201);
    const stub = boxStub(h.box);

    // 89 days: kept, and a machine's sends don't count as the hub calling
    await setMeta(h.box, "seen", Date.now() - 89 * DAY);
    await ok(send(h, a, blob(10)), 201);
    await runDurableObjectAlarm(stub);
    expect(await inBox(h.box, (b) => b.live)).toBe(true);
    await setMeta(h.box, "seen", Date.now() - 91 * DAY);
    await runDurableObjectAlarm(stub);
    expect(await code(call("GET", `/v1/box/${h.box}/in`, { key: h.R }))).toEqual([404, "not_found"]);
  });

  it("notes when the hub last called, at most daily", async () => {
    const h = await newBox();
    const stored = () =>
      inBox(h.box, (_, state) => state.storage.sql.exec("SELECT v FROM meta WHERE k = 'seen'").toArray()[0]?.v);
    // until a day has passed, "created" stands for it: nothing is written
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(await stored()).toBeUndefined();
    await setMeta(h.box, "seen", Date.now() - 23 * 3600_000);
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(Date.now() - Number(await stored())).toBeGreaterThan(22 * 3600_000);
    await setMeta(h.box, "seen", Date.now() - 25 * 3600_000);
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
    expect(Date.now() - Number(await stored())).toBeLessThan(60_000);
  });
});

describe("websocket", () => {
  async function connect(box: string, key?: string): Promise<Response> {
    return call("GET", `/v1/box/${box}/ws`, { key, headers: { upgrade: "websocket" } });
  }

  function messages(ws: WebSocket) {
    const got: string[] = [];
    const waiters: (() => void)[] = [];
    ws.addEventListener("message", (e) => {
      got.push(typeof e.data === "string" ? e.data : "");
      waiters.splice(0).forEach((w) => w());
    });
    return {
      got,
      async next(): Promise<string> {
        while (got.length === 0) await new Promise<void>((r) => waiters.push(r));
        return got.shift()!;
      },
    };
  }

  it("tells the hub how many items and invite requests wait, on connect and when one arrives", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    await ok(send(h, a, blob(1)), 201);

    const res = await connect(h.box, h.R);
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const m = messages(ws);
    expect(JSON.parse(await m.next())).toEqual({ n: 1, e: 0, u: expect.any(Number), o: expect.any(Number) });

    await ok(send(h, a, blob(1)), 201);
    expect(JSON.parse(await m.next())).toEqual({ n: 2, e: 0, u: expect.any(Number), o: expect.any(Number) });

    const E = hex(32);
    await ok(call("PUT", `/v1/box/${h.box}/enroll`, { key: h.R, body: { enroll_hash: await hash(E) } }), 204);
    await ok(call("POST", `/v1/box/${h.box}/enroll`, { key: E, body: { id: hex(16), data: blob(8) } }), 201);
    expect(JSON.parse(await m.next())).toEqual({ n: 2, e: 1, u: expect.any(Number), o: expect.any(Number) });

    ws.send("ping");
    expect(await m.next()).toBe("pong");
    ws.close(1000, "bye");
  });

  it("keeps four sockets per box: a fifth closes the oldest", async () => {
    const h = await newBox();
    const socks: WebSocket[] = [];
    const closed: number[] = [];
    for (let i = 0; i < 5; i++) {
      const ws = (await connect(h.box, h.R)).webSocket!;
      ws.accept();
      ws.addEventListener("close", () => closed.push(i));
      socks.push(ws);
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toEqual([0]);
    for (const ws of socks.slice(1)) ws.close(1000, "bye");
  });

  it("needs the read key and an upgrade", async () => {
    const h = await newBox();
    expect(await code(connect(h.box))).toEqual([401, "unauthorized"]);
    expect(await code(connect(h.box, hex(32)))).toEqual([401, "unauthorized"]);
    expect(await code(call("GET", `/v1/box/${h.box}/ws`, { key: h.R }))).toEqual([400, "bad_request"]);
    expect(await code(connect(hex(16), h.R))).toEqual([404, "not_found"]);
  });

  it("closes a socket that sends anything but ping, and counts each upgrade against the box", async () => {
    const h = await newBox();
    const before = await inBox(h.box, (b) => b.used.req);
    const ws = (await connect(h.box, h.R)).webSocket!;
    ws.accept();
    const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
    const m = messages(ws);
    await m.next();
    expect(await inBox(h.box, (b) => b.used.req)).toBe(before + 1);
    ws.send("ping");
    expect(await m.next()).toBe("pong");
    ws.send("hello");
    expect(await closed).toBe(1008);
    // nothing was echoed
    expect(m.got).toEqual([]);
  });
});
