// 單輪對話管線（SA/SD §4.2–§4.4、§6.1）。純邏輯、依賴注入，方便以假供應商測試。
//
// 時序：STT → L3(輸入) → [L2 ∥ LLM 串流] → 待 L2 通過且取得第 1 行 Metadata 與第一句後送 META
//       → 逐句 L3(輸出) → TTS（全部句子一出現就開始預取，依序轉發；第 2 句起剝除 ID3/Xing）→ TRAILER
import { billableSec, lowBalanceWarn } from "../protocol/billing";
import { signTurn } from "../protocol/crypto";
import type { HistoryTurn } from "../protocol/envelope";
import { stripMp3HeadersStream } from "../protocol/mp3";
import { SentenceSplitter, splitSentences } from "../protocol/sentence";
import type { TlvWriter } from "../protocol/tlv";

/** 管線輸出端：HTTP 的 TlvWriter 或 WebSocket 的 WsWriter。 */
export type TurnWriter = Pick<TlvWriter, "meta" | "audio" | "trailer" | "error" | "audioBytes" | "streamFailed">;
import { pickVoice } from "../providers/azure";
import { ProviderError, type LlmTurn, type Providers } from "../providers/types";
import { buildSystemPrompt, MAX_TOKENS, SAFE_PHRASES, type LocalSfx } from "../prompts/system";
import { isBlocking, l3Check, type SafetyCategory } from "../safety/blacklist";
import type { L2Result } from "../safety/l2";

export type Mode = "normal" | "english" | "story";
export const MODES: readonly Mode[] = ["normal", "english", "story"];
const EMOTIONS = new Set(["idle", "listening", "thinking", "happy", "sad", "surprised", "dizzy", "sleeping"]);

export type BillingCtx = { mode: "credit"; initialBalanceSec: number } | { mode: "byok" };

export interface TurnDeps {
  providers: Providers;
  l2: (text: string) => Promise<L2Result>;
  turnKey: CryptoKey;
  deviceId: string;
  persona: string;
  mode: Mode;
  history: HistoryTurn[]; // 已驗證簽章與時效
  billing: BillingCtx;
  onSafetyEvent: (layer: "L1" | "L2" | "L3", category: string) => void;
  now: () => number; // 秒
  nowMs: () => number;
  startMs: number;
  /** 選用：即時用量（STT 秒數），供呼叫端在本函式拋例外（如客戶端斷線）時仍能依實際耗用計費。 */
  meter?: { sttSec: number };
  /** 下行音訊格式；pcm_16k 不剝除 MP3 檔頭（多方案規格 Profile B/C/D）。預設 mp3_32k。 */
  audioFormat?: "mp3_32k" | "pcm_16k";
  /** 外部中止（Barge-in）：立即中止 LLM 與後續 TTS。 */
  signal?: AbortSignal;
  /** 精簡模式：每次回覆 ≤ 2 句。 */
  concise?: boolean;
}

/** 寫入客戶端串流失敗（多為斷線）：不是供應商錯誤，必須往外拋，讓呼叫端依實際耗用計費。 */
export class ClientStreamError extends Error {
  constructor(readonly cause: unknown) {
    super("client stream write failed");
  }
}

export interface TurnOutcome {
  billedSec: number;
  sttSec: number;
  mp3Bytes: number;
  ttfaMs: number | null;
  status: "ok" | "safety" | "error";
}

interface Meta {
  emotion: string;
  mode: Mode;
  keep_listening: boolean;
  flashcard: { word: string; phonetic: string; zh: string; icon_id: string } | null;
  story_state: string | null;
}

export function parseMetaLine(line: string, fallbackMode: Mode): Meta | null {
  let o: Record<string, unknown>;
  try {
    const v = JSON.parse(line.trim());
    if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
    o = v;
  } catch {
    return null;
  }
  const fc = o.flashcard as Record<string, unknown> | null | undefined;
  const flashcard =
    fc && typeof fc === "object" && typeof fc.word === "string" && fc.word.length <= 40
      ? {
          word: fc.word,
          phonetic: typeof fc.phonetic === "string" ? fc.phonetic.slice(0, 60) : "",
          zh: typeof fc.zh === "string" ? fc.zh.slice(0, 20) : "",
          icon_id: typeof fc.icon_id === "string" && /^[a-z0-9_]{1,40}$/.test(fc.icon_id) ? fc.icon_id : "",
        }
      : null;
  return {
    emotion: typeof o.emotion === "string" && EMOTIONS.has(o.emotion) ? o.emotion : "idle",
    mode: MODES.includes(o.mode as Mode) ? (o.mode as Mode) : fallbackMode,
    keep_listening: o.keep_listening === true,
    flashcard,
    story_state: typeof o.story_state === "string" ? o.story_state.slice(0, 200) : null,
  };
}

