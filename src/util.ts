// Shared limits, validation and responses. The relay never decrypts anything: the only crypto
// here is SHA-256 of keys and a constant-time comparison of the hashes.

export const KiB = 1024;
export const MiB = 1024 * KiB;
export const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const LIMITS = {
  /** one sealed batch, decoded */
  itemBytes: MiB,
  /** queued per machine */
  machineBytes: MiB,
  machineItems: 100,
  /** per box */
  boxMachines: 32,
  /** everything a box stores for its machines and the hub: waiting batches, receipts and invite
   * requests with their replies. A machine whose batch doesn't fit keeps it and tries later. */
  boxBytes: 2 * MiB,
  /** a box's whole database: past this, nothing new is written. With maxBoxes, this keeps the
   * relay within the free plan's 5 GB of storage even if every box filled up. */
  boxDbBytes: 3 * MiB,
  /** writes per box per hour (sends, confirmations, receipts, machine changes, invite requests) */
  boxWritesPerHour: 2000,
  /** one sealed receipt, decoded. A machine has at most one: each new one replaces the last. */
  receiptBytes: 16 * KiB,
  /** one GET /in page, decoded */
  pageBytes: MiB,
  /** items and receipts older than this are deleted */
  expiryMs: 7 * DAY,
  /** a box whose hub hasn't called for this long deletes itself */
  abandonMs: 90 * DAY,
  /** "hub last seen" is written at most this often */
  seenEveryMs: DAY,
  /** hibernating WebSockets kept per box */
  sockets: 4,
  nameplateMs: 10 * MINUTE,
  nameplateBytes: 4 * KiB,
  /** messages on a nameplate: the hub's in all, the joiners' in all, and each joining address's.
   * A joiner needs two (its SPAKE2 message and its hello), so a stranger posting first can't use
   * up the real joiner's turn. */
  nameplateHubMsgs: 64,
  nameplateJoinerMsgs: 32,
  nameplateMsgsPerJoiner: 2,
  nameplatesPerBox: 2,
  /** per address (an IPv4 address, or an IPv6 /48): new boxes a day, joining calls an hour */
  boxesPerDay: 3,
  joinsPerHour: 20,
  /** new boxes per hour from everyone together, and boxes alive at once (both can be changed
   * with the BOXES_PER_HOUR and MAX_BOXES variables in wrangler.toml) */
  boxesPerHourAll: 60,
  maxBoxes: 1500,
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

/** The result of a Durable Object call: an HTTP status and, for 200/201, a JSON body. */
export type Out<T = unknown> = { s: number; b?: T };

const CODES: Record<number, string> = {
  400: "bad_request",
  401: "unauthorized",
  404: "not_found",
  409: "conflict",
  413: "too_large",
  415: "json_only",
  429: "rate_limited",
  507: "full",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export function err(status: number): Response {
  return json({ error: CODES[status] ?? "internal" }, status);
}

export function respond(o: Out): Response {
  if (o.s >= 400) return err(o.s);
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
 * Who is calling, for per-address limits: an IPv4 address as it is, an IPv6 address by its /64
 * (one home or server gets a whole /64, so single IPv6 addresses cost an attacker nothing), or
 * by its /48 where an allowance is scarce (a tunnel broker hands out whole /48s for free).
 */
export function addressBucket(ip: string | null, v6bits: 48 | 64 = 64): string {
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
