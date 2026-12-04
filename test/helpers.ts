import { env, exports } from "cloudflare:workers";

export const BASE = "https://relay.test";

export function hex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hash(key: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Base64 of `n` bytes (zeros are fine: the relay never looks inside). */
export const blob = (n: number): string => b64(new Uint8Array(n));

export function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

type Opts = { key?: string; machine?: string; body?: unknown; raw?: BodyInit; ip?: string; headers?: Record<string, string> };

export function call(method: string, path: string, o: Opts = {}): Promise<Response> {
  const headers: Record<string, string> = { ...o.headers };
  if (o.key) headers.authorization = `Bearer ${o.key}`;
  if (o.machine) headers["x-machine"] = o.machine;
  if (o.ip) headers["cf-connecting-ip"] = o.ip;
  let body: BodyInit | undefined = o.raw;
  if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers["content-type"] = "application/json";
  }
  return exports.default.fetch(new Request(BASE + path, { method, headers, body }));
}

export async function ok<T = any>(r: Response | Promise<Response>, status: number): Promise<T> {
  const res = await r;
  const text = await res.text();
  if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

export async function code(r: Response | Promise<Response>): Promise<[number, string | undefined]> {
  const res = await r;
  const text = await res.text();
  let e: string | undefined;
  try {
    e = JSON.parse(text).error;
  } catch {
    e = undefined;
  }
  return [res.status, e];
}

export type Hub = { box: string; R: string };
export type Mach = { mid: string; S: string };

/** Storage is shared between tests, so each box comes from its own address unless one is given. */
export async function newBox(ip = `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 256)).join(".")}`): Promise<Hub> {
  const R = hex(32);
  const { box } = await ok<{ box: string }>(call("POST", "/v1/box", { body: { read_hash: await hash(R) }, ip }), 201);
  return { box, R };
}

export async function addMachine(h: Hub, mid = hex(8)): Promise<Mach> {
  const S = hex(32);
  await ok(call("PUT", `/v1/box/${h.box}/machines/${mid}`, { key: h.R, body: { send_hash: await hash(S) } }), 204);
  return { mid, S };
}

export function send(h: Hub, m: Mach, data: string): Promise<Response> {
  return call("POST", `/v1/box/${h.box}/in`, { key: m.S, machine: m.mid, body: { data } });
}

export function boxStub(box: string) {
  return env.BOX.get(env.BOX.idFromName(box));
}