const DEFAULT_ASSIST_META = '{"emotion":"happy","keep_listening":false,"flashcard":null,"story_state":null}';

function historyMessages(history: HistoryTurn[]): LlmTurn[] {
  const out: LlmTurn[] = [];
  for (const h of history) {
    out.push({ role: "user", content: h.u });
    out.push({ role: "assistant", content: `${DEFAULT_ASSIST_META.replace("{", `{"mode":"${h.mode}",`)}\n${h.a}` });
  }
  return out;
}

/** 串接句子：英文句之間補空白，中文直接相接。 */
export function joinSentences(parts: string[]): string {
  let out = "";
  for (const p of parts) {
    if (out && /[A-Za-z0-9.!?,]$/.test(out) && /^[A-Za-z0-9]/.test(p)) out += " ";
    out += p;
  }
  return out;
}

/** 簡單的非同步 FIFO。 */
class AsyncQueue<T> {
  private items: T[] = [];
  private waiters: ((v: IteratorResult<T>) => void)[] = [];
  private closed = false;
  push(v: T) {
    const w = this.waiters.shift();
    if (w) w({ value: v, done: false });
    else this.items.push(v);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }
  next(): Promise<IteratorResult<T>> {
    if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
    if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
    return new Promise((r) => this.waiters.push(r));
  }
}

export async function runTurn(deps: TurnDeps, wav: Uint8Array, w: TurnWriter): Promise<TurnOutcome> {
  const turnId = `trn_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const ts = deps.now();
  let sttSec = 0;
  let ttfaMs: number | null = null;

  const finishBilling = () => {
    if (deps.billing.mode === "byok") return { billedSec: 0, warn: false };
    const b = billableSec(sttSec, w.audioBytes);
    return { billedSec: b, warn: lowBalanceWarn(deps.billing.initialBalanceSec, b) };
  };

  const trailer = async (rawU: string, rawA: string, mode: Mode, store: boolean, charge = true) => {
    const { billedSec, warn } = charge ? finishBilling() : { billedSec: 0, warn: false };
    // TRAILER 上限 8,192 B：先截斷 u/a 再簽章，確保寫入的就是被簽的內容
    const u = clampJsonBytes(rawU, TRAILER_U_MAX_BYTES);
    const a = clampJsonBytes(rawA, TRAILER_A_MAX_BYTES);
    const sig = await signTurn(deps.turnKey, { device_id: deps.deviceId, ts, u, a, mode });
    await w.trailer({
      turn_id: turnId, u, a, mode, ts, sig, store,
      billing: { mode: deps.billing.mode, billed_sec: billedSec, low_balance_warn: warn },
    });
    return billedSec;
  };

  /** 安全／錯誤短路：META 指示裝置播放 SD 卡預錄語句，不送 AUDIO。
   *  not_heard（沒聽到）與 l2_unavailable（我方審查不可用）不是孩子造成的，不計費。 */
  const localReply = async (u: string, sfx: LocalSfx, safety: boolean): Promise<TurnOutcome> => {
    const charge = sfx !== "not_heard" && sfx !== "l2_unavailable";
    const send = async () => {
      await w.meta({
        turn_id: turnId, emotion: "idle", mode: deps.mode, keep_listening: sfx === "not_heard",
        flashcard: null, story_state: null, safety_triggered: safety, local_sfx: sfx,
      });
      return trailer(u, SAFE_PHRASES[sfx], deps.mode, false, charge);
    };
    let billedSec = 0;
    if (charge) billedSec = await send();
    else await send().catch(() => {}); // 免費輪次：客戶端斷線也不可拋出，否則 runBilledTurn 會改走斷線計費
    return { billedSec, sttSec, mp3Bytes: 0, ttfaMs: null, status: safety ? "safety" : "ok" };
  };

  const providerFail = async (e: unknown): Promise<TurnOutcome> => {
    const pe = e instanceof ProviderError ? e : null;
    // BYOK 金鑰錯誤不論 META 是否已送都要回報（Azure TTS 失敗必在 META 之後）
    try {
      if (deps.billing.mode === "byok" && pe?.kind === "auth") await w.error("BYOK_KEY_INVALID", { provider: pe.provider });
      else if (deps.billing.mode === "byok" && pe?.kind === "quota") await w.error("BYOK_QUOTA_EXCEEDED", { provider: pe.provider });
      else await w.error("UPSTREAM_UNAVAILABLE", pe ? { provider: pe.provider } : {});
    } catch {
      /* 客戶端已斷線：仍不計費，不可拋出（否則 runBilledTurn 會改走斷線計費） */
    }
    // 供應商失敗：本輪不計費（已播放的部分視為服務方損失）
    return { billedSec: 0, sttSec, mp3Bytes: w.audioBytes, ttfaMs, status: "error" };
  };

  // ---------- 1. STT ----------
  let text: string;
  try {
    const r = await deps.providers.stt(wav, deps.mode === "english" ? null : "zh");
    text = r.text;
    sttSec = r.durationSec;
    if (deps.meter) deps.meter.sttSec = sttSec;
  } catch (e) {
    return providerFail(e);
  }
  if (!/[\p{L}\p{N}]/u.test(text)) return localReply(text, "not_heard", false);

  // ---------- 2. L3 輸入 ----------
  const l3in = l3Check(text);
  if (l3in) {
    deps.onSafetyEvent("L3", l3in);
    if (isBlocking(l3in)) return localReply(text, l3in === "selfharm" ? "selfharm_support" : "safe_redirect", true);
  }

  // ---------- 3. L2 ∥ LLM ----------
  if (deps.signal?.aborted) throw new ClientStreamError(new Error("aborted"));
  const abort = new AbortController();
  deps.signal?.addEventListener("abort", () => abort.abort(), { once: true });
  const l2Promise = deps.l2(text);
  const llm = deps.providers.llm({
    system: buildSystemPrompt(deps.persona, deps.mode, deps.concise),
    messages: [...historyMessages(deps.history), { role: "user", content: text }],
    maxTokens: MAX_TOKENS[deps.mode] ?? 350,
    signal: abort.signal,
  });

  const splitter = new SentenceSplitter();
  const sentences = new AsyncQueue<string>();
  let firstLine: string | null = null;
  let lineBuf = "";
  let stopReason: string | null = null;
  let producerError: unknown = null;

  // 生產者：讀 LLM 串流 → 第 1 行 → 斷句
  const producer = (async () => {
    try {
      while (true) {
        const r = await llm.next();
        if (r.done) {
          stopReason = r.value;
          break;
        }
        if (firstLine === null) {
          lineBuf += r.value;
          const nl = lineBuf.indexOf("\n");
          if (nl < 0) continue;
          firstLine = lineBuf.slice(0, nl);
          const rest = lineBuf.slice(nl + 1);
          lineBuf = "";
          for (const s of splitter.push(rest)) sentences.push(s);
        } else {
          for (const s of splitter.push(r.value)) sentences.push(s);
        }
      }
      if (firstLine === null) {
        firstLine = lineBuf;
        lineBuf = "";
      }
      for (const s of splitter.end()) sentences.push(s);
    } catch (e) {
      producerError = e;
    } finally {
      sentences.close();
    }
  })();

  // 等 L2
  const l2 = await l2Promise;
  if (l2.verdict !== "pass") {
    abort.abort();
    await producer;
    if (l2.verdict === "flagged") {
      deps.onSafetyEvent("L2", l2.category);
      return localReply(text, l2.category === "selfharm" ? "selfharm_support" : "safe_redirect", true);
    }
    deps.onSafetyEvent("L2", "l2_unavailable");
    return localReply(text, "l2_unavailable", true);
  }

  // 取第一句（或結束）
  const first = await sentences.next();
  if (deps.signal?.aborted) {
    abort.abort();
    await producer;
    throw new ClientStreamError(new Error("aborted"));
  }
  if (producerError) return providerFail(producerError);

  let meta = parseMetaLine(firstLine ?? "", deps.mode);
  let pending: string[] = [];
  if (!meta) {
    // 第 1 行不是 JSON：以預設 Metadata 繼續，該行當作要唸的文字
    meta = { emotion: "idle", mode: deps.mode, keep_listening: false, flashcard: null, story_state: null };
    // 須斷句：否則多句併成一次 TTS，英文模式也無法逐句切換聲音
    pending = splitSentences(firstLine ?? "");
  }
  if (!first.done) pending.push(first.value);

  if (pending.length === 0) {
    // 空回覆或 refusal
    deps.onSafetyEvent("L1", stopReason === "refusal" ? "refusal" : "empty");
    return localReply(text, "safe_redirect", true);
  }

  try {
    await w.meta({ turn_id: turnId, ...meta, safety_triggered: false });
  } catch (e) {
    abort.abort();
    await producer;
    throw new ClientStreamError(e);
  }
  const mode = meta.mode;

  // ---------- 4. 逐句 L3 輸出 + TTS 預取 ----------
  const spoken: string[] = [];
  let store = true;
  let idx = 0;
  const ttsJobs = new AsyncQueue<Promise<ReadableStream<Uint8Array>>>();
  let cancelled = false; // 消費端失敗後設為 true，feeder 不再送出新的 TTS 請求

  const submit = (s: string): boolean => {
    let say = s;
    const c = l3Check(s);
    if (c && isBlocking(c)) {
      deps.onSafetyEvent("L3", c as SafetyCategory);
      say = SAFE_PHRASES.safe_redirect;
      store = false;
    }
    spoken.push(say);
    const { voice, rate } = pickVoice(say, mode, deps.persona);
    const p = deps.providers.tts({ text: say, voice, rate, signal: abort.signal });
    p.catch(() => {}); // 由消費端處理
    ttsJobs.push(p);
    return say === s;
  };

  // 短句合併：Azure 會把很短的片段（如「哈囉！」）補到約 2 秒，串接後句間空白過長；
  // 累積到 MIN_TTS_CHARS 個字母/數字才送 TTS（最後一段不論長短都送）。
  // 只合併同一聲音的句子（english 模式中英句不可併，否則整段被判成同一語音），合併時英文句間補空白。
  let buf = "";
  const voiceOf = (x: string) => pickVoice(x, mode, deps.persona).voice;
  const push = (s: string): boolean => {
    // L3 逐句檢查：命中時先把之前累積的正常句送出，再由 submit 換成安全語句並中止
    const c = l3Check(s);
    if (c && isBlocking(c)) {
      const prev = buf;
      buf = "";
      if (prev && !submit(prev)) return false; // 已換成安全語句，不可再送第二次
      return submit(s);
    }
    if (buf && voiceOf(buf) !== voiceOf(s)) {
      const prev = buf;
      buf = "";
      if (!submit(prev)) return false;
    }
    buf = buf ? joinSentences([buf, s]) : s;
    if (countSpoken(buf) < MIN_TTS_CHARS) return true;
    const out = buf;
    buf = "";
    return submit(out);
  };
  const feeder = (async () => {
    try {
      let ok = true;
      for (const s of pending) if (ok && !cancelled) ok = push(s);
      while (ok && !cancelled) {
        const r = await sentences.next();
        if (r.done || cancelled) break;
        ok = push(r.value);
      }
      if (ok && !cancelled && buf) submit(buf);
      if (!ok) abort.abort();
    } finally {
      ttsJobs.close();
    }
  })();

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    while (true) {
      const j = await ttsJobs.next();
      if (j.done) break;
      let body = await j.value;
      if (idx > 0 && deps.audioFormat !== "pcm_16k") body = body.pipeThrough(stripMp3HeadersStream());
      idx++;
      reader = body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length) {
          if (ttfaMs === null) ttfaMs = deps.nowMs() - deps.startMs;
          try {
            await w.audio(value);
          } catch (e) {
            throw new ClientStreamError(e);
          }
        }
      }
    }
    await feeder;
    await producer;
    if (producerError) throw producerError;
  } catch (e) {
    cancelled = true;
    abort.abort();
    reader?.cancel().catch(() => {});
    await Promise.allSettled([feeder, producer]);
    // 已預取但未播放的 TTS 串流：取消以釋放連線
    for (let j = await ttsJobs.next(); !j.done; j = await ttsJobs.next()) j.value.then((b) => b.cancel()).catch(() => {});
    if (e instanceof ClientStreamError || deps.signal?.aborted)
      throw e instanceof ClientStreamError ? e : new ClientStreamError(e); // 斷線或 barge_in：不送 ERROR、不歸零計費，交由呼叫端結算
    return providerFail(e);
  }

  if (stopReason === "refusal") {
    deps.onSafetyEvent("L1", "refusal");
    store = false;
  }
  const billedSec = await trailer(text, joinSentences(spoken), mode, store);
  return { billedSec, sttSec, mp3Bytes: w.audioBytes, ttfaMs, status: store ? "ok" : "safety" };
}

/** 送 TTS 前每段至少要有的字母/數字數（中文一字算一個）。 */
export const MIN_TTS_CHARS = 10;
export function countSpoken(s: string): number {
  return (s.match(/[\p{L}\p{N}]/gu) ?? []).length;
}

/** TRAILER 中 u／a 的 JSON 編碼位元組上限（合計 7,168 B，其餘欄位約 300 B，低於 T_TRAILER 8,192 B）。 */
export const TRAILER_U_MAX_BYTES = 2048;
export const TRAILER_A_MAX_BYTES = 5120;

/** 依「JSON 字串跳脫後的 UTF-8 位元組數」截斷，不切斷 code point。 */
export function clampJsonBytes(s: string, maxBytes: number): string {
  const enc = new TextEncoder();
  if (enc.encode(JSON.stringify(s)).length - 2 <= maxBytes) return s;
  let n = 0;
  let out = "";
  for (const ch of s) {
    const b = enc.encode(JSON.stringify(ch)).length - 2;
    if (n + b > maxBytes) break;
    n += b;
    out += ch;
  }
  return out;
}
