// 單輪對話管線（SA/SD §4.2–§4.4、§6.1）。純邏輯、依賴注入，方便以假供應商測試。
//
// 時序：STT → L3(輸入) → [L2 ∥ LLM 串流] → 待 L2 通過且取得第 1 行 Metadata 與第一句後送 META
//       → 逐句 L3(輸出) → TTS（全部句子一出現就開始預取，依序轉發；第 2 句起剝除 ID3/Xing）→ TRAILER
import { billableSec, lowBalanceWarn } from "../protocol/billing";
import { signTurn } from "../protocol/crypto";
import type { HistoryTurn } from "../protocol/envelope";
import { stripMp3HeadersStream } from "../protocol/mp3";
import { SentenceSplitter } from "../protocol/sentence";
import type { TlvWriter } from "../protocol/tlv";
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

export async function runTurn(deps: TurnDeps, wav: Uint8Array, w: TlvWriter): Promise<TurnOutcome> {
  const turnId = `trn_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const ts = deps.now();
  let sttSec = 0;
  let ttfaMs: number | null = null;
  let metaSent = false;

  const finishBilling = () => {
    if (deps.billing.mode === "byok") return { billedSec: 0, warn: false };
    const b = billableSec(sttSec, w.audioBytes);
    return { billedSec: b, warn: lowBalanceWarn(deps.billing.initialBalanceSec, b) };
  };

  const trailer = async (u: string, a: string, mode: Mode, store: boolean) => {
    const { billedSec, warn } = finishBilling();
    const sig = await signTurn(deps.turnKey, { device_id: deps.deviceId, ts, u, a, mode });
    await w.trailer({
      turn_id: turnId, u, a, mode, ts, sig, store,
      billing: { mode: deps.billing.mode, billed_sec: billedSec, low_balance_warn: warn },
    });
    return billedSec;
  };

  /** 安全／錯誤短路：META 指示裝置播放 SD 卡預錄語句，不送 AUDIO。 */
  const localReply = async (u: string, sfx: LocalSfx, safety: boolean): Promise<TurnOutcome> => {
    await w.meta({
      turn_id: turnId, emotion: "idle", mode: deps.mode, keep_listening: sfx === "not_heard",
      flashcard: null, story_state: null, safety_triggered: safety, local_sfx: sfx,
    });
    const billedSec = await trailer(u, SAFE_PHRASES[sfx], deps.mode, false);
    return { billedSec, sttSec, mp3Bytes: 0, ttfaMs: null, status: safety ? "safety" : "ok" };
  };

  const providerFail = async (e: unknown): Promise<TurnOutcome> => {
    const pe = e instanceof ProviderError ? e : null;
    if (!metaSent && deps.billing.mode === "byok" && pe?.kind === "auth") await w.error("BYOK_KEY_INVALID", { provider: pe.provider });
    else if (!metaSent && deps.billing.mode === "byok" && pe?.kind === "quota") await w.error("BYOK_QUOTA_EXCEEDED", { provider: pe.provider });
    else await w.error("UPSTREAM_UNAVAILABLE", pe ? { provider: pe.provider } : {});
    const { billedSec } = metaSent ? finishBilling() : { billedSec: 0 };
    return { billedSec, sttSec, mp3Bytes: w.audioBytes, ttfaMs, status: "error" };
  };

  // ---------- 1. STT ----------
  let text: string;
  try {
    const r = await deps.providers.stt(wav, deps.mode === "english" ? null : "zh");
    text = r.text;
    sttSec = r.durationSec;
  } catch (e) {
    return providerFail(e);
  }
  if (!/[\p{L}\p{N}]/u.test(text)) return localReply(text, "not_heard", false);

  // ---------- 2. L3 輸入 ----------
  const l3in = l3Check(text);
  if (l3in) {
    deps.onSafetyEvent("L3", l3in);
    if (isBlocking(l3in)) return localReply(text, "safe_redirect", true);
  }

  // ---------- 3. L2 ∥ LLM ----------
  const abort = new AbortController();
  const l2Promise = deps.l2(text);
  const llm = deps.providers.llm({
    system: buildSystemPrompt(deps.persona, deps.mode),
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
      return localReply(text, "safe_redirect", true);
    }
    deps.onSafetyEvent("L2", "l2_unavailable");
    return localReply(text, "l2_unavailable", true);
  }

  // 取第一句（或結束）
  const first = await sentences.next();
  if (producerError) return providerFail(producerError);

  let meta = parseMetaLine(firstLine ?? "", deps.mode);
  let pending: string[] = [];
  if (!meta) {
    // 第 1 行不是 JSON：以預設 Metadata 繼續，該行當作要唸的文字
    meta = { emotion: "idle", mode: deps.mode, keep_listening: false, flashcard: null, story_state: null };
    const pre = (firstLine ?? "").trim();
    if (pre) pending = [...(pre ? [pre] : [])];
  }
  if (!first.done) pending.push(first.value);

  if (pending.length === 0) {
    // 空回覆或 refusal
    deps.onSafetyEvent("L1", stopReason === "refusal" ? "refusal" : "empty");
    return localReply(text, "safe_redirect", true);
  }

  await w.meta({ turn_id: turnId, ...meta, safety_triggered: false });
  metaSent = true;
  const mode = meta.mode;

  // ---------- 4. 逐句 L3 輸出 + TTS 預取 ----------
  const spoken: string[] = [];
  let store = true;
  let idx = 0;
  const ttsJobs = new AsyncQueue<Promise<ReadableStream<Uint8Array>>>();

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
    const p = deps.providers.tts({ text: say, voice, rate });
    p.catch(() => {}); // 由消費端處理
    ttsJobs.push(p);
    return say === s;
  };

  const feeder = (async () => {
    let ok = true;
    for (const s of pending) if (ok) ok = submit(s);
    while (ok) {
      const r = await sentences.next();
      if (r.done) break;
      ok = submit(r.value);
    }
    if (!ok) abort.abort();
    ttsJobs.close();
  })();

  try {
    while (true) {
      const j = await ttsJobs.next();
      if (j.done) break;
      let body = await j.value;
      if (idx > 0) body = body.pipeThrough(stripMp3HeadersStream());
      idx++;
      const reader = body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length) {
          if (ttfaMs === null) ttfaMs = deps.nowMs() - deps.startMs;
          await w.audio(value);
        }
      }
    }
    await feeder;
    await producer;
    if (producerError) throw producerError;
  } catch (e) {
    abort.abort();
    return providerFail(e);
  }

  if (stopReason === "refusal") {
    deps.onSafetyEvent("L1", "refusal");
    store = false;
  }
  const billedSec = await trailer(text, joinSentences(spoken), mode, store);
  return { billedSec, sttSec, mp3Bytes: w.audioBytes, ttfaMs, status: store ? "ok" : "safety" };
}
