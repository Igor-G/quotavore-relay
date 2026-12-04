import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { KiB } from "../src/util";
import { blob, call, code, hex, newBox, ok, type Hub } from "./helpers";

const msg = (o: unknown) => btoa(JSON.stringify(o));
type Msgs = { msgs: { i: number; data: string }[] };

async function plate(h: Hub): Promise<number> {
  const { nameplate } = await ok<{ nameplate: number }>(call("POST", `/v1/box/${h.box}/nameplate`, { key: h.R }), 201);
  return nameplate;
}

describe("nameplates", () => {
  it("lets a joiner and a hub exchange two messages each, then it's spent", async () => {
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

    expect(await code(call("POST", `/v1/nameplate/${n}/joiner`, { body: { data: msg({ t: "hello" }) } }))).toEqual([404, "not_found"]);
    expect(await code(call("POST", `/v1/nameplate/${n}/hub`, { key: h.R, body: { data: msg({ t: "fail" }) } }))).toEqual([404, "not_found"]);
    const all = await ok<Msgs>(call("GET", `/v1/nameplate/${n}/joiner?after=${j2.i}`), 200);
    expect(all.msgs.map((m) => JSON.parse(atob(m.data)).t)).toEqual(["reply"]);
  });

  it("only the owning hub speaks for the hub side or deletes it", async () => {
    const h = await newBox();
    const other = await newBox();
    const n = await plate(h);
    expect(await code(call("POST", `/v1/nameplate/${n}/hub`, { body: { data: "AAAA" } }))).toEqual([401, "unauthorized"]);
    expect(await code(call("POST", `/v1/nameplate/${n}/hub`, { key: other.R, body: { data: "AAAA" } }))).toEqual([401, "unauthorized"]);
    expect(await code(call("GET", `/v1/nameplate/${n}/hub`, { key: other.R }))).toEqual([401, "unauthorized"]);
    expect(await code(call("DELETE", `/v1/nameplate/${n}`, { key: other.R }))).toEqual([401, "unauthorized"]);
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
});
