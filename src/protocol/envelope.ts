// /v1/chat/turn 請求封裝解析（PROTOCOL.md §2）。零拷貝：回傳 subarray。

export const ENV_MAGIC0 = 0x44; // 'D'
export const ENV_MAGIC1 = 0x51; // 'Q'
export const ENV_VERSION = 0x01;
export const CTX_MAX = 4096;
export const WAV_HEADER = 44;
export const PCM_MAX = 16000 * 2 * 15; // 15 秒
export const ENVELOPE_MAX = 8 + CTX_MAX + WAV_HEADER + PCM_MAX;

export type EnvelopeError = "BAD_MAGIC" | "BAD_VERSION" | "BAD_CTX_LEN" | "TRUNCATED" | "BAD_WAV" | "TOO_LARGE";

export interface Envelope {
  flags: number;
  context: Uint8Array;
  wav: Uint8Array;
  pcmBytes: number;
}

export type ParseResult<T, E> = { ok: true; value: T } | { ok: false; error: E };

function u32be(b: Uint8Array, o: number): number {
  return ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
}
function u32le(b: Uint8Array, o: number): number {
  return (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
}
function u16le(b: Uint8Array, o: number): number {
  return b[o]! | (b[o + 1]! << 8);
}
function tag(b: Uint8Array, o: number, s: string): boolean {
  for (let i = 0; i < 4; i++) if (b[o + i] !== s.charCodeAt(i)) return false;
  return true;
}

export function parseEnvelope(buf: Uint8Array): ParseResult<Envelope, EnvelopeError> {
  if (buf.length > ENVELOPE_MAX) return { ok: false, error: "TOO_LARGE" };
  if (buf.length < 8) return { ok: false, error: "TRUNCATED" };
  if (buf[0] !== ENV_MAGIC0 || buf[1] !== ENV_MAGIC1) return { ok: false, error: "BAD_MAGIC" };
  if (buf[2] !== ENV_VERSION) return { ok: false, error: "BAD_VERSION" };
  const flags = buf[3]!;
  const ctxLen = u32be(buf, 4);
  if (ctxLen < 1 || ctxLen > CTX_MAX) return { ok: false, error: "BAD_CTX_LEN" };
  if (8 + ctxLen > buf.length) return { ok: false, error: "TRUNCATED" };
  const context = buf.subarray(8, 8 + ctxLen);
  const wav = buf.subarray(8 + ctxLen);
  const w = validateWav(wav);
  if (w < 0) return { ok: false, error: "BAD_WAV" };
  return { ok: true, value: { flags, context, wav, pcmBytes: w } };
}

/** 驗證 44-byte 標準 WAV 標頭；回傳 PCM bytes 數，失敗回傳 -1。 */
export function validateWav(w: Uint8Array): number {
  if (w.length < WAV_HEADER) return -1;
  if (!tag(w, 0, "RIFF") || !tag(w, 8, "WAVE") || !tag(w, 12, "fmt ") || !tag(w, 36, "data")) return -1;
  if (u32le(w, 16) !== 16) return -1; // fmt chunk size
  if (u16le(w, 20) !== 1) return -1; // PCM
  if (u16le(w, 22) !== 1) return -1; // mono
  if (u32le(w, 24) !== 16000) return -1;
  if (u16le(w, 34) !== 16) return -1;
  const dataLen = u32le(w, 40);
  const pcm = w.length - WAV_HEADER;
  if (dataLen !== pcm || pcm > PCM_MAX || pcm % 2 !== 0) return -1;
  return pcm;
}

export interface HistoryTurn {
  u: string;
  a: string;
  mode: string;
  ts: number;
  sig: string;
}
export interface TurnContext {
  pet_persona: string;
  history: HistoryTurn[];
}

const MODES = new Set(["normal", "english", "story"]);

/** 解析 Context JSON；格式不符的歷史輪次直接丟棄（簽章驗證另於呼叫端處理）。 */
export function parseContext(bytes: Uint8Array): TurnContext | null {
  let obj: unknown;
  try {
    obj = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return null;
  }
  if (typeof obj !== "object" || obj === null) return null;
  const o = obj as Record<string, unknown>;
  const persona = typeof o.pet_persona === "string" && /^[a-z0-9_]{1,32}$/.test(o.pet_persona) ? o.pet_persona : "doudou";
  const history: HistoryTurn[] = [];
  if (Array.isArray(o.history)) {
    for (const h of o.history.slice(-6)) {
      if (typeof h !== "object" || h === null) continue;
      const t = h as Record<string, unknown>;
      if (
        typeof t.u === "string" &&
        typeof t.a === "string" &&
        typeof t.mode === "string" &&
        MODES.has(t.mode) &&
        typeof t.ts === "number" &&
        Number.isInteger(t.ts) &&
        typeof t.sig === "string"
      ) {
        history.push({ u: t.u, a: t.a, mode: t.mode, ts: t.ts, sig: t.sig });
      }
    }
  }
  return { pet_persona: persona, history };
}
