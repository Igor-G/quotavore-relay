// Shared limits, validation and responses. The relay never decrypts anything: the only crypto
// here is SHA-256 of keys and a constant-time comparison of the hashes.

export const KiB = 1024;
export const MiB = 1024 * KiB;
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Requests, rows written and rows read: what Cloudflare's free plan counts per day. */
export type Cost = { req: number; rw: number; rr: number };

export const LIMITS = {
  /** one sealed batch, decoded */
  itemBytes: MiB,
  /** queued per machine */
  machineBytes: MiB,
  machineItems: 100,
  /** queued per box, all machines together: every scan of the queue is bounded by this */
  boxItems: 200,
  /** per box */
  boxMachines: 32,
  /** everything a box stores for its machines and the hub: waiting batches, receipts and invite
   * requests with their replies. A machine whose batch doesn't fit keeps it and tries later. */
  boxBytes: 2 * MiB,
  /** a box's whole database: past this, nothing new is written. With maxBoxes, this keeps the
   * relay within the free plan's 5 GB of storage even if every box filled up. */
  boxDbBytes: 3 * MiB,
  /** one sealed receipt, decoded. A machine has at most one: each new one replaces the last. */
  receiptBytes: 16 * KiB,
  /** one GET /in page: at most this many bytes (decoded, always at least one item) and items */
  pageBytes: MiB,
  pageItems: 100,
  /** items and receipts are deleted this long after they arrive (the box wakes up for it) */
  expiryMs: 7 * DAY,
  /** a box whose hub hasn't called for this long deletes itself */
  abandonMs: 90 * DAY,
  /** a box with no machine this long after it was made deletes itself */
  emptyMs: 48 * HOUR,
  /** a box that has never received a batch this long after it was made deletes itself */
  unfedMs: 14 * DAY,
  /** "hub last seen" is written at most this often */
  seenEveryMs: DAY,
  /** the hub's hibernating WebSockets kept per box (each machine has one more of its own, see
   * `live` in box.ts) */
  sockets: 4,
  /** a message on a WebSocket: Cloudflare counts one request per 20 (pings answered without
   * waking the box are free) */
  msgCost: { req: 0.05, rw: 0, rr: 0 } as Cost,
  /** a hub socket that hasn't pinged for this long (it pings every 50 seconds) is taken for gone:
   * its machine is asleep or offline, and machines keep their batches */
  hubQuietMs: 150_000,
  /** messages between stores of the day's counters (in between, they travel with the sockets) */
  msgSaveEvery: 200,

  /**
   * Each box's allowance per UTC day: every call into it counts one request plus the SQLite rows
   * it actually read and wrote. A box younger than `youngMs` gets the smaller one. Calls with a
   * wrong key don't count here: they have their own allowance (`strangersPerDay`), so a stranger
   * who knows a box ID can't use up its owner's.
   */
  quotaYoung: { req: 600, rw: 1_200, rr: 40_000 } as Cost,
  quotaOld: { req: 2_000, rw: 3_600, rr: 150_000 } as Cost,
  youngMs: 7 * DAY,
  strangersPerDay: 100,
  /** nameplates a box may create per UTC day, and the rows each is charged for */
  nameplatesPerDay: 20,
  nameplateCost: { req: 1, rw: 4, rr: 0 } as Cost,
  /** the most rows any one box call reads: two full scans of a full box (items, receipts,
   * machines, invite requests, meta), checked before each call */
  opRowsRead: 600,
  /** what a box draws from the relay's daily budget at a time, and the Nameplates object */
  grant: { req: 30, rw: 20, rr: 2_000 } as Cost,
  platesGrant: { req: 100, rw: 30, rr: 3_000 } as Cost,
  /** a draw costs the Budget object a request, a row read and a row written */
  drawCost: { req: 1, rw: 1, rr: 1 } as Cost,
  /** charged to a new box for making it: the per-address and hourly limiters and the census */
  createCost: { req: 4, rw: 6, rr: 4 } as Cost,

  /**
   * The whole relay's daily budget: 80% of the free plan's Durable Object requests, rows written
   * and rows read (override with BUDGET_REQUESTS, BUDGET_ROWS_WRITTEN, BUDGET_ROWS_READ). The
   * other 20% is left for what can't be metered beforehand (see README).
   */
  budget: { req: 80_000, rw: 80_000, rr: 4_000_000 } as Cost,
  /** shares of the budget: boxes younger than youngMs together, and nameplates */
  poolNew: { req: 0.2, rw: 0.3, rr: 0.2 } as Cost,
  poolPlates: { req: 0.15, rw: 0.05, rr: 0.05 } as Cost,

  nameplateMs: 10 * MINUTE,
  nameplateBytes: 4 * KiB,
  /** messages on a nameplate: the hub's in all, the joiners' in all, each joiner's (by its tag),
   * and each joining address's. A joiner needs two (its SPAKE2 message and its hello), so a
   * stranger posting first can't use up the real joiner's turn. */
  nameplateHubMsgs: 64,
  nameplateJoinerMsgs: 32,
  nameplateMsgsPerJoiner: 2,
  nameplateMsgsPerAddress: 4,
  nameplatesPerBox: 2,
  /** per address (an IPv4 address, or an IPv6 /48): new boxes a day, joiner messages an hour,
   * and nameplate calls of any kind a day. Nameplates share 15% of the budget's requests
   * (12,000), so one address may use 5% of that: blocking pairing for a day takes 20 addresses.
   * A code left open its ten minutes costs a hub about 100 calls (300 before 0.8.2), a joiner's
   * attempt at most about 65. */
  boxesPerDay: 3,
  joinsPerHour: 20,
  nameplateCallsPerDay: 600,
  /** new boxes per hour from everyone together, and boxes alive at once (both can be changed
   * with the BOXES_PER_HOUR and MAX_BOXES variables in wrangler.toml) */
  boxesPerHourAll: 240,
  maxBoxes: 1500,
  /** proof of work for a new box: leading zero bits (POW_BITS in wrangler.toml) */
  powBits: 28,
  /** a machine joining with an invite: one sealed request, the hub's sealed reply */
  enrollBytes: 4 * KiB,
  enrollReplyBytes: 16 * KiB,
  /** requests waiting for the hub per box, all requests kept per box (so, per hour), and how long a
   * request and its reply are kept */
  enrollPending: 8,
  enrollKept: 16,
  enrollMs: HOUR,
  hourMs: HOUR,
  dayMs: DAY,
} as const;

