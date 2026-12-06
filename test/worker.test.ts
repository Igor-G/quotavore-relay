import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { addressBucket } from "../src/util";
import { addMachine, call, code, hash, hex, newBox, ok } from "./helpers";

describe("front door", () => {
  it("says what it is", async () => {
    expect(await ok(call("GET", "/v1"), 200)).toEqual({ relay: "tokenhog", v: 1 });
    const res = await call("GET", "/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Tokenhog relay");
  });

  it("creates boxes with random IDs, three a day per address", async () => {
    const a = await newBox("203.0.113.5");
    const b = await newBox("203.0.113.5");
    expect(a.box).toMatch(/^[0-9a-f]{32}$/);
    expect(a.box).not.toBe(b.box);
    await newBox("203.0.113.5");
    expect(await code(call("POST", "/v1/box", { body: { read_hash: await hash(hex(32)) }, ip: "203.0.113.5" }))).toEqual([
      429,
      "rate_limited",
    ]);
    await newBox("203.0.113.6");
  });

  it("rejects a malformed read hash without spending the allowance", async () => {
    for (const read_hash of [undefined, "", "abc", hex(32).toUpperCase(), hex(31), 5]) {
      expect(await code(call("POST", "/v1/box", { body: { read_hash }, ip: "203.0.113.9" }))).toEqual([400, "bad_request"]);
    }
    for (let i = 0; i < 3; i++) await newBox("203.0.113.9");
  });

  it("rejects malformed IDs, bodies and paths", async () => {
    const h = await newBox();
    const m = await addMachine(h);
    expect(await code(call("GET", `/v1/box/${h.box.toUpperCase()}/in`, { key: h.R }))).toEqual([400, "bad_request"]);
    expect(await code(call("GET", `/v1/box/${h.box}0/in`, { key: h.R }))).toEqual([400, "bad_request"]);
    expect(await code(call("PUT", `/v1/box/${h.box}/machines/xyz`, { key: h.R, body: { send_hash: hex(32) } }))).toEqual([
      400,
      "bad_request",
    ]);
    expect(await code(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, body: { send_hash: "nope" } }))).toEqual([
      400,
      "bad_request",
    ]);
    const asJson = { "content-type": "application/json" };
    expect(await code(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, raw: "{not json", headers: asJson }))).toEqual([
      400,
      "bad_request",
    ]);
    expect(await code(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, raw: "[]", headers: asJson }))).toEqual([400, "bad_request"]);
    expect(await code(call("GET", `/v1/box/${h.box}/in?after=x`, { key: h.R }))).toEqual([400, "bad_request"]);
    expect(await code(call("GET", `/v1/box/${h.box}/in?after=-1`, { key: h.R }))).toEqual([400, "bad_request"]);
    expect(await code(call("POST", `/v1/box/${h.box}/in`, { key: m.S, machine: m.mid, body: { data: "a=b=" } }))).toEqual([
      400,
      "bad_request",
    ]);
    expect(await code(call("POST", `/v1/box/${h.box}/in`, { key: m.S, machine: m.mid, body: { data: "" } }))).toEqual([
      400,
      "bad_request",
    ]);
    expect(await code(call("POST", `/v1/box/${h.box}/receipts/ack`, { key: m.S, machine: m.mid, body: { upto: 1.5 } }))).toEqual([
      400,
      "bad_request",
    ]);
    expect(await code(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { receipts: {} } }))).toEqual([400, "bad_request"]);
    expect(await code(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 1, receipts: { nope: "AAAA" } } }))).toEqual([
      400,
      "bad_request",
    ]);
    expect(await code(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 1, receipts: [] } }))).toEqual([
      400,
      "bad_request",
    ]);
    const many = Object.fromEntries(Array.from({ length: 33 }, () => [hex(8), "AAAA"]));
    expect(await code(call("POST", `/v1/box/${h.box}/done`, { key: h.R, body: { upto: 1, receipts: many } }))).toEqual([
      400,
      "bad_request",
    ]);
    expect(await code(call("GET", "/v2/box"))).toEqual([404, "not_found"]);
    expect(await code(call("PATCH", `/v1/box/${h.box}/in`, { key: h.R }))).toEqual([404, "not_found"]);
    expect(await code(call("GET", `/v1/box/${h.box}/elsewhere`, { key: h.R }))).toEqual([404, "not_found"]);
    // a key that isn't 64 lowercase hex is the same as no key
    expect(await code(call("GET", `/v1/box/${h.box}/in`, { headers: { authorization: `Bearer ${h.R}x` } }))).toEqual([
      401,
      "unauthorized",
    ]);
    expect(await code(call("GET", `/v1/box/${h.box}/in`, { headers: { authorization: `Basic ${h.R}` } }))).toEqual([
      401,
      "unauthorized",
    ]);
  });

  it("refuses an oversized body by its declared length and by what actually arrives", async () => {
    const h = await newBox();
    const m = await addMachine(h);
    const big = "x".repeat(2 * 1024 * 1024);
    const asJson = { "content-type": "application/json" };
    expect(await code(call("POST", `/v1/box/${h.box}/in`, { key: m.S, machine: m.mid, raw: big, headers: asJson }))).toEqual([
      413,
      "too_large",
    ]);

    // no content-length: a stream that keeps going
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent > 4 * 1024 * 1024) return c.close();
        sent += 64 * 1024;
        c.enqueue(new Uint8Array(64 * 1024).fill(32));
      },
    });
    const res = await call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, raw: stream, headers: asJson });
    expect(res.status).toBe(413);
  });

  it("takes JSON bodies only when they say so, so web pages can't call it", async () => {
    const h = await newBox();
    const body = JSON.stringify({ send_hash: await hash(hex(32)) });
    for (const type of [undefined, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      const headers: Record<string, string> = type ? { "content-type": type } : {};
      expect(await code(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, raw: body, headers }))).toEqual([415, "json_only"]);
    }
    await ok(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, raw: body, headers: { "content-type": "application/json; charset=utf-8" } }), 204);
    expect(await code(call("POST", "/v1/box", { raw: JSON.stringify({ read_hash: await hash(hex(32)) }), headers: { "content-type": "text/plain" } }))).toEqual([
      415,
      "json_only",
    ]);
  });

  it("counts IPv6 callers by their /64, or their /48 for scarce allowances", async () => {
    expect(addressBucket("203.0.113.5")).toBe("203.0.113.5");
    expect(addressBucket(null)).toBe("unknown");
    expect(addressBucket("::ffff:203.0.113.5")).toBe("203.0.113.5");
    const same = ["2001:db8:1:2::1", "2001:0db8:0001:0002:ffff:ffff:ffff:ffff", "2001:DB8:1:2:3::", "2001:db8:1:2:0:0:0:9"];
    expect(new Set(same.map((ip) => addressBucket(ip)))).toEqual(new Set(["2001:db8:1:2::/64"]));
    expect(addressBucket("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(addressBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressBucket("::1")).toBe("0:0:0:0::/64");
    expect(addressBucket("2001:db8:1:2::1", 48)).toBe("2001:db8:1::/48");
    expect(addressBucket("203.0.113.5", 48)).toBe("203.0.113.5");

    for (let i = 0; i < 3; i++) await newBox(`2001:db8:77:${(i + 1).toString(16)}::1`);
    expect(await code(call("POST", "/v1/box", { body: { read_hash: await hash(hex(32)) }, ip: "2001:db8:77:abcd::9" }))).toEqual([
      429,
      "rate_limited",
    ]);
    await newBox("2001:db8:78::1");
  });

  it("caps new boxes from everyone together, and boxes alive at once", async () => {
    const census = env.CENSUS.get(env.CENSUS.idFromName("all"));
    const before = await census.count();
    const h = await newBox();
    expect(await census.count()).toBe(before + 1);
    await ok(call("DELETE", `/v1/box/${h.box}`, { key: h.R }), 204);
    expect(await census.count()).toBe(before);

    // a box that can't be made gives its place back, even when making it fails outright
    const failing = await runInDurableObject(census, async (_, state) => state.storage.get<number>("n"));
    const real = env.BOX.get;
    try {
      (env.BOX as { get: unknown }).get = () => ({
        init: () => {
          throw new Error("boom");
        },
      });
      expect(await code(call("POST", "/v1/box", { body: { read_hash: await hash(hex(32)) }, ip: "192.0.2.199" }))).toEqual([500, "internal"]);
    } finally {
      (env.BOX as { get: unknown }).get = real;
    }
    expect(await runInDurableObject(census, async (_, state) => state.storage.get<number>("n"))).toBe(failing);

    // the tests' caps are 100000 (vitest.config.ts): fill them, check, and put them back
    const all = env.LIMITER.get(env.LIMITER.idFromName("box:*"));
    const used = await runInDurableObject(all, (_, state) => state.storage.get<number>("used"));
    await runInDurableObject(all, async (_, state) => {
      await state.storage.put({ start: Date.now(), used: 100000 });
    });
    try {
      expect(await code(call("POST", "/v1/box", { body: { read_hash: await hash(hex(32)) }, ip: "192.0.2.200" }))).toEqual([
        429,
        "rate_limited",
      ]);
    } finally {
      await runInDurableObject(all, async (_, state) => {
        await state.storage.put("used", used ?? 0);
      });
    }

    const n = await census.count();
    await runInDurableObject(census, async (_, state) => {
      await state.storage.put("n", 100000);
    });
    try {
      expect(await code(call("POST", "/v1/box", { body: { read_hash: await hash(hex(32)) }, ip: "192.0.2.201" }))).toEqual([507, "full"]);
    } finally {
      await runInDurableObject(census, async (_, state) => {
        await state.storage.put("n", n);
      });
    }
    await newBox("192.0.2.202");
  });
});
