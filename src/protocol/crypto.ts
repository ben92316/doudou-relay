// 請求簽章（PROTOCOL.md §1）與 turn_sig（§4）。皆使用 Web Crypto（Workers 原生）。
import { base64ToBytes, bytesToBase64, bytesToHex, hexToBytes, te } from "./bytes";

export async function sha256Hex(data: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}

export async function importHmacKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function hmac(key: CryptoKey, msg: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(msg)));
}

// ---------- §1 請求簽章 ----------

export interface SignInput {
  method: string;
  path: string; // 含查詢字串
  timestamp: number | string;
  nonce: string; // 16 hex
  body: Uint8Array;
}

export async function canonicalRequest(i: SignInput): Promise<string> {
  return [i.method.toUpperCase(), i.path, String(i.timestamp), i.nonce, await sha256Hex(i.body)].join("\n");
}

export async function signRequest(deviceSecret: CryptoKey, i: SignInput): Promise<string> {
  return bytesToHex(await hmac(deviceSecret, await canonicalRequest(i)));
}

export async function verifyRequest(deviceSecret: CryptoKey, i: SignInput, signatureHex: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(signatureHex)) return false;
  // 原生 HMAC verify：常數時間比較由 Web Crypto 保證
  return crypto.subtle.verify("HMAC", deviceSecret, hexToBytes(signatureHex), te.encode(await canonicalRequest(i)));
}

// ---------- §4 turn_sig ----------

export type Mode = "normal" | "english" | "story";

export interface TurnFields {
  device_id: string;
  ts: number;
  u: string;
  a: string;
  mode: string;
}

export function turnSigMessage(t: TurnFields): string {
  return JSON.stringify([t.device_id, t.ts, t.u, t.a, t.mode]);
}

export async function signTurn(turnKey: CryptoKey, t: TurnFields): Promise<string> {
  return bytesToBase64(await hmac(turnKey, turnSigMessage(t)));
}

export async function verifyTurn(turnKey: CryptoKey, t: TurnFields, sigB64: string): Promise<boolean> {
  let given: Uint8Array;
  try {
    given = base64ToBytes(sigB64);
  } catch {
    return false;
  }
  if (given.length !== 32) return false;
  return crypto.subtle.verify("HMAC", turnKey, given, te.encode(turnSigMessage(t)));
}

// ---------- device_secret 加解密（D1 device_secret_enc，AES-256-GCM） ----------
// 格式：base64( iv(12) || ciphertext+tag )，AAD = device_id

export async function importKek(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 32) throw new Error("DEVICE_KEY_KEK must be 32 bytes");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptDeviceSecret(kek: CryptoKey, deviceId: string, secret: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(deviceId) }, kek, secret),
  );
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return bytesToBase64(out);
}

export async function decryptDeviceSecret(kek: CryptoKey, deviceId: string, enc: string): Promise<Uint8Array> {
  const buf = base64ToBytes(enc);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: buf.subarray(0, 12), additionalData: te.encode(deviceId) },
    kek,
    buf.subarray(12),
  );
  return new Uint8Array(pt);
}
