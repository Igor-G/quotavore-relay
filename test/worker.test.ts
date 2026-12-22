import { env } from "cloudflare:workers";
import { listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { addressBucket, rateKey, rated } from "../src/util";
import { addMachine, boxIdOf, call, code, hash, hex, newBox, ok, proof, randomIp, roomInMinute } from "./helpers";

const today = () => Math.floor(Date.now() / 86_400_000);

describe("front door", () => {
  it("says what it is", async () => {
    expect(await ok(call("GET", "/v1"), 200)).toEqual({ relay: "quotavore", v: 1, pow: { bits: 8, day: today() } });
    const res = await call("GET", "/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Quotavore relay");
  });

  it("creates boxes with signed IDs from the read hash, three a day per address", async () => {
    const a = await newBox("203.0.113.5");
    const b = await newBox("203.0.113.5");
    expect(a.box).toMatch(/^[0-9a-f]{32}$/);
    expect(a.box).not.toBe(b.box);
    expect(a.box).toBe(await boxIdOf(await hash(a.R)));
    await newBox("203.0.113.5");
    const res = await call("POST", "/v1/box", { body: await proof(await hash(hex(32))), ip: "203.0.113.5" });
    expect(res.headers.get("retry-after")).toMatch(/^[0-9]+$/);
    const body = await res.json<{ error: string; until: number }>();
    expect([res.status, body.error]).toEqual([429, "rate_limited"]);
    expect(body.until).toBeGreaterThan(Date.now());
    await newBox("203.0.113.6");
  });

  it("needs a proof of work, checked before anything else is asked", async () => {
    const rh = await hash(hex(32));
    const ip = "203.0.113.40";
    const pow = [403, "pow"];
    const tries = [
      { read_hash: rh },
      { read_hash: rh, day: today() },
      { ...(await proof(rh)), day: today() - 2 },
      { ...(await proof(rh)), day: today() + 1 },
      { ...(await proof(rh)), day: String(today()) },
      await proof(rh, 8, today(), true),
      { ...(await proof(rh)), nonce: "" },
      { ...(await proof(rh)), nonce: "A" },
      { ...(await proof(rh)), nonce: "0".repeat(33) },
      { ...(await proof(rh)), nonce: 5 },
    ];
    for (const body of tries) {
      const res = await call("POST", "/v1/box", { body, ip });
      const b = await res.json<{ error: string; bits: number; day: number }>();
      expect([res.status, b.error]).toEqual(pow);
      expect(b).toEqual({ error: "pow", bits: 8, day: today() });
    }
    // none of them touched the address's allowance or made an object
    const ids = (await listDurableObjectIds(env.BOX)).map((i) => i.toString());
    expect(ids).not.toContain(env.BOX.idFromName(await boxIdOf(rh)).toString());
    // yesterday's proof still works; the same read hash again is taken (409), even with a new proof
    const { box } = await ok<{ box: string }>(call("POST", "/v1/box", { body: await proof(rh, 8, today() - 1), ip }), 201);
    expect(box).toBe(await boxIdOf(rh));
    expect(await code(call("POST", "/v1/box", { body: await proof(rh), ip }))).toEqual([409, "conflict"]);
    expect(await code(call("POST", "/v1/box", { body: await proof(rh), ip: randomIp() }))).toEqual([409, "conflict"]);
    // the replays didn't spend the address's allowance: two more boxes
    await newBox(ip);
    await newBox(ip);
  });

  it("answers 404 for a box it didn't sign, without waking any object", async () => {
    const real = await newBox();
    const forged = [hex(16), real.box.slice(0, 24) + hex(4), hex(12) + real.box.slice(24)];
    for (const box of forged) {
      if (box === real.box) continue;
      expect(await code(call("GET", `/v1/box/${box}/in`, { key: real.R }))).toEqual([404, "not_found"]);
      expect(await code(call("GET", `/v1/box/${box}/receipts`, { key: hex(32), machine: hex(8) }))).toEqual([404, "not_found"]);
      expect(await code(call("POST", `/v1/box/${box}/nameplate`, { key: real.R }))).toEqual([404, "not_found"]);
      expect(await code(call("GET", `/v1/box/${box}/ws`, { key: real.R, headers: { upgrade: "websocket" } }))).toEqual([404, "not_found"]);
    }
    const ids = new Set((await listDurableObjectIds(env.BOX)).map((i) => i.toString()));
    for (const box of forged) expect(ids.has(env.BOX.idFromName(box).toString())).toBe(false);
    expect(ids.has(env.BOX.idFromName(real.box).toString())).toBe(true);
  });

  it("without BOX_SECRET makes no boxes and answers 404 for every box", async () => {
    const h = await newBox();
    const secret = env.BOX_SECRET;
    try {
      delete (env as { BOX_SECRET?: string }).BOX_SECRET;
      expect(await code(call("GET", `/v1/box/${h.box}/in`, { key: h.R }))).toEqual([404, "not_found"]);
      expect(await code(call("POST", "/v1/box", { body: await proof(await hash(hex(32))), ip: randomIp() }))).toEqual([503, "unavailable"]);
    } finally {
      (env as { BOX_SECRET?: string }).BOX_SECRET = secret;
    }
    await ok(call("GET", `/v1/box/${h.box}/in`, { key: h.R }), 200);
  });

  it("rejects a malformed read hash without spending the allowance", async () => {
    for (const read_hash of [undefined, "", "abc", hex(32).toUpperCase(), hex(31), 5]) {
      expect(await code(call("POST", "/v1/box", { body: { read_hash, day: today(), nonce: "0" }, ip: "203.0.113.9" }))).toEqual([400, "bad_request"]);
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
    expect(await code(call("POST", "/v1/box", { raw: JSON.stringify(await proof(await hash(hex(32)))), headers: { "content-type": "text/plain" } }))).toEqual([
      415,
      "json_only",
    ]);
  });

  it("counts IPv6 callers by their /48", async () => {
    expect(addressBucket("203.0.113.5")).toBe("203.0.113.5");
    expect(addressBucket(null)).toBe("unknown");
    expect(addressBucket("::ffff:203.0.113.5")).toBe("203.0.113.5");
    const same = ["2001:db8:1:2::1", "2001:0db8:0001:0002:ffff:ffff:ffff:ffff", "2001:DB8:1:2:3::", "2001:db8:1:ffff:0:0:0:9"];
    expect(new Set(same.map((ip) => addressBucket(ip)))).toEqual(new Set(["2001:db8:1::/48"]));
    expect(addressBucket("2001:db8:2:3::1")).toBe("2001:db8:2::/48");
    expect(addressBucket("2001:db8::1")).toBe("2001:db8:0::/48");
    expect(addressBucket("::1")).toBe("0:0:0::/48");
    expect(addressBucket("2001:db8:1:2::1", 64)).toBe("2001:db8:1:2::/64");

    for (let i = 0; i < 3; i++) await newBox(`2001:db8:77:${(i + 1).toString(16)}::1`);
    expect(await code(call("POST", "/v1/box", { body: await proof(await hash(hex(32))), ip: "2001:db8:77:abcd::9" }))).toEqual([
      429,
      "rate_limited",
    ]);
    await newBox("2001:db8:78::1");
  });

  it("rate-limits every call per IPv4 address or IPv6 /48, 120 a minute", async () => {
    expect(await rateKey("2001:db8:99:1::1")).toBe(await rateKey("2001:db8:99:ffff::2"));
    expect(await rateKey("2001:db8:99:1::1")).not.toBe(await rateKey("2001:db8:9a:1::1"));
    expect(await rateKey("198.51.100.1")).not.toBe(await rateKey("198.51.100.2"));
    // RATE_TEST is RATE as wrangler.toml sets it (vitest.config.ts)
    const rl = (env as unknown as { RATE_TEST: RateLimit }).RATE_TEST;
    await roomInMinute();
    for (let i = 0; i < 120; i++) expect(await rated(rl, `2001:db8:99:${(i % 65535).toString(16)}::1`)).toBe(true);
    expect(await rated(rl, "2001:db8:99:abcd::77")).toBe(false);
    expect(await rated(rl, "2001:db8:9a::1")).toBe(true);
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
        isTaken: async () => false,
        init: () => {
          throw new Error("boom");
        },
      });
      expect(await code(call("POST", "/v1/box", { body: await proof(await hash(hex(32))), ip: "192.0.2.199" }))).toEqual([500, "internal"]);
    } finally {
      (env.BOX as { get: unknown }).get = real;
    }
    expect(await runInDurableObject(census, async (_, state) => state.storage.get<number>("n"))).toBe(failing);

    // the tests' caps are 100000 (vitest.config.ts): fill them, check, and put them back
    const all = env.LIMITER.get(env.LIMITER.idFromName("box:*"));
    // one stored key per limiter
    const w = await runInDurableObject(all, async (lim, state) => {
      expect(await state.storage.list()).toSatisfy((m: Map<string, unknown>) => [...m.keys()].join() === "w");
      return (lim as unknown as { w: [number, number] }).w;
    });
    await runInDurableObject(all, async (lim) => {
      (lim as unknown as { w: [number, number] }).w = [Date.now(), 100000];
    });
    try {
      expect(await code(call("POST", "/v1/box", { body: await proof(await hash(hex(32))), ip: "192.0.2.200" }))).toEqual([
        429,
        "rate_limited",
      ]);
    } finally {
      await runInDurableObject(all, async (lim) => {
        (lim as unknown as { w: [number, number] }).w = w;
      });
      // the Worker remembered the refusal: forget it
      (await import("../src/index")).forgetRefusals();
    }

    const n = await census.count();
    await runInDurableObject(census, async (_, state) => {
      await state.storage.put("n", 100000);
    });
    try {
      expect(await code(call("POST", "/v1/box", { body: await proof(await hash(hex(32))), ip: "192.0.2.201" }))).toEqual([507, "full"]);
    } finally {
      await runInDurableObject(census, async (_, state) => {
        await state.storage.put("n", n);
      });
    }
    await newBox("192.0.2.202");
  });
});
