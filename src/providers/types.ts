// providers/ 抽象層（SA/SD §9.2）：Gate 1 切換或替換供應商時只動此層。

export class ProviderError extends Error {
  constructor(
    readonly provider: "groq" | "anthropic" | "azure" | "google",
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
}
/** 串流 LLM：逐段 yield 文字；結束時 return stop_reason。 */
export type Llm = (req: LlmRequest) => AsyncGenerator<string, string | null, void>;

export interface TtsRequest {
  text: string;
  voice: string;
  rate: string; // SSML prosody rate，例如 "0%"、"-10%"
}
/** 回傳 MP3（16kHz/32kbps/mono）位元組串流。 */
export type Tts = (req: TtsRequest) => Promise<ReadableStream<Uint8Array>>;

export interface Providers {
  stt: Stt;
  llm: Llm;
  tts: Tts;
}
