// Signed box addresses and the proof of work that pays for a new box. Both are checked in the
// Worker, with no storage, before anything wakes a Durable Object.

import { LIMITS, isKey, same, setting, sha256hex, utcDay } from "./util";

const enc = new TextEncoder();
let hmac: { secret: string; key: Promise<CryptoKey> } | null = null;

function key(secret: string): Promise<CryptoKey> {
  if (hmac?.secret !== secret) {
    hmac = {
      secret,
      key: crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    };
  }
  return hmac.key;
}

/** First 8 hex of HMAC-SHA256(secret, r). */
async function tag(secret: string, r: string): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await key(secret), enc.encode(r)));
  return Array.from(mac.subarray(0, 4), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A box's address: 24 hex from its read hash, then 8 hex of the relay's signature over them. So
 * one read hash makes one box, and the Worker can tell a box this relay made from a made-up ID
 * without asking a Durable Object.
 */
export async function boxIdFor(secret: string, readHash: string): Promise<string> {
  const r = (await sha256hex(`box-id:${readHash}`)).slice(0, 24);
  return r + (await tag(secret, r));
}

/** Does this 32-hex box ID carry the relay's signature? Always false without a secret. */
export async function signedBox(secret: string | undefined, box: string): Promise<boolean> {
  if (!secret) return false;
  return same(await tag(secret, box.slice(0, 24)), box.slice(24));
}

/** Leading zero bits the proof of work needs (POW_BITS, 0 to 40). */
export function powBits(env: Cloudflare.Env): number {
  return Math.min(40, setting(env.POW_BITS, LIMITS.powBits, 0));
}

function zeroBits(d: Uint8Array): number {
  let n = 0;
  for (const b of d) {
    if (b === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(b) - 24;
  }
  return n;
}

/**
 * The proof: sha256("quotavore-box:" + read_hash + ":" + day + ":" + nonce) starts with `bits` zero
 * bits, `day` being today's or yesterday's UTC day number and `nonce` 1 to 32 lowercase hex.
 */
export async function powOk(readHash: unknown, day: unknown, nonce: unknown, bits: number, now = Date.now()): Promise<boolean> {
  if (!isKey(readHash) || typeof nonce !== "string" || !/^[0-9a-f]{1,32}$/.test(nonce)) return false;
  const today = utcDay(now);
  if (day !== today && day !== today - 1) return false;
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`quotavore-box:${readHash}:${day}:${nonce}`)));
  return zeroBits(d) >= bits;
}
