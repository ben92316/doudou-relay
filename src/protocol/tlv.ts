// 回應 TLV 串流（PROTOCOL.md §3）：產生器（Worker 使用）＋ 參考解析器（測試／工具使用）。
import { concat, te } from "./bytes";

export const RESP_MAGIC = new Uint8Array([0x44, 0x44, 0x02]); // "DD" v2

export const T_META = 0x01;
export const T_AUDIO = 0x02;
export const T_TRAILER = 0x03;
export const T_ERROR = 0x04;

export const LIMITS: Record<number, number> = {
  [T_META]: 4096,
  [T_AUDIO]: 65536,
  [T_TRAILER]: 8192,
  [T_ERROR]: 1024,
};
export const UNKNOWN_LIMIT = 65536;

export type ErrorCode =
  | "BYOK_KEY_INVALID"
  | "BYOK_QUOTA_EXCEEDED"
  | "NO_BALANCE"
  | "RATE_LIMITED"
  | "CONSENT_REQUIRED"
  | "BAD_REQUEST"
  | "UPSTREAM_UNAVAILABLE"
  | "INTERNAL";

export function frame(type: number, payload: Uint8Array): Uint8Array {
  const lim = LIMITS[type] ?? UNKNOWN_LIMIT;
  if (payload.length > lim) throw new Error(`TLV type ${type} payload ${payload.length} > ${lim}`);
  const out = new Uint8Array(5 + payload.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

export const jsonFrame = (type: number, obj: unknown) => frame(type, te.encode(JSON.stringify(obj)));

/** 只含一個 ERROR frame 的完整回應（HTTP 200；開始串流前就拒絕時用）。 */
export const tlvErrorResponse = (code: ErrorCode, extra: Record<string, string> = {}) =>
  new Response(concat(RESP_MAGIC, jsonFrame(T_ERROR, { code, ...extra })), { headers: { "content-type": "application/octet-stream" } });

/** 將任意長度 MP3 切成 ≤ 64KB 的 AUDIO 封包。 */
export function audioFrames(mp3: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let o = 0; o < mp3.length; o += LIMITS[T_AUDIO]!) out.push(frame(T_AUDIO, mp3.subarray(o, o + LIMITS[T_AUDIO]!)));
  return out;
}

/**
 * Worker 用的串流寫入器：包裝 WritableStream，確保 magic 只送一次、META/TRAILER/ERROR 次序正確。
 */
export class TlvWriter {
  private started = false;
  private metaSent = false;
  private closed = false;
  audioBytes = 0;
  /** 底層串流寫入／關閉失敗（多為客戶端斷線）。計費端據此判斷「斷線」而非「內部錯誤」。 */
  streamFailed = false;

  constructor(private readonly w: WritableStreamDefaultWriter<Uint8Array>) {}

  private async write(b: Uint8Array) {
    if (this.closed) throw new Error("TlvWriter closed");
    if (!this.started) {
      this.started = true;
      b = concat(RESP_MAGIC, b);
    }
    try {
      await this.w.write(b);
    } catch (e) {
      this.streamFailed = true;
      throw e;
    }
  }

  async meta(obj: unknown) {
    if (this.metaSent) throw new Error("META already sent");
    this.metaSent = true;
    await this.write(jsonFrame(T_META, obj));
  }

  async audio(mp3: Uint8Array) {
    if (!this.metaSent) throw new Error("AUDIO before META");
    if (mp3.length === 0) return;
    this.audioBytes += mp3.length;
    for (const f of audioFrames(mp3)) await this.write(f);
  }

  async trailer(obj: unknown) {
    if (!this.metaSent) throw new Error("TRAILER before META");
    await this.write(jsonFrame(T_TRAILER, obj));
    await this.close();
  }

  async error(code: ErrorCode, extra: Record<string, string> = {}) {
    await this.write(jsonFrame(T_ERROR, { code, ...extra }));
    await this.close();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.w.close();
    } catch (e) {
      this.streamFailed = true;
      throw e;
    }
  }
}

// ---------- 參考解析器 ----------

export type TlvParseError = "BAD_MAGIC" | "BAD_VERSION" | "FRAME_TOO_LARGE" | "TRUNCATED";
export interface TlvEvent {
  type: number;
  payload: Uint8Array;
}

export function parseResponse(buf: Uint8Array): { events: TlvEvent[]; error?: TlvParseError } {
  const events: TlvEvent[] = [];
  if (buf.length < 3) return { events, error: "TRUNCATED" };
  if (buf[0] !== 0x44 || buf[1] !== 0x44) return { events, error: "BAD_MAGIC" };
  if (buf[2] !== 0x02) return { events, error: "BAD_VERSION" };
  let o = 3;
  while (o < buf.length) {
    if (o + 5 > buf.length) return { events, error: "TRUNCATED" };
    const type = buf[o]!;
    const len = new DataView(buf.buffer, buf.byteOffset + o + 1, 4).getUint32(0, false);
    const lim = LIMITS[type] ?? UNKNOWN_LIMIT;
    if (len > lim) return { events, error: "FRAME_TOO_LARGE" };
    if (o + 5 + len > buf.length) return { events, error: "TRUNCATED" };
    const payload = buf.subarray(o + 5, o + 5 + len);
    o += 5 + len;
    if (!(type in LIMITS)) continue; // 未知 type：略過
    if (type === T_AUDIO && len === 0) continue; // 心跳
    events.push({ type, payload });
  }
  return { events };
}
