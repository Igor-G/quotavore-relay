// The Worker in front of the mailboxes. It checks every request's shape, key format, size and box
// signature before it wakes a Durable Object, and remembers refusals that last (a box over its
// quota, an address over its allowance) so it can repeat them without waking anything.

import { Box } from "./box";
import { Budget } from "./budget";
import { Census } from "./census";
import { boxIdFor, powBits, powOk, signedBox } from "./ids";
import { Limiter } from "./limiter";
import { Nameplates, type Side } from "./nameplates";
import {
  KiB,
  LIMITS,
  MINUTE,
  addressBucket,
  b64len,
  b64max,
  bearer,
  count,
  err,
  isBox,
  isKey,
  isMachine,
  isRequest,
  json,
  nameplate,
  rated,
  readJson,
  respond,
  setting,
  sha256hex,
  utcDay,
  type Out,
  type Scope,
} from "./util";

export { Box, Budget, Census, Limiter, Nameplates };

declare global {
  namespace Cloudflare {
    interface Env {
      BOX: DurableObjectNamespace<Box>;
      NAMEPLATES: DurableObjectNamespace<Nameplates>;
      LIMITER: DurableObjectNamespace<Limiter>;
      CENSUS: DurableObjectNamespace<Census>;
      BUDGET: DurableObjectNamespace<Budget>;
      /** signs box IDs (a Worker secret: `wrangler secret put BOX_SECRET`). Without it the relay
       * makes no boxes and answers 404 for every box. */
      BOX_SECRET?: string;
      /** per address, every /v1 request (Workers rate limiting: counted in memory, no storage) */
      RATE?: RateLimit;
      /** per address, nameplate calls on either side */
      PLATE?: RateLimit;
      /** overrides LIMITS.boxesPerHourAll and LIMITS.maxBoxes */
      BOXES_PER_HOUR?: string;
      MAX_BOXES?: string;
      /** overrides LIMITS.powBits */
      POW_BITS?: string;
      /** override LIMITS.budget (the relay's daily ceilings) */
      BUDGET_REQUESTS?: string;
      BUDGET_ROWS_WRITTEN?: string;
      BUDGET_ROWS_READ?: string;
    }
    interface GlobalProps {
      mainModule: typeof import("./index");
    }
  }
}
type Env = Cloudflare.Env;

/** Largest bodies, as JSON text. */
const BODY = {
  small: KiB,
  item: b64max(LIMITS.itemBytes) + 256,
  done: (LIMITS.boxMachines + 1) * (b64max(LIMITS.receiptBytes) + 32) + 256,
  nameplate: b64max(LIMITS.nameplateBytes) + 256,
  enroll: b64max(LIMITS.enrollBytes) + 256,
  enrollReply: b64max(LIMITS.enrollReplyBytes) + 256,
};

// ---- refusals remembered in this isolate (best effort: each Cloudflare location has its own) ----

type Refusal = { until: number; status: number; error?: string };
const refused = new Map<string, Refusal>();
const REFUSED_MAX = 10_000;
/** how long a box that doesn't exist is remembered */
const GONE_MS = MINUTE;

/** A remembered refusal still in force, as a response. */
function recall(k: string): Response | null {
  const r = refused.get(k);
  if (!r) return null;
  if (r.until <= Date.now()) {
    refused.delete(k);
    return null;
  }
  return r.status === 429 ? err(429, r.error, r.until) : err(r.status);
}

function remember(k: string, r: Refusal): void {
  refused.delete(k);
  if (refused.size >= REFUSED_MAX) {
    const now = Date.now();
    for (const [key, v] of refused) if (v.until <= now) refused.delete(key);
    // still full: forget the oldest (a Map iterates in insertion order)
    for (const key of refused.keys()) {
      if (refused.size < REFUSED_MAX) break;
      refused.delete(key);
    }
  }
  refused.set(k, r);
}

/** For tests: forget everything remembered. */
export function forgetRefusals(): void {
  refused.clear();
  worked.clear();
  strangerPass.clear();
}

