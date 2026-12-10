import { describe, expect, it } from "vitest";
import { LIMITS } from "../src/util";
import { addMachine, blob, call, code, hex, inBox, newBox, ok, type Hub, type Mach } from "./helpers";

type Msgs = { got: string[]; next(): Promise<any>; closed: Promise<number> };

function listen(ws: WebSocket): Msgs {
  const got: string[] = [];
  const waiters: (() => void)[] = [];
  ws.addEventListener("message", (e) => {
    got.push(typeof e.data === "string" ? e.data : "");
    waiters.splice(0).forEach((w) => w());
  });
  const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
  return {
    got,
    closed,
    async next() {
      while (got.length === 0) await new Promise<void>((r) => waiters.push(r));
      const m = got.shift()!;
      return m.startsWith("{") ? JSON.parse(m) : m;
    },
  };
}

async function hubSocket(h: Hub, live = true): Promise<[WebSocket, Msgs]> {
  const res = await call("GET", `/v1/box/${h.box}/ws${live ? "?live=1" : ""}`, { key: h.R, headers: { upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return [ws, listen(ws)];
}

function machineCall(h: Hub, m: Mach, key = m.S) {
  return call("GET", `/v1/box/${h.box}/live`, { key, machine: m.mid, headers: { upgrade: "websocket" } });
}

async function machineSocket(h: Hub, m: Mach): Promise<[WebSocket, Msgs]> {
  const res = await machineCall(h, m);
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return [ws, listen(ws)];
}

const rows = (box: string) =>
  inBox(box, (b) => b.sql.exec("SELECT (SELECT COUNT(*) FROM items) + (SELECT COUNT(*) FROM receipts) AS n").one().n as number);
const used = (box: string) => inBox(box, (b) => ({ ...b.used }));
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("live", () => {
  it("passes a batch to the hub and its receipt back, storing neither", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const [hws, hub] = await hubSocket(h);
    expect(await hub.next()).toEqual({ n: 0, e: 0, u: expect.any(Number), o: expect.any(Number), m: [] });

    const [mws, mach] = await machineSocket(h, a);
    expect(await mach.next()).toEqual({ t: "hub", s: "live", u: expect.any(Number), o: expect.any(Number) });
    expect(await hub.next()).toEqual({ t: "on", m: a.mid });

    const before = await used(h.box);
    const data = blob(100);
    mws.send(JSON.stringify({ t: "batch", data }));
    expect(await hub.next()).toEqual({ t: "batch", m: a.mid, data });
    const receipt = blob(40);
    hws.send(JSON.stringify({ t: "receipt", m: a.mid, data: receipt }));
    expect(await mach.next()).toEqual({ t: "receipt", data: receipt, u: expect.any(Number), o: expect.any(Number) });

    expect(await rows(h.box)).toBe(0);
    const after = await used(h.box);
    // two messages: a tenth of a request, and no row written (the counters went with the sockets)
    expect(after.req - before.req).toBeCloseTo(2 * LIMITS.msgCost.req);
    expect(after.rw - before.rw).toBe(0);
    expect(await inBox(h.box, (b) => b.over.req <= 1e-9 && b.over.rw <= 0 && b.over.rr <= 0)).toBe(true);

    mws.close(1000, "bye");
    expect(await hub.next()).toEqual({ t: "off", m: a.mid });
    hws.close(1000, "bye");
  });

  it("tells machines the hub is away, and when it's back", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const [mws, mach] = await machineSocket(h, a);
    expect((await mach.next()).s).toBe("away");

    // a batch while it's away comes back as that
    mws.send(JSON.stringify({ t: "batch", data: blob(10) }));
    expect((await mach.next()).s).toBe("away");

    const [hws, hub] = await hubSocket(h);
    expect((await hub.next()).m).toEqual([a.mid]);
    expect((await mach.next()).s).toBe("live");
    hws.close(1000, "bye");
    expect((await mach.next()).s).toBe("away");
    mws.close(1000, "bye");
  });

  it("says old while only an older hub app is there, which collects stored batches", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const [hws, hub] = await hubSocket(h, false);
    expect(await hub.next()).toEqual({ n: 0, e: 0, u: expect.any(Number), o: expect.any(Number) });
    const [mws, mach] = await machineSocket(h, a);
    expect((await mach.next()).s).toBe("old");
    await settle();
    // an older hub hears nothing of machines
    expect(hub.got).toEqual([]);
    mws.close(1000, "bye");
    hws.close(1000, "bye");
  });

  it("takes a hub that stopped pinging for gone", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const [hws, hub] = await hubSocket(h);
    await hub.next();
    const [mws, mach] = await machineSocket(h, a);
    expect((await mach.next()).s).toBe("live");
    await hub.next();
    // as if it opened (and last pinged) longer ago than hubQuietMs
    await inBox(h.box, (b, state) => {
      for (const ws of state.getWebSockets("hub")) ws.serializeAttachment({ ...ws.deserializeAttachment(), at: Date.now() - LIMITS.hubQuietMs - 1 });
    });
    mws.send(JSON.stringify({ t: "batch", data: blob(10) }));
    expect((await mach.next()).s).toBe("away");
    await settle();
    expect(hub.got).toEqual([]);
    mws.close(1000, "bye");
    hws.close(1000, "bye");
  });

  it("stores a receipt for a machine that's gone, and gives it when it's back", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const [hws, hub] = await hubSocket(h);
    await hub.next();
    const receipt = blob(30);
    hws.send(JSON.stringify({ t: "receipt", m: a.mid, data: receipt }));
    await settle();
    expect(await rows(h.box)).toBe(1);

    const [mws, mach] = await machineSocket(h, a);
    expect((await mach.next()).s).toBe("live");
    expect(await mach.next()).toEqual({ t: "receipt", data: receipt });

    // one passed on live replaces it
    const newer = blob(31);
    await hub.next();
    hws.send(JSON.stringify({ t: "receipt", m: a.mid, data: newer }));
    expect((await mach.next()).data).toBe(newer);
    expect(await rows(h.box)).toBe(0);
    mws.close(1000, "bye");
    hws.close(1000, "bye");
  });

  it("keeps the day's counters through a restart, and stores them when a socket closes", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const [hws, hub] = await hubSocket(h);
    await hub.next();
    const [mws, mach] = await machineSocket(h, a);
    await mach.next();
    await hub.next();
    for (let i = 0; i < 4; i++) {
      mws.send(JSON.stringify({ t: "batch", data: blob(10) }));
      await hub.next();
    }
    const before = await used(h.box);
    const stored = () => inBox(h.box, (b) => JSON.parse(b.sql.exec("SELECT v FROM meta WHERE k = 'q'").one().v).req as number);
    expect(await stored()).toBeLessThan(before.req);
    // unloaded: what's in memory is gone, the attachments aren't
    await inBox(h.box, (b) => {
      b.live = undefined;
      b.used = { req: 0, rw: 0, rr: 0 };
      b.unsaved = 0;
      b.has();
    });
    expect((await used(h.box)).req).toBeCloseTo(before.req);
    mws.close(1000, "bye");
    await hub.next();
    await settle();
    expect(await stored()).toBeGreaterThanOrEqual(before.req);
    hws.close(1000, "bye");
  });

  it("reads no rows for a round the box wakes for, and counts on from where it was", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    await addMachine(h);
    const [hws, hub] = await hubSocket(h);
    await hub.next();
    const [mws, mach] = await machineSocket(h, a);
    await mach.next();
    await hub.next();
    // as Cloudflare does when the box hibernates: everything in memory is gone
    const wake = () =>
      inBox(h.box, (b) => {
        b.live = undefined;
        b.meta = new Map();
        b.machines = null;
        b.socketsDay = -1;
        b.used = { req: 0, rw: 0, rr: 0 };
      });
    const before = await used(h.box);
    await wake();
    mws.send(JSON.stringify({ t: "batch", data: blob(100) }));
    await hub.next();
    await wake();
    hws.send(JSON.stringify({ t: "receipt", m: a.mid, data: blob(40) }));
    await mach.next();
    const after = await used(h.box);
    expect(after.req - before.req).toBeCloseTo(2 * LIMITS.msgCost.req);
    expect(after.rr - before.rr).toBe(0);
    expect(after.rw - before.rw).toBe(0);
    // a call after that loads the box as usual, counters included
    await ok(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, body: { send_hash: hex(32) } }), 204);
    expect((await used(h.box)).req).toBeGreaterThan(after.req + 0.99);
    mws.close(1000, "bye");
    hws.close(1000, "bye");
  });

  it("needs the machine's send key, and closes on anything unexpected", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    expect(await code(machineCall(h, a, hex(32)))).toEqual([401, "unauthorized"]);
    expect(await code(call("GET", `/v1/box/${h.box}/live`, { key: a.S, machine: a.mid }))).toEqual([400, "bad_request"]);
    // a send hash passed by the caller is ignored
    expect(await code(call("GET", `/v1/box/${h.box}/ws`, { key: hex(32), headers: { upgrade: "websocket", "x-send-hash": "0".repeat(64), "x-machine": a.mid } }))).toEqual([
      401,
      "unauthorized",
    ]);

    const [mws, mach] = await machineSocket(h, a);
    await mach.next();
    // a receipt is the hub's to send
    mws.send(JSON.stringify({ t: "receipt", m: a.mid, data: blob(10) }));
    expect(await mach.closed).toBe(1008);

    const [hws, hub] = await hubSocket(h);
    await hub.next();
    hws.send(JSON.stringify({ t: "batch", data: blob(10) }));
    expect(await hub.closed).toBe(1008);
  });

  it("closes a revoked machine's socket, and a second one replaces the first", async () => {
    const h = await newBox();
    const a = await addMachine(h);
    const [, first] = await machineSocket(h, a);
    await first.next();
    const [, second] = await machineSocket(h, a);
    await second.next();
    expect(await first.closed).toBe(1000);
    await ok(call("DELETE", `/v1/box/${h.box}/machines/${a.mid}`, { key: h.R }), 204);
    expect(await second.closed).toBe(1000);
  });
});
