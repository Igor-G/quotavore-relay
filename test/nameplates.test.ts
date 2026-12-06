import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { KiB } from "../src/util";
import { blob, call, code, hex, newBox, ok, type Hub } from "./helpers";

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

  it("expires after 10 minutes", async () => {
    const h = await newBox();
    const n = await plate(h);
    await ok(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: "AAAA" } }), 201);
    await runInDurableObject(env.NAMEPLATES.get(env.NAMEPLATES.idFromName("all")), (_, state) => {
      state.storage.sql.exec("UPDATE plates SET created = ? WHERE n = ?", Date.now() - 11 * 60_000, n);
    });
    expect(await code(call("GET", `/v1/nameplate/${n}/joiner`))).toEqual([404, "not_found"]);
    await runInDurableObject(env.NAMEPLATES.get(env.NAMEPLATES.idFromName("all")), (_, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS c FROM msgs WHERE n = ?", n).one().c).toBe(0);
    });
  });

  it("a box holds two nameplates at once: a third replaces the oldest", async () => {
    const h = await newBox();
    const a = await plate(h);
    const b = await plate(h);
    const c = await plate(h);
    expect(new Set([a, b, c]).size).toBe(3);
    expect(await code(call("GET", `/v1/nameplate/${a}/joiner`))).toEqual([404, "not_found"]);
    await ok(call("GET", `/v1/nameplate/${b}/joiner`), 200);
    await ok(call("GET", `/v1/nameplate/${c}/joiner`), 200);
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

  it("limits a joiner's attempts per address", async () => {
    for (let i = 0; i < 20; i++) {
      // other tests' nameplates may be live, so only the limit is checked here
      expect((await code(call("POST", `/v1/nameplate/${1 + i}/joiner`, { body: { data: "AAAA" }, ip: "198.51.100.7" })))[0]).not.toBe(429);
    }
    expect(await code(call("POST", `/v1/nameplate/77/joiner`, { body: { data: "AAAA" }, ip: "198.51.100.7" }))).toEqual([429, "rate_limited"]);
    expect((await code(call("POST", `/v1/nameplate/77/joiner`, { body: { data: "AAAA" }, ip: "198.51.100.8" })))[0]).not.toBe(429);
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
    for (let i = 0; i < 60; i++) expect((await code(call("GET", `/v1/nameplate/${1 + i}/joiner`, { ip: "198.51.100.30" })))[0]).not.toBe(429);
    expect(await code(call("GET", `/v1/nameplate/1/joiner`, { ip: "198.51.100.30" }))).toEqual([429, "rate_limited"]);
    expect((await code(call("GET", `/v1/nameplate/1/joiner`, { ip: "198.51.100.31" })))[0]).not.toBe(429);
  });

  it("limits the hub side per address too", async () => {
    const h = await newBox();
    const n = await plate(h);
    for (let i = 0; i < 60; i++) {
      expect((await code(call("GET", `/v1/nameplate/${n}/hub`, { key: hex(32), ip: "198.51.100.40" })))[0]).toBe(404);
    }
    expect(await code(call("GET", `/v1/nameplate/${n}/hub`, { key: h.R, ip: "198.51.100.40" }))).toEqual([429, "rate_limited"]);
    await ok(call("GET", `/v1/nameplate/${n}/hub`, { key: h.R, ip: "198.51.100.41" }), 200);
  });

  it("counts an IPv6 joiner by its /48", async () => {
    for (let i = 0; i < 20; i++) {
      const ip = `2001:db8:5:${(i + 1).toString(16)}::1`;
      expect((await code(call("POST", `/v1/nameplate/${100 + i}/joiner`, { body: { data: "AAAA" }, ip })))[0]).not.toBe(429);
    }
    expect(await code(call("POST", `/v1/nameplate/120/joiner`, { body: { data: "AAAA" }, ip: "2001:db8:5:6:ffff::1" }))).toEqual([
      429,
      "rate_limited",
    ]);
    expect((await code(call("POST", `/v1/nameplate/120/joiner`, { body: { data: "AAAA" }, ip: "2001:db8:6::1" })))[0]).not.toBe(429);
  });
});
