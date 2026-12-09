// providers/ 抽象層（SA/SD §9.2）：Gate 1 切換或替換供應商時只動此層。

export class ProviderError extends Error {
  constructor(
    readonly provider: "groq" | "anthropic" | "azure" | "google" | "gemini" | "fish" | "soniox",
    readonly kind: "auth" | "quota" | "unavailable",
    message: string,
  ) {
    super(message);
  }
}

export function classifyStatus(provider: ProviderError["provider"], status: number, body = ""): ProviderError {
  if (status === 401 || status === 403) return new ProviderError(provider, "auth", `${provider} ${status}`);
  if (status === 429 || (status === 400 && /billing|credit|quota/i.test(body)))
    return new ProviderError(provider, "quota", `${provider} ${status}`);
  return new ProviderError(provider, "unavailable", `${provider} ${status}`);
}

/** 外部呼叫逾時（毫秒）。 */
export const TIMEOUTS = {
  stt: 15_000,
  llmHeaders: 10_000,
  ttsHeaders: 8_000, // TTS 串流：只限制到回應標頭抵達，之後讓音訊照常串流
  googleTts: 6_000, // 較短：逾時即逐句退回 Azure
  googleToken: 5_000,
  verify: 8_000,
  github: 10_000,
} as const;

/**
 * fetch 並在 ms 內未收到回應標頭時中止。標頭抵達後即解除計時，回應 body 可繼續串流
 * （AbortSignal.timeout 會連 body 一起中止，不適合長串流）。
 */
export async function fetchHeadersWithin(fetcher: typeof fetch, url: string, init: RequestInit, ms: number): Promise<Response> {
  const ac = new AbortController();
  const ext = init.signal;
  const onAbort = () => ac.abort(ext?.reason);
  if (ext) {
    if (ext.aborted) ac.abort(ext.reason);
    else ext.addEventListener("abort", onAbort, { once: true });
  }
  const t = setTimeout(() => ac.abort(new Error(`timeout after ${ms}ms`)), ms);
  try {
    return await fetcher(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(t);
    ext?.removeEventListener("abort", onAbort);
  }
}

export interface SttResult {
  text: string;
  durationSec: number;
}
export type Stt = (wav: Uint8Array, lang: "zh" | "en" | null) => Promise<SttResult>;

export interface LlmTurn {
  role: "user" | "assistant";
  content: string;
}
export interface LlmRequest {
  system: string;
  messages: LlmTurn[];
  maxTokens: number;
  signal: AbortSignal;
  /** 選用：供應商於串流結束時填入 token 用量（遙測估算成本用）。 */
  usage?: { inputTokens: number; outputTokens: number };
}
/** 串流 LLM：逐段 yield 文字；結束時 return stop_reason。 */
export type Llm = (req: LlmRequest) => AsyncGenerator<string, string | null, void>;

export interface TtsRequest {
  text: string;
  voice: string;
  rate: string; // SSML prosody rate，例如 "0%"、"-10%"
  signal?: AbortSignal;
}
/** 回傳 MP3（16kHz/32kbps/mono）或 PCM 位元組串流。 */
export type Tts = (req: TtsRequest) => Promise<ReadableStream<Uint8Array>>;

export interface Providers {
  stt: Stt;
  llm: Llm;
  tts: Tts;
}