// ---- a box whose strangers' allowance is spent ----
//
// The box refuses wrong keys itself once its daily allowance for them is used up, but each
// refusal still wakes it, and each key is remembered on its own, so made-up keys would keep
// costing the relay's budget. Once a box has said so (`s:` below), a key this isolate hasn't seen
// work on that box gets through at most once per STRANGER_EVERY_MS; one that has worked passes
// at once. The owner is never locked out: at worst its first call here waits a few seconds.

/** keys that got a box's answer (box:who), so they skip the wait */
const worked = new Map<string, true>();
/** when a key not known to work last got through to each box whose strangers are spent */
const strangerPass = new Map<string, number>();
const STRANGER_EVERY_MS = 10_000;

function keep<V>(m: Map<string, V>, k: string, v: V): void {
  m.delete(k);
  if (m.size >= REFUSED_MAX) for (const key of m.keys()) {
    m.delete(key);
    if (m.size < REFUSED_MAX) break;
  }
  m.set(k, v);
}

/** A 429 for a key not known to work on a box whose strangers are spent, if it must wait. */
function strangerWait(box: string, who: string): Response | null {
  if (worked.has(`${box}:${who}`)) return null;
  const spent = refused.get(`s:${box}`);
  if (!spent || spent.until <= Date.now()) return null;
  const now = Date.now();
  const last = strangerPass.get(box) ?? 0;
  if (now - last < STRANGER_EVERY_MS) return err(429, undefined, last + STRANGER_EVERY_MS);
  keep(strangerPass, box, now);
  return null;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch {
      return json({ error: "internal" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname.split("/").slice(1);
  const m = req.method;
  const ip = req.headers.get("cf-connecting-ip");

  if (url.pathname === "/" && m === "GET") {
    return new Response("Quotavore relay. https://github.com/Igor-G/quotavore-relay\n", {
      headers: { "content-type": "text/plain" },
    });
  }
  if (p[0] !== "v1") return err(404);
  // before anything wakes a Durable Object: a cheap per-address cap on everything
  if (!(await rated(env.RATE, ip))) return err(429);
  if (p.length === 1 && m === "GET") return json({ relay: "quotavore", v: 1, pow: { bits: powBits(env), day: utcDay() } });

  if (p[1] === "box") {
    if (p.length === 2 && m === "POST") return createBox(req, env);
    if (p.length < 3) return err(404);
    if (!isBox(p[2])) return err(400);
    const box = p[2];
    // a box this relay didn't make (or any box, without the secret) doesn't exist: no object wakes
    if (!(await signedBox(env.BOX_SECRET, box))) return err(404);
    const known = recall(`b:${box}`) ?? recall(`x:${box}`);
    if (known) return known;
    const rest = p.slice(3).join("/");
    const stub = () => env.BOX.get(env.BOX.idFromName(box));
    /** Answers a box's result, remembering refusals that last. `who` names the key used. */
    const answer = (o: Out, who: string): Response => {
      note(o, { box: `b:${box}`, key: `k:${box}:${who}`, gone: `x:${box}` });
      if (o.s < 400) keep(worked, `${box}:${who}`, true);
      // a wrong key past the box's allowance for strangers: the allowance is spent for every key
      else if (o.s === 429 && o.scope === "key" && o.until !== undefined) remember(`s:${box}`, { until: o.until, status: 429 });
      return respond(o);
    };
    /** Hands a WebSocket upgrade to the box, with what the Worker checked in `headers` (never the key). */
    const socket = async (req: Request, headers: Record<string, string>, who: string): Promise<Response> => {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return err(400);
      const h = new Headers(req.headers);
      for (const k of ["authorization", "x-read-hash", "x-send-hash", "x-machine"]) h.delete(k);
      for (const [k, v] of Object.entries(headers)) h.set(k, v);
      const res = await stub().fetch(new Request(req.url, { method: "GET", headers: h }));
      if (res.status === 101) {
        keep(worked, `${box}:${who}`, true);
        return res;
      }
      const o: Out = { s: res.status, scope: (res.headers.get("x-scope") as Scope | null) ?? undefined };
      try {
        const b = (await res.json()) as { error?: string; until?: number };
        o.e = b.error;
        o.until = b.until;
      } catch {
        // no body
      }
      return answer(o, who);
    };

    // invites: the hub (read key) sets the invite's key and answers; a machine (invite key) asks
    if (p[3] === "enroll" || (p[3] === "enrollments" && p.length === 4)) return enroll(req, p, stub, answer);

    // calls with the hub's read key
    const hubCall: Record<string, true> = { "DELETE ": true, "GET in": true, "POST collect": true, "POST done": true, "GET ws": true, "POST nameplate": true };
    if (hubCall[`${m} ${rest}`] || (p[3] === "machines" && p.length === 5 && (m === "PUT" || m === "DELETE"))) {
      const key = bearer(req);
      if (!key) return err(401);
      const rh = await sha256hex(key);
      const mine = recall(`k:${box}:${rh}`) ?? strangerWait(box, rh);
      if (mine) return mine;
      switch (`${m} ${rest}`) {
        case "DELETE ":
          return answer(await stub().destroy(rh), rh);
        case "GET in": {
          const after = count(url.searchParams.get("after") ?? "0");
          if (after === null) return err(400);
          return answer(await stub().read(rh, after), rh);
        }
        case "POST done":
          return done(req, rh, stub, answer);
        case "POST collect":
          return collect(req, rh, stub, answer);
        case "GET ws":
          return socket(req, { "x-read-hash": rh }, rh);
        case "POST nameplate": {
          const ok: Out = await stub().nameplate(rh);
          if (ok.s !== 204) return answer(ok, rh);
          const caller = await callerOf(ip);
          const np = env.NAMEPLATES.get(env.NAMEPLATES.idFromName("all"));
          const o = await np.create(box, rh, caller);
          note(o, { caller: `n:${caller}`, plates: "n:*" });
          return respond(o);
        }
      }
      // machines/{id}
      if (!isMachine(p[4])) return err(400);
      if (m === "DELETE") return answer(await stub().deleteMachine(rh, p[4]), rh);
      const body = await readJson(req, BODY.small);
      if ("s" in body) return err(body.s);
      if (!isKey(body.v.send_hash)) return err(400);
      return answer(await stub().putMachine(rh, p[4], body.v.send_hash), rh);
    }

    // calls with a machine's send key
    const sendCall = `${m} ${rest}`;
    if (sendCall === "POST in" || sendCall === "GET receipts" || sendCall === "POST receipts/ack" || sendCall === "GET live") {
      const key = bearer(req);
      const machine = req.headers.get("x-machine");
      if (!key || machine === null) return err(401);
      if (!isMachine(machine)) return err(400);
      const sh = await sha256hex(key);
      const who = `${machine}:${sh}`;
      const mine = recall(`k:${box}:${who}`) ?? strangerWait(box, who);
      if (mine) return mine;
      if (sendCall === "GET receipts") return answer(await stub().receipts(machine, sh), who);
      // the machine's own WebSocket: batches go over it to the hub while the hub is there
      if (sendCall === "GET live") return socket(req, { "x-send-hash": sh, "x-machine": machine }, who);
      if (sendCall === "POST receipts/ack") {
        const body = await readJson(req, BODY.small);
        if ("s" in body) return err(body.s);
        const upto = count(body.v.upto);
        if (upto === null) return err(400);
        return answer(await stub().ack(machine, sh, upto), who);
      }
      const body = await readJson(req, BODY.item);
      if ("s" in body) return err(body.s);
      const size = b64len(body.v.data);
      if (size === null) return err(400);
      if (size > LIMITS.itemBytes) return err(413);
      return answer(await stub().send(machine, sh, body.v.data as string, size), who);
    }
    return err(404);
  }

  if (p[1] === "nameplate" && p.length >= 3) {
    const n = nameplate(p[2]);
    if (n === null) return err(400);
    const isDelete = p.length === 3 && m === "DELETE";
    if (!isDelete && (p.length !== 4 || (p[3] !== "hub" && p[3] !== "joiner") || (m !== "GET" && m !== "POST"))) return err(404);
    const caller = await callerOf(ip);
    const known = recall(`n:${caller}`) ?? recall("n:*");
    if (known) return known;
    const side = (isDelete ? "hub" : p[3]) as Side;
    let rh: string | null = null;
    if (side === "hub") {
      const key = bearer(req);
      if (!key) return err(401);
      rh = await sha256hex(key);
    }
    // a joiner may name itself with a random X-Joiner (one per attempt); older clients don't
    const joiner = side === "joiner" ? req.headers.get("x-joiner") : null;
    if (joiner !== null && !isMachine(joiner)) return err(400);
    // limited per address on both sides, so nameplates can't be scanned: a joiner needs no key,
    // and a made-up hub key gets the same answer as a nameplate that doesn't exist
    if (!(await rated(env.PLATE, ip))) return err(429);
    const np = env.NAMEPLATES.get(env.NAMEPLATES.idFromName("all"));
    const answer = (o: Out) => {
      note(o, { caller: `n:${caller}`, plates: "n:*" });
      return respond(o);
    };
    if (isDelete) return answer(await np.remove(n, rh!, caller));
    if (m === "GET") {
      const after = count(url.searchParams.get("after") ?? "0");
      if (after === null) return err(400);
      return answer(await np.read(n, side, rh, after, caller, joiner));
    }
    const body = await readJson(req, BODY.nameplate);
    if ("s" in body) return err(body.s);
    const size = b64len(body.v.data);
    if (size === null) return err(400);
    if (size > LIMITS.nameplateBytes) return err(413);
    // the hub may address one joiner (the tag it saw as `from`)
    const to = side === "hub" && body.v.to !== undefined ? body.v.to : null;
    if (to !== null && !isMachine(to)) return err(400);
    return answer(await np.post(n, side, rh, body.v.data as string, caller, joiner, to));
  }

  return err(404);
}

/** Remembers a refusal under the key its scope names, if it has one. */
function note(o: Out, keys: Partial<Record<Scope, string>>): void {
  if (!o.scope) return;
  const k = keys[o.scope];
  if (!k) return;
  if (o.s === 429 && o.until !== undefined) remember(k, { until: o.until, status: 429, error: o.e });
  else if (o.s === 404 && o.scope === "gone") remember(k, { until: Date.now() + GONE_MS, status: 404 });
}

/** A calling address (IPv4, or IPv6 /48), hashed before it names anything. */
function callerOf(ip: string | null): Promise<string> {
  return sha256hex(`caller:${addressBucket(ip, 48)}`);
}

async function createBox(req: Request, env: Env): Promise<Response> {
  const body = await readJson(req, BODY.small);
  if ("s" in body) return err(body.s);
  if (!isKey(body.v.read_hash)) return err(400);
  const secret = env.BOX_SECRET;
  // without the secret, box IDs can't be signed: refuse rather than run unprotected
  if (!secret) return err(503);
  // the proof of work first: it needs no storage, and nothing below runs without it
  const bits = powBits(env);
  if (!(await powOk(body.v.read_hash, body.v.day, body.v.nonce, bits))) {
    return json({ error: "pow", bits, day: utcDay() }, 403);
  }
  const bucket = addressBucket(req.headers.get("cf-connecting-ip"), 48);
  const known = recall(`c:${bucket}`) ?? recall("c:*");
  if (known) return known;
  // one read hash, one box: the same proof again finds it taken
  const box = await boxIdFor(secret, body.v.read_hash);
  const stub = env.BOX.get(env.BOX.idFromName(box));
  if (await stub.isTaken()) return err(409);
  // a main machine makes one box; a few a day per address leaves room to start over
  const mine = await env.LIMITER.get(env.LIMITER.idFromName(await sha256hex(`boxday:${bucket}`))).hit(LIMITS.boxesPerDay, LIMITS.dayMs);
  if (mine) {
    remember(`c:${bucket}`, { until: mine, status: 429 });
    return err(429, undefined, mine);
  }
  // and from everyone together, so changing addresses doesn't help
  const all = setting(env.BOXES_PER_HOUR, LIMITS.boxesPerHourAll);
  const ours = await env.LIMITER.get(env.LIMITER.idFromName("box:*")).hit(all, LIMITS.hourMs);
  if (ours) {
    remember("c:*", { until: ours, status: 429 });
    return err(429, undefined, ours);
  }
  const census = env.CENSUS.get(env.CENSUS.idFromName("all"));
  if (!(await census.reserve(setting(env.MAX_BOXES, LIMITS.maxBoxes)))) return err(507);
  try {
    const o: Out = await stub.init(body.v.read_hash);
    if (o.s === 201) {
      refused.delete(`x:${box}`);
      return json({ box }, 201);
    }
    await census.release();
    return respond(o);
  } catch {
    // the place is given back either way
  }
  await census.release();
  return json({ error: "internal" }, 500);
}

type Answer = (o: Out, who: string) => Response;

/** Requests from machines holding the hub's invite, and the hub's answers. */
async function enroll(req: Request, p: string[], stub: () => DurableObjectStub<Box>, answer: Answer): Promise<Response> {
  const m = req.method;
  const key = bearer(req);
  if (!key) return err(401);
  const h = await sha256hex(key);
  const mine = recall(`k:${p[2]}:${h}`) ?? strangerWait(p[2], h);
  if (mine) return mine;
  // the hub's calls
  if (p[3] === "enrollments") return m === "GET" ? answer(await stub().enrollments(h), h) : err(404);
  if (p.length === 4 && (m === "PUT" || m === "DELETE")) {
    if (m === "DELETE") return answer(await stub().setEnroll(h, null), h);
    const body = await readJson(req, BODY.small);
    if ("s" in body) return err(body.s);
    if (!isKey(body.v.enroll_hash)) return err(400);
    return answer(await stub().setEnroll(h, body.v.enroll_hash), h);
  }
  if (p.length === 6 && p[5] === "reply" && m === "POST") {
    if (!isRequest(p[4])) return err(400);
    const body = await readJson(req, BODY.enrollReply);
    if ("s" in body) return err(body.s);
    const size = b64len(body.v.data);
    if (size === null) return err(400);
    if (size > LIMITS.enrollReplyBytes) return err(413);
    return answer(await stub().enrollReply(h, p[4], body.v.data as string), h);
  }
  // a machine's calls
  if (p.length === 5 && m === "GET") {
    if (!isRequest(p[4])) return err(400);
    return answer(await stub().enrollAnswer(h, p[4]), h);
  }
  if (p.length === 4 && m === "POST") {
    const body = await readJson(req, BODY.enroll);
    if ("s" in body) return err(body.s);
    if (!isRequest(body.v.id)) return err(400);
    const size = b64len(body.v.data);
    if (size === null) return err(400);
    if (size > LIMITS.enrollBytes) return err(413);
    // no per-address limit: it would write before the key is checked. The box caps requests
    // itself, after checking the invite key, so without the key nothing is written.
    return answer(await stub().enroll(h, body.v.id, body.v.data as string), h);
  }
  return err(404);
}

async function done(req: Request, rh: string, stub: () => DurableObjectStub<Box>, answer: Answer): Promise<Response> {
  const body = await readJson(req, BODY.done);
  if ("s" in body) return err(body.s);
  const c = confirmation(body.v);
  if (typeof c === "number") return err(c);
  return answer(await stub().done(rh, c.upto, c.receipts), rh);
}

/** `POST /collect`: confirm the last collection (optional) and collect what waits after `after`. */
async function collect(req: Request, rh: string, stub: () => DurableObjectStub<Box>, answer: Answer): Promise<Response> {
  const body = await readJson(req, BODY.done);
  if ("s" in body) return err(body.s);
  const after = count(body.v.after ?? 0);
  if (after === null) return err(400);
  const c = confirmation({ upto: body.v.upto ?? 0, receipts: body.v.receipts });
  if (typeof c === "number") return err(c);
  return answer(await stub().collect(rh, after, c.upto, c.receipts), rh);
}

/** `upto` and the receipts by machine, checked; or the status to refuse them with. */
function confirmation(v: Record<string, unknown>): { upto: number; receipts: Record<string, string> } | number {
  const upto = count(v.upto);
  const r = v.receipts ?? {};
  if (upto === null || typeof r !== "object" || r === null || Array.isArray(r)) return 400;
  const receipts: Record<string, string> = {};
  const entries = Object.entries(r);
  if (entries.length > LIMITS.boxMachines) return 400;
  for (const [machine, data] of entries) {
    if (!isMachine(machine)) return 400;
    const size = b64len(data);
    if (size === null) return 400;
    if (size > LIMITS.receiptBytes) return 413;
    receipts[machine] = data as string;
  }
  return { upto, receipts };
}