export const ZERO: Cost = { req: 0, rw: 0, rr: 0 };
export const add = (a: Cost, b: Cost): Cost => ({ req: a.req + b.req, rw: a.rw + b.rw, rr: a.rr + b.rr });
export const sub = (a: Cost, b: Cost): Cost => ({ req: a.req - b.req, rw: a.rw - b.rw, rr: a.rr - b.rr });
export const most = (a: Cost, b: Cost): Cost => ({ req: Math.max(a.req, b.req), rw: Math.max(a.rw, b.rw), rr: Math.max(a.rr, b.rr) });
export const least = (a: Cost, b: Cost): Cost => ({ req: Math.min(a.req, b.req), rw: Math.min(a.rw, b.rw), rr: Math.min(a.rr, b.rr) });
/** a ≤ b in every dimension */
export const fits = (a: Cost, b: Cost): boolean => a.req <= b.req && a.rw <= b.rw && a.rr <= b.rr;

/** The UTC day number, and when the next one starts. */
export const utcDay = (now = Date.now()) => Math.floor(now / DAY);
export const nextDay = (now = Date.now()) => (utcDay(now) + 1) * DAY;

/** A whole number from a wrangler.toml variable (`min` or more), or the default. */
export function setting(v: string | undefined, def: number, min = 1): number {
  const n = v === undefined || v === "" ? NaN : Number(v);
  return Number.isSafeInteger(n) && n >= min ? n : def;
}

/** The daily budget, from wrangler.toml variables or the defaults. */
export function ceilings(env: Cloudflare.Env): Cost {
  return {
    req: setting(env.BUDGET_REQUESTS, LIMITS.budget.req),
    rw: setting(env.BUDGET_ROWS_WRITTEN, LIMITS.budget.rw),
    rr: setting(env.BUDGET_ROWS_READ, LIMITS.budget.rr),
  };
}

/**
 * What a 429 or 404 applies to, so the Worker can refuse the same thing again without waking
 * anything: the whole box, one key on one box, one calling address, all nameplates, or a box
 * that doesn't exist.
 */
export type Scope = "box" | "key" | "caller" | "plates" | "gone";

/** The result of a Durable Object call: an HTTP status and, for 200/201, a JSON body. A refusal
 * may name its error code, when it ends (`until`, ms since the epoch) and its scope. */
