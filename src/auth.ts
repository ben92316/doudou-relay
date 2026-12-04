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

/** 防重放：同 colo 600 秒內重複的 (device, nonce) 拒絕（盡力而為）。 */
async function nonceSeen(deviceId: string, nonce: string): Promise<boolean> {
  if (typeof caches === "undefined") return false;
  const cache = (caches as unknown as { default: Cache }).default;
  const key = new Request(`https://nonce.internal/${deviceId}/${nonce}`);
  if (await cache.match(key)) return true;
  await cache.put(key, new Response("1", { headers: { "cache-control": "max-age=600" } }));
  return false;
}

export type AuthResult = { ok: true; deviceId: string } | { ok: false; status: number; code: string };

export async function authenticate(req: Request, env: Env, body: Uint8Array): Promise<AuthResult> {
  const deviceId = req.headers.get("x-device-id") ?? "";
  const ts = req.headers.get("x-timestamp") ?? "";
  const nonce = req.headers.get("x-nonce") ?? "";
  const sig = req.headers.get("x-signature") ?? "";
  if (!/^[0-9a-f-]{8,64}$/.test(deviceId) || !/^\d{1,12}$/.test(ts) || !/^[0-9a-f]{16}$/.test(nonce))
    return { ok: false, status: 401, code: "BAD_AUTH_HEADERS" };
  if (Math.abs(now() - Number(ts)) > SKEW) return { ok: false, status: 401, code: "CLOCK_SKEW" };
  const key = (await deviceKeys(env)).get(deviceId);
  if (!key) return { ok: false, status: 401, code: "UNKNOWN_DEVICE" };
  const url = new URL(req.url);
  const valid = await verifyRequest(key, { method: req.method, path: url.pathname + url.search, timestamp: ts, nonce, body }, sig);
  if (!valid) return { ok: false, status: 401, code: "BAD_SIGNATURE" };
  if (await nonceSeen(deviceId, nonce)) return { ok: false, status: 401, code: "REPLAY" };
  return { ok: true, deviceId };
}
