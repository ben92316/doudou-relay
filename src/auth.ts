// Device HMAC（PROTOCOL.md §1），裝置清單來自 secret DEVICES。
import type { Env } from "./env";
import { now } from "./http";
import { hexToBytes } from "./protocol/bytes";
import { importHmacKey, verifyRequest } from "./protocol/crypto";

const SKEW = 300;
let devCache: { raw: string; map: Map<string, CryptoKey> } | null = null;

export async function deviceKeys(env: Env): Promise<Map<string, CryptoKey>> {
  if (devCache?.raw === env.DEVICES) return devCache.map;
  const map = new Map<string, CryptoKey>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(env.DEVICES ?? "{}");
  } catch {
    parsed = {};
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [id, hex] of Object.entries(parsed as Record<string, unknown>)) {
      if (/^[0-9a-f-]{8,64}$/.test(id) && typeof hex === "string" && /^[0-9a-fA-F]{64}$/.test(hex))
        map.set(id, await importHmacKey(hexToBytes(hex.toLowerCase())));
    }
  }
  devCache = { raw: env.DEVICES, map };
  return map;
}

/** 設定檢查用：DEVICES 是否為非空、且每筆都合法的 JSON 物件。 */
export function devicesProblem(raw: string | undefined): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? "");
  } catch {
    return "DEVICES must be valid JSON";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "DEVICES must be a JSON object";
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) return "DEVICES is empty";
  for (const [id, hex] of entries)
    if (!/^[0-9a-f-]{8,64}$/.test(id) || typeof hex !== "string" || !/^[0-9a-fA-F]{64}$/.test(hex)) return "DEVICES has an invalid entry";
  return null;
}

// ---- 防重放 ----
// 1) caches.default：custom domain 上跨請求有效；*.workers.dev 上為 no-op。
// 2) in-isolate Map（有上限、TTL）：workers.dev 的退路。只在同一 isolate 內有效，屬盡力而為；
//    搭配 ±300 秒時鐘容差與 RL_TURN 速率限制壓低重放價值。
const NONCE_TTL_SEC = 600;
const NONCE_MAP_MAX = 10_000;
const seenNonces = new Map<string, number>(); // key → 到期時間（秒）；Map 依插入順序，最舊在前

function nonceSeenLocal(key: string, t: number): boolean {
  const exp = seenNonces.get(key);
  if (exp !== undefined && exp >= t) return true; // 含端點：±300 秒容差的兩端相距正好 600 秒
  // 清掉過期與超量的最舊項目
  for (const [k, e] of seenNonces) {
    if (e >= t && seenNonces.size < NONCE_MAP_MAX) break;
    seenNonces.delete(k);
  }
  seenNonces.set(key, t + NONCE_TTL_SEC);
  return false;
}

export function _resetNonces() {
  seenNonces.clear();
}

async function nonceSeen(deviceId: string, nonce: string): Promise<boolean> {
  const id = `${deviceId}/${nonce}`;
  if (nonceSeenLocal(id, now())) return true;
  if (typeof caches === "undefined") return false;
  const cache = (caches as unknown as { default: Cache }).default;
  const key = new Request(`https://nonce.internal/${id}`);
  if (await cache.match(key)) return true;
  await cache.put(key, new Response("1", { headers: { "cache-control": `max-age=${NONCE_TTL_SEC}` } }));
  return false;
}

export type AuthResult = { ok: true; deviceId: string } | { ok: false; status: number; code: string };
export type PreAuth = { ok: true; deviceId: string; key: CryptoKey; ts: string; nonce: string; sig: string } | { ok: false; status: number; code: string };

/** 讀 body 前的檢查：標頭格式、時鐘、裝置存在。未通過就不必讀取（可能很大的）body。 */
export async function preAuthenticate(req: Request, env: Env): Promise<PreAuth> {
  const deviceId = req.headers.get("x-device-id") ?? "";
  const ts = req.headers.get("x-timestamp") ?? "";
  const nonce = req.headers.get("x-nonce") ?? "";
  const sig = req.headers.get("x-signature") ?? "";
  if (!/^[0-9a-f-]{8,64}$/.test(deviceId) || !/^\d{1,12}$/.test(ts) || !/^[0-9a-f]{16}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig))
    return { ok: false, status: 401, code: "BAD_AUTH_HEADERS" };
  if (Math.abs(now() - Number(ts)) > SKEW) return { ok: false, status: 401, code: "CLOCK_SKEW" };
  const key = (await deviceKeys(env)).get(deviceId);
  if (!key) return { ok: false, status: 401, code: "UNKNOWN_DEVICE" };
  return { ok: true, deviceId, key, ts, nonce, sig };
}

/** 讀完 body 後驗簽與防重放。 */
export async function verifyAuthenticated(req: Request, pre: Extract<PreAuth, { ok: true }>, body: Uint8Array): Promise<AuthResult> {
  const url = new URL(req.url);
  const valid = await verifyRequest(pre.key, { method: req.method, path: url.pathname + url.search, timestamp: pre.ts, nonce: pre.nonce, body }, pre.sig);
  if (!valid) return { ok: false, status: 401, code: "BAD_SIGNATURE" };
  if (await nonceSeen(pre.deviceId, pre.nonce)) return { ok: false, status: 401, code: "REPLAY" };
  return { ok: true, deviceId: pre.deviceId };
}

export async function authenticate(req: Request, env: Env, body: Uint8Array): Promise<AuthResult> {
  const pre = await preAuthenticate(req, env);
  return pre.ok ? verifyAuthenticated(req, pre, body) : pre;
}