export type Out<T = unknown> = { s: number; b?: T; e?: string; until?: number; scope?: Scope };

const CODES: Record<number, string> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "too_large",
  415: "json_only",
  429: "rate_limited",
  503: "unavailable",
  507: "full",
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

export function err(status: number, code?: string, until?: number): Response {
  const body: Record<string, unknown> = { error: code ?? CODES[status] ?? "internal" };
  if (until === undefined) return json(body, status);
  body.until = until;
  return json(body, status, { "retry-after": String(Math.max(1, Math.ceil((until - Date.now()) / 1000))) });
}

export function respond(o: Out): Response {
  if (o.s >= 400) return err(o.s, o.e, o.until);
  if (o.s === 204) return new Response(null, { status: 204 });
  return json(o.b ?? {}, o.s);
}

const HEX = /^[0-9a-f]+$/;
export const isHex = (s: unknown, n: number): s is string =>
  typeof s === "string" && s.length === n && HEX.test(s);
export const isBox = (s: unknown): s is string => isHex(s, 32);
export const isMachine = (s: unknown): s is string => isHex(s, 16);
export const isKey = (s: unknown): s is string => isHex(s, 64);
/** A machine's enrollment request ID: 128 random bits. */
export const isRequest = (s: unknown): s is string => isHex(s, 32);

/** A non-negative safe integer, from a number or a decimal string. */
export function count(v: unknown): number | null {
  if (typeof v === "string" && /^(0|[1-9][0-9]{0,15})$/.test(v)) v = Number(v);
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** A nameplate is a decimal from 1 to 9999. */
export function nameplate(s: string): number | null {
  return /^[1-9][0-9]{0,3}$/.test(s) ? Number(s) : null;
}

/** `Authorization: Bearer <64 hex>`, or null. */
export function bearer(req: Request): string | null {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get("authorization") ?? "");
  return m ? m[1] : null;
}

const enc = new TextEncoder();

export async function sha256hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison of two hashes. */
export function same(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.length !== y.length) return false;
  return crypto.subtle.timingSafeEqual(x, y);
}

export function randomHex(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(b, (v) => v.toString(16).padStart(2, "0")).join("");
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The decoded length of standard, padded base64, or null if it isn't that. Empty is rejected. */
export function b64len(s: unknown): number | null {
  if (typeof s !== "string" || s.length === 0 || s.length % 4 !== 0 || !B64.test(s)) return null;
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return (s.length / 4) * 3 - pad;
}

/** The longest base64 text for `n` decoded bytes. */
export const b64max = (n: number) => 4 * Math.ceil(n / 3);

/** Reads a JSON object body of at most `max` bytes without buffering more than that. The body must
 * say it's JSON: a browser can't send that to another site without asking first (CORS), and the
 * relay never says yes, so a web page can't make its visitors' browsers call the relay. */
export async function readJson(req: Request, max: number): Promise<{ v: Record<string, unknown> } | { s: number }> {
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return { s: 415 };
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > max) return { s: 413 };
  if (!req.body) return { s: 400 };
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return { s: 413 };
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.byteLength;
  }
  try {
    const v: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(all));
    if (typeof v !== "object" || v === null || Array.isArray(v)) return { s: 400 };
    return { v: v as Record<string, unknown> };
  } catch {
    return { s: 400 };
  }
}

/**
 * Who is calling, for per-address limits: an IPv4 address as it is, an IPv6 address by its /48
 * (a tunnel broker hands out whole /48s for free, so anything smaller costs an attacker nothing).
 */
export function addressBucket(ip: string | null, v6bits: 48 | 64 = 48): string {
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail] = ip.toLowerCase().split("::", 2) as [string, string | undefined];
  const a = head ? head.split(":") : [];
  const b = tail ? tail.split(":") : [];
  const groups = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b];
  return groups.slice(0, v6bits / 16).map((g) => (g || "0").replace(/^0+(?=.)/, "")).join(":") + `::/${v6bits}`;
}

/** The key a per-address rate limit counts under: an IPv4 address, or an IPv6 /48. */
export async function rateKey(ip: string | null): Promise<string> {
  return sha256hex(`rate:${addressBucket(ip, 48)}`);
}

/** A Workers rate limit, per address. Without the binding (a relay set up without it), no limit. */
export async function rated(rl: RateLimit | undefined, ip: string | null): Promise<boolean> {
  if (!rl) return true;
  return (await rl.limit({ key: await rateKey(ip) })).success;
}
