// 位元組工具：hex / base64 / 串接 / 常數時間比較。
// base64 使用 node:buffer（wrangler nodejs_compat），比 atob 逐字元轉換省 CPU（TTS 音訊可達數百 KB）。
import { Buffer } from "node:buffer";

export const te = new TextEncoder();
export const td = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error("invalid hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
export function bytesToHex(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += HEX[b[i]!];
  return s;
}

export function bytesToBase64(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64");
}

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
/** 嚴格解碼：非法字元或長度錯誤時拋例外（與 atob 行為一致；Buffer 本身會靜默略過非法字元）。 */
export function base64ToBytes(s: string): Uint8Array {
  if (s.length % 4 !== 0 || !B64_RE.test(s)) throw new Error("invalid base64");
  const b = Buffer.from(s, "base64");
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** 常數時間比較（長度不同直接 false；長度本身非機密）。 */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}
