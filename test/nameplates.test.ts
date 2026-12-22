import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { KiB, LIMITS } from "../src/util";
import { blob, call, code, hash, hex, inBox, newBox, ok, roomInMinute, type Hub } from "./helpers";

const plates = () => env.NAMEPLATES.get(env.NAMEPLATES.idFromName("all"));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const inPlates = <R>(f: (np: any, state: DurableObjectState) => R | Promise<R>) => runInDurableObject(plates(), f);
const callerOf = async (ip: string) => hash(`caller:${ip}`);

const msg = (o: unknown) => btoa(JSON.stringify(o));
type Msgs = { msgs: { i: number; data: string; from?: string }[] };

async function plate(h: Hub): Promise<number> {
  const { nameplate } = await ok<{ nameplate: number }>(call("POST", `/v1/box/${h.box}/nameplate`, { key: h.R }), 201);
  return nameplate;
}

describe("nameplates", () => {
  it("lets a joiner and a hub exchange messages: two per joining address", async () => {
    const h = await newBox();
    const n = await plate(h);
    expect(n).toBeGreaterThanOrEqual(1);
    expect(n).toBeLessThanOrEqual(9999);

    const j1 = await ok<{ i: number }>(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: msg({ t: "pake", msg: "AA" }) } }), 201);
    const seen = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/hub?after=0`, { key: h.R }), 200);
    expect(seen.msgs.map((m) => JSON.parse(atob(m.data)))).toEqual([{ t: "pake", msg: "AA" }]);

    const h1 = await ok<{ i: number }>(call("POST", `/v1/nameplate/${n}/hub`, { key: h.R, body: { data: msg({ t: "pake", msg: "BB" }) } }), 201);
    expect(h1.i).toBeGreaterThan(j1.i);
    // a side never sees its own messages
    const j = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/joiner`), 200);
    expect(j.msgs.map((m) => m.i)).toEqual([h1.i]);

    const j2 = await ok<{ i: number }>(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: msg({ t: "hello", sealed: "CC" }) } }), 201);
    const fromJoiner = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/hub?after=${h1.i}`, { key: h.R }), 200);
    expect(fromJoiner.msgs.map((m) => m.i)).toEqual([j2.i]);
    await ok(call("POST", `/v1/nameplate/${n}/hub`, { key: h.R, body: { data: msg({ t: "reply", sealed: "DD" }) } }), 201);

    // this address has had its two
    expect(await code(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: msg({ t: "hello" }) } }))).toEqual([404, "not_found"]);
    const all = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/joiner?after=${j2.i}`), 200);
    expect(all.msgs.map((m) => JSON.parse(atob(m.data)).t)).toEqual(["reply"]);
  });

  it("only the owning hub speaks for the hub side or deletes it; to others it doesn't exist", async () => {
    const h = await newBox();
    const other = await newBox();
    const n = await plate(h);
    expect(await code(call("POST", `/v1/nameplate/${n}/hub`, { body: { data: "AAAA" } }))).toEqual([401, "unauthorized"]);
    // a wrong key gets what a free number gets, so the hub side can't be used to find nameplates
    expect(await code(call("POST", `/v1/nameplate/${n}/hub`, { key: other.R, body: { data: "AAAA" } }))).toEqual([404, "not_found"]);
    expect(await code(call("GET", `/v1/nameplate/${n}/hub`, { key: other.R }))).toEqual([404, "not_found"]);
    expect(await code(call("DELETE", `/v1/nameplate/${n}`, { key: other.R }))).toEqual([404, "not_found"]);
    expect(await code(call("POST", `/v1/box/${h.box}/nameplate`, { key: other.R }))).toEqual([401, "unauthorized"]);
    expect(await code(call("POST", `/v1/box/${hex(16)}/nameplate`, { key: h.R }))).toEqual([404, "not_found"]);

    await ok(call("DELETE", `/v1/nameplate/${n}`, { key: h.R }), 204);
    expect(await code(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "AAAA" } }))).toEqual([404, "not_found"]);
  });

  it("expires after 10 minutes, and an alarm deletes it with its messages", async () => {
    const h = await newBox();
    const n = await plate(h);
    await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "AAAA" } }), 201);
    // the alarm is set for its expiry
    const at = await inPlates(async (_, state) => state.storage.getAlarm());
    expect(at).not.toBeNull();
    expect(at! - Date.now()).toBeLessThanOrEqual(LIMITS.nameplateMs);
    await inPlates((_, state) => {
      state.storage.sql.exec("UPDATE plates SET created = ? WHERE n = ?", Date.now() - 11 * 60_000, n);
    });
    // expired: gone for the hub, and to a joiner like any free number
    expect(await code(call("GET", `/v1/nameplate/${n}/hub`, { key: h.R }))).toEqual([404, "not_found"]);
    expect(await ok(call("GET", `/v1/nameplate/${n}/joiner`), 200)).toEqual({ msgs: [] });
    await runDurableObjectAlarm(plates());
    await inPlates((_, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS c FROM msgs WHERE n = ?", n).one().c).toBe(0);
      expect(state.storage.sql.exec("SELECT COUNT(*) AS c FROM plates WHERE n = ?", n).one().c).toBe(0);
    });
  });

  it("a box holds two nameplates at once: a third replaces the oldest", async () => {
    const h = await newBox();
    const a = await plate(h);
    const b = await plate(h);
    const c = await plate(h);
    expect(new Set([a, b, c]).size).toBe(3);
    expect(await code(call("GET", `/v1/nameplate/${a}/hub`, { key: h.R }))).toEqual([404, "not_found"]);
    await ok(call("GET", `/v1/nameplate/${b}/hub`, { key: h.R }), 200);
    await ok(call("GET", `/v1/nameplate/${c}/hub`, { key: h.R }), 200);
  });

  it("checks message size and format", async () => {
    const h = await newBox();
    const n = await plate(h);
    expect(await code(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: blob(4 * KiB + 1) } }))).toEqual([413, "too_large"]);
    expect(await code(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "not base64!" } }))).toEqual([400, "bad_request"]);
    expect(await code(call("POST", `/v1/nameplate/0/joiner`, { body: { data: "AAAA" } }))).toEqual([400, "bad_request"]);
    expect(await code(call("POST", `/v1/nameplate/10000/joiner`, { body: { data: "AAAA" } }))).toEqual([400, "bad_request"]);
    expect(await code(call("POST", `/v1/nameplate/042/joiner`, { body: { data: "AAAA" } }))).toEqual([400, "bad_request"]);
    expect(await code(call("POST", `/v1/nameplate/${n}/other`, { body: { data: "AAAA" } }))).toEqual([404, "not_found"]);
    expect(await code(call("GET", `/v1/nameplate/${n}/joiner?after=-1`))).toEqual([400, "bad_request"]);
    await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: blob(4 * KiB) } }), 201);
  });

  it("limits a joiner's messages per address: 20 an hour, 4 per nameplate, counted only on live nameplates", async () => {
    const ip = "198.51.100.7";
    // nameplates that don't exist: 404, and nothing counted or written
    for (let i = 0; i < 30; i++) {
      const n = 1 + Math.floor(Math.random() * 9999);
      const res = await code(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "AAAA" }, ip }));
      expect([404, 201]).toContain(res[0]);
    }
    const c0 = await inPlates(async (np) => np.callers.get(await callerOf(ip))?.posts ?? 0);
    expect(c0).toBeLessThanOrEqual(1);
    const ns: number[] = [];
    for (let b = 0; b < 3; b++) {
      const h = await newBox();
      ns.push(await plate(h), await plate(h));
    }
    let posted = c0;
    for (const n of ns.slice(0, 5)) {
      for (let j = 0; j < 2; j++) {
        const joiner = hex(8);
        for (let k = 0; k < 2 && posted < 20; k++, posted++) {
          await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "AAAA" }, ip, headers: { "x-joiner": joiner } }), 201);
        }
      }
      // a fifth from this address on one nameplate is refused, whatever X-Joiner it sends
      if (posted < 20) {
        expect(await code(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "AAAA" }, ip, headers: { "x-joiner": hex(8) } }))).toEqual([404, "not_found"]);
        posted++;
      }
    }
    while (posted < 20) {
      await code(call("POST", `/v1/nameplate/${ns[5]}/joiner`, { body: { data: "AAAA" }, ip, headers: { "x-joiner": hex(8) } }));
      posted++;
    }
    const res = await call("POST", `/v1/nameplate/${ns[5]}/joiner`, { body: { data: "AAAA" }, ip, headers: { "x-joiner": hex(8) } });
    expect(res.status).toBe(429);
    expect((await res.json<{ until: number }>()).until).toBeGreaterThan(Date.now());
    // another address isn't affected
    await ok(call("POST", `/v1/nameplate/${ns[5]}/joiner`, { body: { data: "AAAA" }, ip: "198.51.100.8" }), 201);
  });

  it("a stranger posting first doesn't use up the real joiner's turn", async () => {
    const h = await newBox();
    const n = await plate(h);
    const [stranger, joiner] = [{ ip: "192.0.2.10" }, { ip: "192.0.2.20" }];
    await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: msg({ t: "pake", msg: "XX" }) }, ...stranger }), 201);
    await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: msg({ t: "pake", msg: "AA" }) }, ...joiner }), 201);

    // the hub sees who sent what, as a tag per address
    const seen = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/hub?after=0`, { key: h.R }), 200);
    expect(seen.msgs).toHaveLength(2);
    const [fs, fj] = seen.msgs.map((m) => m.from!);
    expect(fs).toMatch(/^[0-9a-f]{16}$/);
    expect(fj).toMatch(/^[0-9a-f]{16}$/);
    expect(fs).not.toBe(fj);

    // an answer to one joiner reaches only that joiner; one to no one reaches both
    const toJ = await ok<{ i: number }>(call("POST", `/v1/nameplate/${n}/hub`, { key: h.R, body: { data: msg({ t: "pake", msg: "BB" }), to: fj } }), 201);
    const toS = await ok<{ i: number }>(call("POST", `/v1/nameplate/${n}/hub`, { key: h.R, body: { data: msg({ t: "fail" }), to: fs } }), 201);
    const all = await ok<{ i: number }>(call("POST", `/v1/nameplate/${n}/hub`, { key: h.R, body: { data: msg({ t: "note" }) } }), 201);
    const forJ = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/joiner?after=0`, joiner), 200);
    expect(forJ.msgs.map((m) => m.i)).toEqual([toJ.i, all.i]);
    expect(forJ.msgs[0]).not.toHaveProperty("from");
    const forS = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/joiner?after=0`, stranger), 200);
    expect(forS.msgs.map((m) => m.i)).toEqual([toS.i, all.i]);

    // the real joiner still has its hello
    const hello = await ok<{ i: number }>(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: msg({ t: "hello" }) }, ...joiner }), 201);
    const next = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/hub?after=${seen.msgs[1].i}`, { key: h.R }), 200);
    expect(next.msgs.map((m) => [m.i, m.from])).toEqual([[hello.i, fj]]);

    // a tag is per nameplate: the same address gets another on the next one
    const n2 = await plate(h);
    await ok(call("POST", `/v1/nameplate/${n2}/joiner`, { body: { data: msg({ t: "pake" }) }, ...joiner }), 201);
    const other = await ok<Msgs>(call("GET", `/v1/nameplate/${n2}/hub?after=0`, { key: h.R }), 200);
    expect(other.msgs[0].from).not.toBe(fj);
  });

  it("holds 32 joiner messages and 64 hub messages per nameplate", async () => {
    const h = await newBox();
    const n = await plate(h);
    for (let a = 1; a <= 16; a++) {
      for (let k = 0; k < 2; k++) await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "AAAA" }, ip: `192.0.2.${100 + a}` }), 201);
    }
    expect(await code(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "AAAA" }, ip: "192.0.2.150" }))).toEqual([404, "not_found"]);
    const hub = { key: h.R, body: { data: "AAAA" }, ip: "192.0.2.99" };
    for (let k = 0; k < 64; k++) await ok(call("POST", `/v1/nameplate/${n}/hub`, { ...hub, ip: `192.0.2.${k < 32 ? 98 : 99}` }), 201);
    expect(await code(call("POST", `/v1/nameplate/${n}/hub`, hub))).toEqual([404, "not_found"]);
  });

  it("checks the hub's `to`", async () => {
    const h = await newBox();
    const n = await plate(h);
    for (const to of ["", "xyz", hex(8).toUpperCase(), hex(9), 5, {}]) {
      expect(await code(call("POST", `/v1/nameplate/${n}/hub`, { key: h.R, body: { data: "AAAA", to } }))).toEqual([400, "bad_request"]);
    }
  });

  it("limits a joiner's calls per address per minute, so nameplates can't be scanned", async () => {
    // PLATE is 60 a minute in the tests
    await roomInMinute();
    for (let i = 0; i < 60; i++) expect((await code(call("GET", `/v1/nameplate/${1 + i}/joiner`, { ip: "198.51.100.30" })))[0]).not.toBe(429);
    expect(await code(call("GET", `/v1/nameplate/1/joiner`, { ip: "198.51.100.30" }))).toEqual([429, "rate_limited"]);
    expect((await code(call("GET", `/v1/nameplate/1/joiner`, { ip: "198.51.100.31" })))[0]).not.toBe(429);
  });

  it("limits the hub side per address too", async () => {
    const h = await newBox();
    const n = await plate(h);
    await roomInMinute();
    for (let i = 0; i < 60; i++) {
      expect((await code(call("GET", `/v1/nameplate/${n}/hub`, { key: hex(32), ip: "198.51.100.40" })))[0]).toBe(404);
    }
    expect(await code(call("GET", `/v1/nameplate/${n}/hub`, { key: h.R, ip: "198.51.100.40" }))).toEqual([429, "rate_limited"]);
    await ok(call("GET", `/v1/nameplate/${n}/hub`, { key: h.R, ip: "198.51.100.41" }), 200);
  });

  it("counts an IPv6 joiner by its /48", async () => {
    const ns: number[] = [];
    for (let b = 0; b < 3; b++) {
      const h = await newBox();
      ns.push(await plate(h), await plate(h));
    }
    let i = 0;
    for (const n of ns.slice(0, 5)) {
      for (let k = 0; k < 4; k++, i++) {
        const ip = `2001:db8:5:${(i + 1).toString(16)}::1`;
        await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "AAAA" }, ip, headers: { "x-joiner": hex(8) } }), 201);
      }
    }
    expect(await code(call("POST", `/v1/nameplate/${ns[5]}/joiner`, { body: { data: "AAAA" }, ip: "2001:db8:5:6:ffff::1" }))).toEqual([
      429,
      "rate_limited",
    ]);
    await ok(call("POST", `/v1/nameplate/${ns[5]}/joiner`, { body: { data: "AAAA" }, ip: "2001:db8:6::1" }), 201);
  });

  it("tags joiners by X-Joiner, salted per nameplate, so NAT and changing addresses don't matter", async () => {
    const h = await newBox();
    const n = await plate(h);
    const J = hex(8);
    // the same joiner from two addresses (dual stack, a NAT with several addresses) has one tag
    await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: msg({ t: "pake" }) }, ip: "192.0.2.61", headers: { "x-joiner": J } }), 201);
    await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: msg({ t: "hello" }) }, ip: "2001:db8:61::1", headers: { "x-joiner": J } }), 201);
    // two joiners behind one address have two
    await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: msg({ t: "pake" }) }, ip: "192.0.2.61", headers: { "x-joiner": hex(8) } }), 201);
    const seen = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/hub`, { key: h.R }), 200);
    const [a, b, c] = seen.msgs.map((m) => m.from!);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
    // the tag is sha256(salt:joiner): the salt is random per nameplate, so it says nothing about the address
    const salt = await inPlates((_, state) => state.storage.sql.exec<{ salt: string }>("SELECT salt FROM plates WHERE n = ?", n).one().salt);
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
    expect(a).toBe((await hash(`${salt}:${J}`)).slice(0, 16));
    // the hub's answer to that tag reaches the joiner at either address
    const r = await ok<{ i: number }>(call("POST", `/v1/nameplate/${n}/hub`, { key: h.R, body: { data: "AAAA", to: a } }), 201);
    for (const ip of ["192.0.2.62", "2001:db8:62::1"]) {
      const got = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/joiner`, { ip, headers: { "x-joiner": J } }), 200);
      expect(got.msgs.map((m) => m.i)).toEqual([r.i]);
    }
    // a malformed X-Joiner is refused
    expect(await code(call("GET", `/v1/nameplate/${n}/joiner`, { headers: { "x-joiner": "XYZ" } }))).toEqual([400, "bad_request"]);
    // without X-Joiner (older clients), the tag comes from the address's /48
    await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "AAAA" }, ip: "2001:db8:63:1::1" }), 201);
    await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "AAAA" }, ip: "2001:db8:63:2::1" }), 201);
    const old = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/hub?after=${seen.msgs[2].i}`, { key: h.R }), 200);
    expect(old.msgs[0].from).toBe(old.msgs[1].from);
    expect(old.msgs[0].from).toBe((await hash(`${salt}:${await callerOf("2001:db8:63::/48")}`)).slice(0, 16));
  });

  it("answers a joiner reading a nameplate that doesn't exist like a live one with nothing new", async () => {
    const h = await newBox();
    const n = await plate(h);
    const live = await call("GET", `/v1/nameplate/${n}/joiner`, { ip: "192.0.2.70" });
    let free = 1 + ((n + 4999) % 9999);
    while ((await inPlates((_, s) => s.storage.sql.exec("SELECT 1 FROM plates WHERE n = ?", free).toArray().length)) > 0) free = 1 + (free % 9999);
    const none = await call("GET", `/v1/nameplate/${free}/joiner`, { ip: "192.0.2.70" });
    expect([none.status, await none.text()]).toEqual([live.status, await live.text()]);
    expect(none.status).toBe(200);
    // posting to it is 404, and writes nothing
    const before = await inPlates((_, s) => s.storage.sql.exec("SELECT COUNT(*) AS c FROM msgs").one().c);
    expect(await code(call("POST", `/v1/nameplate/${free}/joiner`, { body: { data: "AAAA" }, ip: "192.0.2.70" }))).toEqual([404, "not_found"]);
    expect(await inPlates((_, s) => s.storage.sql.exec("SELECT COUNT(*) AS c FROM msgs").one().c)).toBe(before);
    expect(await inPlates(async (np) => np.callers.get(await callerOf("192.0.2.70")).posts)).toBe(0);
  });

  it("caps each address's nameplate calls per day, and the Worker repeats the refusal itself", async () => {
    const ip = "198.51.100.90";
    const caller = await callerOf(ip);
    await ok(call("GET", `/v1/nameplate/5/joiner`, { ip }), 200);
    await inPlates((np) => {
      np.callers.get(caller).calls = LIMITS.nameplateCallsPerDay;
    });
    const res = await call("GET", `/v1/nameplate/5/joiner`, { ip });
    expect(res.status).toBe(429);
    const until = (await res.json<{ until: number }>()).until;
    expect(until % 86_400_000).toBe(0);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    // reset in the object: the Worker still refuses, without asking it
    await inPlates((np) => {
      np.callers.get(caller).calls = 0;
    });
    expect((await code(call("DELETE", `/v1/nameplate/5`, { key: hex(32), ip })))[0]).toBe(429);
    expect((await code(call("POST", `/v1/nameplate/5/joiner`, { body: { data: "AAAA" }, ip })))[0]).toBe(429);
    expect(await inPlates((np) => np.callers.get(caller).calls)).toBe(0);
    (await import("../src/index")).forgetRefusals();
    await ok(call("GET", `/v1/nameplate/5/joiner`, { ip }), 200);
  });

  it("lets a box make 20 nameplates a day, each charged to it", async () => {
    const h = await newBox();
    const before = await inBox(h.box, (b) => b.used.rw);
    await plate(h);
    expect((await inBox(h.box, (b) => b.used.rw)) - before).toBeGreaterThanOrEqual(LIMITS.nameplateCost.rw);
    for (let i = 1; i < 20; i++) await plate(h);
    const res = await call("POST", `/v1/box/${h.box}/nameplate`, { key: h.R });
    expect(res.status).toBe(429);
    expect((await res.json<{ error: string }>()).error).toBe("quota");
    // the count is stored, so a restart doesn't reset it
    await inBox(h.box, (b) => {
      b.live = undefined;
      b.plates = 0;
    });
    expect((await code(call("POST", `/v1/box/${h.box}/nameplate`, { key: h.R })))[0]).toBe(429);
  });

  it("limits deleting nameplates per address like the other nameplate calls", async () => {
    await roomInMinute();
    for (let i = 0; i < 60; i++) expect((await code(call("DELETE", `/v1/nameplate/${1 + i}`, { key: hex(32), ip: "198.51.100.50" })))[0]).toBe(404);
    expect(await code(call("DELETE", `/v1/nameplate/1`, { key: hex(32), ip: "198.51.100.50" }))).toEqual([429, "rate_limited"]);
  });
});
