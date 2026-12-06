// The Worker in front of the mailboxes. It checks every request's shape, key format and size
// before it wakes a Durable Object, so malformed or oversized requests cost almost nothing.

import { Box } from "./box";
import { Census } from "./census";
import { Limiter } from "./limiter";
import { Nameplates, type Side } from "./nameplates";
import {
  KiB,
  LIMITS,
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
  randomHex,
  readJson,
  respond,
  sha256hex,
  type Out,
} from "./util";

export { Box, Census, Limiter, Nameplates };

declare global {
  namespace Cloudflare {
    interface Env {
      BOX: DurableObjectNamespace<Box>;
      NAMEPLATES: DurableObjectNamespace<Nameplates>;
      LIMITER: DurableObjectNamespace<Limiter>;
      CENSUS: DurableObjectNamespace<Census>;
      /** per address, every /v1 request (Workers rate limiting: counted in memory, no storage) */
      RATE?: RateLimit;
      /** per address, a joiner's nameplate calls (they need no key) */
      PLATE?: RateLimit;
      /** overrides LIMITS.boxesPerHourAll and LIMITS.maxBoxes */
      BOXES_PER_HOUR?: string;
      MAX_BOXES?: string;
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

  if (url.pathname === "/" && m === "GET") {
    return new Response("Tokenhog relay. https://github.com/Igor-G/tokenhog-relay\n", {
      headers: { "content-type": "text/plain" },
    });
  }
  if (p[0] !== "v1") return err(404);
  // before anything wakes a Durable Object: a cheap per-address cap on everything
  if (!(await rated(env.RATE, req))) return err(429);
  if (p.length === 1 && m === "GET") return json({ relay: "tokenhog", v: 1 });

  if (p[1] === "box") {
    if (p.length === 2 && m === "POST") return createBox(req, env);
    if (p.length < 3) return err(404);
    if (!isBox(p[2])) return err(400);
    const box = p[2];
    const rest = p.slice(3).join("/");
    const stub = () => env.BOX.get(env.BOX.idFromName(box));

    // invites: the hub (read key) sets the invite's key and answers; a machine (invite key) asks
    if (p[3] === "enroll" || (p[3] === "enrollments" && p.length === 4)) return enroll(req, env, p, stub);

    // calls with the hub's read key
    const hubCall: Record<string, true> = { "DELETE ": true, "GET in": true, "POST done": true, "GET ws": true, "POST nameplate": true };
    if (hubCall[`${m} ${rest}`] || (p[3] === "machines" && p.length === 5 && (m === "PUT" || m === "DELETE"))) {
      const key = bearer(req);
      if (!key) return err(401);
      const rh = await sha256hex(key);
      switch (`${m} ${rest}`) {
        case "DELETE ":
          return respond(await stub().destroy(rh));
        case "GET in": {
          const after = count(url.searchParams.get("after") ?? "0");
          if (after === null) return err(400);
          return respond(await stub().read(rh, after));
        }
        case "POST done":
          return done(req, rh, stub);
        case "GET ws": {
          if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return err(400);
          const headers = new Headers(req.headers);
          headers.set("x-read-hash", rh);
          headers.delete("authorization");
          return stub().fetch(new Request(req.url, { method: "GET", headers }));
        }
        case "POST nameplate": {
          const ok: Out = await stub().hub(rh);
          if (ok.s !== 204) return respond(ok);
          const np = env.NAMEPLATES.get(env.NAMEPLATES.idFromName("all"));
          return respond(await np.create(box, rh));
        }
      }
      // machines/{id}
      if (!isMachine(p[4])) return err(400);
      if (m === "DELETE") return respond(await stub().deleteMachine(rh, p[4]));
      const body = await readJson(req, BODY.small);
      if ("s" in body) return err(body.s);
      if (!isKey(body.v.send_hash)) return err(400);
      return respond(await stub().putMachine(rh, p[4], body.v.send_hash));
    }

    // calls with a machine's send key
    const sendCall = `${m} ${rest}`;
    if (sendCall === "POST in" || sendCall === "GET receipts" || sendCall === "POST receipts/ack") {
      const key = bearer(req);
      const machine = req.headers.get("x-machine");
      if (!key || machine === null) return err(401);
      if (!isMachine(machine)) return err(400);
      const sh = await sha256hex(key);
      if (sendCall === "GET receipts") return respond(await stub().receipts(machine, sh));
      if (sendCall === "POST receipts/ack") {
        const body = await readJson(req, BODY.small);
        if ("s" in body) return err(body.s);
        const upto = count(body.v.upto);
        if (upto === null) return err(400);
        return respond(await stub().ack(machine, sh, upto));
      }
      const body = await readJson(req, BODY.item);
      if ("s" in body) return err(body.s);
      const size = b64len(body.v.data);
      if (size === null) return err(400);
      if (size > LIMITS.itemBytes) return err(413);
      return respond(await stub().send(machine, sh, body.v.data as string, size));
    }
    return err(404);
  }

  if (p[1] === "nameplate" && p.length >= 3) {
    const n = nameplate(p[2]);
    if (n === null) return err(400);
    const np = env.NAMEPLATES.get(env.NAMEPLATES.idFromName("all"));
    if (p.length === 3 && m === "DELETE") {
      const key = bearer(req);
      if (!key) return err(401);
      return respond(await np.remove(n, await sha256hex(key)));
    }
    if (p.length !== 4 || (p[3] !== "hub" && p[3] !== "joiner") || (m !== "GET" && m !== "POST")) return err(404);
    const side = p[3] as Side;
    let rh: string | null = null;
    if (side === "hub") {
      const key = bearer(req);
      if (!key) return err(401);
      rh = await sha256hex(key);
    }
    // limited per address on both sides, so nameplates can't be scanned: a joiner needs no key,
    // and a made-up hub key gets the same answer as a nameplate that doesn't exist
    if (!(await rated(env.PLATE, req, 48))) return err(429);
    const caller = await sha256hex(`caller:${addressBucket(req.headers.get("cf-connecting-ip"))}`);
    if (m === "GET") {
      const after = count(url.searchParams.get("after") ?? "0");
      if (after === null) return err(400);
      return respond(await np.read(n, side, rh, after, caller));
    }
    const body = await readJson(req, BODY.nameplate);
    if ("s" in body) return err(body.s);
    const size = b64len(body.v.data);
    if (size === null) return err(400);
    if (size > LIMITS.nameplateBytes) return err(413);
    // the hub may address one joiner (the tag it saw as `from`)
    const to = side === "hub" && body.v.to !== undefined ? body.v.to : null;
    if (to !== null && !isMachine(to)) return err(400);
    if (side === "joiner" && !(await limit(req, env, "join", LIMITS.joinsPerHour, LIMITS.hourMs))) return err(429);
    return respond(await np.post(n, side, rh, body.v.data as string, caller, to));
  }

  return err(404);
}

async function createBox(req: Request, env: Env): Promise<Response> {
  const body = await readJson(req, BODY.small);
  if ("s" in body) return err(body.s);
  if (!isKey(body.v.read_hash)) return err(400);
  // a main machine makes one box; a few a day per address leaves room to start over
  if (!(await limit(req, env, "boxday", LIMITS.boxesPerDay, LIMITS.dayMs))) return err(429);
  // and from everyone together, so changing addresses doesn't help
  const all = setting(env.BOXES_PER_HOUR, LIMITS.boxesPerHourAll);
  if (!(await env.LIMITER.get(env.LIMITER.idFromName("box:*")).hit(all, LIMITS.hourMs))) return err(429);
  const census = env.CENSUS.get(env.CENSUS.idFromName("all"));
  if (!(await census.reserve(setting(env.MAX_BOXES, LIMITS.maxBoxes)))) return err(507);
  try {
    for (let tries = 0; tries < 3; tries++) {
      const box = randomHex(16);
      if (await env.BOX.get(env.BOX.idFromName(box)).init(body.v.read_hash)) return json({ box }, 201);
    }
  } catch {
    // fall through: the place is given back either way
  }
  await census.release();
  return json({ error: "internal" }, 500);
}

/** Requests from machines holding the hub's invite, and the hub's answers. */
async function enroll(req: Request, env: Env, p: string[], stub: () => DurableObjectStub<Box>): Promise<Response> {
  const m = req.method;
  const key = bearer(req);
  if (!key) return err(401);
  const h = await sha256hex(key);
  // the hub's calls
  if (p[3] === "enrollments") return m === "GET" ? respond(await stub().enrollments(h)) : err(404);
  if (p.length === 4 && (m === "PUT" || m === "DELETE")) {
    if (m === "DELETE") return respond(await stub().setEnroll(h, null));
    const body = await readJson(req, BODY.small);
    if ("s" in body) return err(body.s);
    if (!isKey(body.v.enroll_hash)) return err(400);
    return respond(await stub().setEnroll(h, body.v.enroll_hash));
  }
  if (p.length === 6 && p[5] === "reply" && m === "POST") {
    if (!isRequest(p[4])) return err(400);
    const body = await readJson(req, BODY.enrollReply);
    if ("s" in body) return err(body.s);
    const size = b64len(body.v.data);
    if (size === null) return err(400);
    if (size > LIMITS.enrollReplyBytes) return err(413);
    return respond(await stub().enrollReply(h, p[4], body.v.data as string));
  }
  // a machine's calls
  if (p.length === 5 && m === "GET") {
    if (!isRequest(p[4])) return err(400);
    return respond(await stub().enrollAnswer(h, p[4]));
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
    return respond(await stub().enroll(h, body.v.id, body.v.data as string));
  }
  return err(404);
}

async function done(req: Request, rh: string, stub: () => DurableObjectStub<Box>): Promise<Response> {
  const body = await readJson(req, BODY.done);
  if ("s" in body) return err(body.s);
  const upto = count(body.v.upto);
  const r = body.v.receipts ?? {};
  if (upto === null || typeof r !== "object" || r === null || Array.isArray(r)) return err(400);
  const receipts: Record<string, string> = {};
  const entries = Object.entries(r);
  if (entries.length > LIMITS.boxMachines) return err(400);
  for (const [machine, data] of entries) {
    if (!isMachine(machine)) return err(400);
    const size = b64len(data);
    if (size === null) return err(400);
    if (size > LIMITS.receiptBytes) return err(413);
    receipts[machine] = data as string;
  }
  return respond(await stub().done(rh, upto, receipts));
}

/** One use of a scarce per-address allowance (an IPv6 address counts by its /48). The address is
 * hashed before it names anything. */
async function limit(req: Request, env: Env, what: string, n: number, windowMs: number): Promise<boolean> {
  const id = env.LIMITER.idFromName(await sha256hex(`${what}:${addressBucket(req.headers.get("cf-connecting-ip"), 48)}`));
  return env.LIMITER.get(id).hit(n, windowMs);
}

/** A Workers rate limit, per address. Without the binding (a relay set up without it), no limit. */
async function rated(rl: RateLimit | undefined, req: Request, v6bits: 48 | 64 = 64): Promise<boolean> {
  if (!rl) return true;
  const key = await sha256hex(`rate:${v6bits}:${addressBucket(req.headers.get("cf-connecting-ip"), v6bits)}`);
  return (await rl.limit({ key })).success;
}

/** A positive whole number from a wrangler.toml variable, or the default. */
function setting(v: string | undefined, def: number): number {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : def;
}
