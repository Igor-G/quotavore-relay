import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LIMITS } from "../src/util";
import { blob, boxStub, call, code, hash, hex, newBox, ok } from "./helpers";

type Waiting = { items: { id: string; data: string }[] };

async function invite(h: { box: string; R: string }): Promise<string> {
  const E = hex(32);
  await ok(call("PUT", `/v1/box/${h.box}/enroll`, { key: h.R, body: { enroll_hash: await hash(E) } }), 204);
  return E;
}

const ask = (box: string, E: string, id: string, data = blob(100), ip?: string) =>
  call("POST", `/v1/box/${box}/enroll`, { key: E, body: { id, data }, ip });

describe("invites", () => {
  it("carries a request to the hub and its answer back", async () => {
    const h = await newBox();
    const E = await invite(h);
    const id = hex(16);
    await ok(ask(h.box, E, id, blob(64)), 201);

    // nothing yet
    expect(await ok(call("GET", `/v1/box/${h.box}/enroll/${id}`, { key: E }), 200)).toEqual({ reply: null });
    const w = await ok<Waiting>(call("GET", `/v1/box/${h.box}/enrollments`, { key: h.R }), 200);
    expect(w.items).toEqual([{ id, data: blob(64) }]);

    await ok(call("POST", `/v1/box/${h.box}/enroll/${id}/reply`, { key: h.R, body: { data: blob(32) } }), 204);
    expect(await ok(call("GET", `/v1/box/${h.box}/enroll/${id}`, { key: E }), 200)).toEqual({ reply: blob(32) });
    // answered once; no longer waiting
    expect(await code(call("POST", `/v1/box/${h.box}/enroll/${id}/reply`, { key: h.R, body: { data: blob(8) } }))).toEqual([409, "conflict"]);
    expect((await ok<Waiting>(call("GET", `/v1/box/${h.box}/enrollments`, { key: h.R }), 200)).items).toEqual([]);
  });

  it("checks keys: the invite key to ask, the read key to list and answer", async () => {
    const h = await newBox();
    const other = await newBox();
    const E = await invite(h);
    const E2 = await invite(other);
    const id = hex(16);

    // a box without an invite takes no requests
    const bare = await newBox();
    expect(await code(ask(bare.box, E, hex(16)))).toEqual([401, "unauthorized"]);
    // wrong invite, another box's invite, the read key, no key
    expect(await code(ask(h.box, hex(32), id))).toEqual([401, "unauthorized"]);
    expect(await code(ask(h.box, E2, id))).toEqual([401, "unauthorized"]);
    expect(await code(ask(h.box, h.R, id))).toEqual([401, "unauthorized"]);
    expect(await code(call("POST", `/v1/box/${h.box}/enroll`, { body: { id, data: blob(1) } }))).toEqual([401, "unauthorized"]);
    // a box that doesn't exist
    expect(await code(ask(hex(16), E, id))).toEqual([404, "not_found"]);

    await ok(ask(h.box, E, id), 201);
    // only the hub lists and answers; the invite can't
    expect(await code(call("GET", `/v1/box/${h.box}/enrollments`, { key: E }))).toEqual([401, "unauthorized"]);
    expect(await code(call("POST", `/v1/box/${h.box}/enroll/${id}/reply`, { key: E, body: { data: blob(8) } }))).toEqual([401, "unauthorized"]);
    expect(await code(call("PUT", `/v1/box/${h.box}/enroll`, { key: E, body: { enroll_hash: await hash(hex(32)) } }))).toEqual([401, "unauthorized"]);
    expect(await code(call("DELETE", `/v1/box/${h.box}/enroll`, { key: E }))).toEqual([401, "unauthorized"]);
    // the hub's key doesn't read answers (it has no reason to), another box's hub can't list
    expect(await code(call("GET", `/v1/box/${h.box}/enroll/${id}`, { key: h.R }))).toEqual([401, "unauthorized"]);
    expect(await code(call("GET", `/v1/box/${h.box}/enrollments`, { key: other.R }))).toEqual([401, "unauthorized"]);
    // the same ID twice, an unknown ID
    expect(await code(ask(h.box, E, id))).toEqual([409, "conflict"]);
    expect(await code(call("GET", `/v1/box/${h.box}/enroll/${hex(16)}`, { key: E }))).toEqual([404, "not_found"]);
  });

  it("rejects bad shapes and sizes", async () => {
    const h = await newBox();
    const E = await invite(h);
    expect(await code(ask(h.box, E, "short"))).toEqual([400, "bad_request"]);
    expect(await code(ask(h.box, E, hex(16).toUpperCase()))).toEqual([400, "bad_request"]);
    expect(await code(call("POST", `/v1/box/${h.box}/enroll`, { key: E, body: { id: hex(16), data: "not base64!" } }))).toEqual([400, "bad_request"]);
    expect(await code(ask(h.box, E, hex(16), blob(4 * 1024 + 1)))).toEqual([413, "too_large"]);
    await ok(ask(h.box, E, hex(16), blob(4 * 1024)), 201);
    expect(await code(call("PUT", `/v1/box/${h.box}/enroll`, { key: h.R, body: { enroll_hash: "x" } }))).toEqual([400, "bad_request"]);
    const id = hex(16);
    await ok(ask(h.box, E, id), 201);
    expect(await code(call("POST", `/v1/box/${h.box}/enroll/${id}/reply`, { key: h.R, body: { data: blob(16 * 1024 + 1) } }))).toEqual([413, "too_large"]);
    expect(await code(call("POST", `/v1/box/${h.box}/enroll/nope/reply`, { key: h.R, body: { data: blob(1) } }))).toEqual([400, "bad_request"]);
    expect(await code(call("PATCH", `/v1/box/${h.box}/enroll`, { key: E }))).toEqual([404, "not_found"]);
  });

  it("holds 8 waiting requests and 16 in all per box (they're kept an hour)", async () => {
    const h = await newBox();
    const E = await invite(h);
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      ids.push(hex(16));
      await ok(ask(h.box, E, ids[i], blob(10)), 201);
    }
    expect(await code(ask(h.box, E, hex(16), blob(10)))).toEqual([507, "full"]);
    // answering frees a waiting slot, but answered ones still count toward the 16
    for (const id of ids) await ok(call("POST", `/v1/box/${h.box}/enroll/${id}/reply`, { key: h.R, body: { data: blob(1) } }), 204);
    for (let i = 0; i < 8; i++) await ok(ask(h.box, E, hex(16), blob(10)), 201);
    expect(await code(ask(h.box, E, hex(16), blob(10)))).toEqual([507, "full"]);
  });

  it("writes nothing for a caller without the invite key", async () => {
    const h = await newBox();
    await invite(h);
    for (let i = 0; i < 30; i++) expect(await code(ask(h.box, hex(32), hex(16)))).toEqual([401, "unauthorized"]);
    await runInDurableObject(boxStub(h.box), async (_i, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM enrolls").one().n).toBe(0);
    });
  });

  it("keeps each key to one role", async () => {
    const h = await newBox();
    const S = hex(32);
    await ok(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, body: { send_hash: await hash(S) } }), 204);
    // an invite key that is the read key or a send key
    expect(await code(call("PUT", `/v1/box/${h.box}/enroll`, { key: h.R, body: { enroll_hash: await hash(h.R) } }))).toEqual([409, "conflict"]);
    expect(await code(call("PUT", `/v1/box/${h.box}/enroll`, { key: h.R, body: { enroll_hash: await hash(S) } }))).toEqual([409, "conflict"]);
    // a send key that is the read key, the invite key, or another machine's
    const E = await invite(h);
    for (const k of [h.R, E, S]) {
      expect(await code(call("PUT", `/v1/box/${h.box}/machines/${hex(8)}`, { key: h.R, body: { send_hash: await hash(k) } }))).toEqual([409, "conflict"]);
    }
  });

  it("a new invite replaces the old one; removing it drops waiting requests", async () => {
    const h = await newBox();
    const E = await invite(h);
    const id = hex(16);
    await ok(ask(h.box, E, id), 201);
    // setting the same invite again keeps its requests
    await ok(call("PUT", `/v1/box/${h.box}/enroll`, { key: h.R, body: { enroll_hash: await hash(E) } }), 204);
    expect((await ok<Waiting>(call("GET", `/v1/box/${h.box}/enrollments`, { key: h.R }), 200)).items.length).toBe(1);
    const E2 = await invite(h);
    expect(await code(ask(h.box, E, hex(16)))).toEqual([401, "unauthorized"]);
    // a new one drops the old one's requests
    expect((await ok<Waiting>(call("GET", `/v1/box/${h.box}/enrollments`, { key: h.R }), 200)).items).toEqual([]);
    await ok(ask(h.box, E2, hex(16)), 201);
    await ok(call("DELETE", `/v1/box/${h.box}/enroll`, { key: h.R }), 204);
    expect(await code(ask(h.box, E2, hex(16)))).toEqual([401, "unauthorized"]);
    expect((await ok<Waiting>(call("GET", `/v1/box/${h.box}/enrollments`, { key: h.R }), 200)).items).toEqual([]);
  });

  it("forgets requests and answers after an hour", async () => {
    const h = await newBox();
    const E = await invite(h);
    const id = hex(16);
    await ok(ask(h.box, E, id), 201);
    await runInDurableObject(boxStub(h.box), async (_i, state) => {
      state.storage.sql.exec("UPDATE enrolls SET ts = ts - ?", LIMITS.enrollMs + 1);
    });
    expect(await code(call("GET", `/v1/box/${h.box}/enroll/${id}`, { key: E }))).toEqual([404, "not_found"]);
    expect((await ok<Waiting>(call("GET", `/v1/box/${h.box}/enrollments`, { key: h.R }), 200)).items).toEqual([]);
  });

  it("wakes up within the hour to delete requests in a box nobody calls", async () => {
    const h = await newBox();
    const E = await invite(h);
    await ok(ask(h.box, E, hex(16)), 201);
    await runInDurableObject(boxStub(h.box), async (_i, state) => {
      const at = await state.storage.getAlarm();
      expect(at).not.toBeNull();
      expect(at! - Date.now()).toBeLessThanOrEqual(LIMITS.enrollMs + 61_000);
      state.storage.sql.exec("UPDATE enrolls SET ts = ts - ?", LIMITS.enrollMs + 1);
    });
    await runDurableObjectAlarm(boxStub(h.box));
    await runInDurableObject(boxStub(h.box), async (_i, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM enrolls").one().n).toBe(0);
    });
  });

  it("works in a box made before invites existed", async () => {
    const h = await newBox();
    await runInDurableObject(boxStub(h.box), async (_i, state) => {
      state.storage.sql.exec("DROP TABLE enrolls");
    });
    const E = await invite(h);
    await ok(ask(h.box, E, hex(16)), 201);
  });
});
