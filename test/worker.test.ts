import { describe, expect, it } from "vitest";
import { addMachine, call, code, hash, hex, newBox, ok } from "./helpers";

describe("front door", () => {
  it("says what it is", async () => {
    expect(await ok(call("GET", "/v1"), 200)).toEqual({ relay: "tokenhog", v: 1 });
    const res = await call("GET", "/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Tokenhog relay");
  });

  it("creates boxes with random IDs, ten an hour per address", async () => {
    const a = await newBox("203.0.113.5");
    const b = await newBox("203.0.113.5");
    expect(a.box).toMatch(/^[0-9a-f]{32}$/);
    expect(a.box).not.toBe(b.box);
    for (let i = 0; i < 8; i++) await newBox("203.0.113.5");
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
    for (let i = 0; i < 10; i++) await newBox("203.0.113.9");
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
    expect(await code(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, raw: "{not json" }))).toEqual([400, "bad_request"]);
    expect(await code(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, raw: "[]" }))).toEqual([400, "bad_request"]);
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
    expect(await code(call("POST", `/v1/box/${h.box}/in`, { key: m.S, machine: m.mid, raw: big }))).toEqual([413, "too_large"]);

    // no content-length: a stream that keeps going
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent > 4 * 1024 * 1024) return c.close();
        sent += 64 * 1024;
        c.enqueue(new Uint8Array(64 * 1024).fill(32));
      },
    });
    const res = await call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, raw: stream, headers: {} });
    expect(res.status).toBe(413);
  });
});
