// STT：Groq Whisper Large v3 Turbo。
import { classifyStatus, ProviderError, TIMEOUTS, type Stt } from "./types";

export function groqStt(apiKey: string, fetcher: typeof fetch = fetch): Stt {
  return async (wav, lang) => {
    const form = new FormData();
    form.append("file", new Blob([wav], { type: "audio/wav" }), "turn.wav");
    form.append("model", "whisper-large-v3-turbo");
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");
    if (lang) form.append("language", lang);
    let res: Response;
    try {
      res = await fetcher("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(TIMEOUTS.stt),
      });
    } catch (e) {
      throw new ProviderError("groq", "unavailable", String(e));
    }
    if (!res.ok) throw classifyStatus("groq", res.status, await res.text().catch(() => ""));
    const j = (await res.json()) as { text?: string; duration?: number };
    const d = Number(j.duration);
    return { text: (j.text ?? "").trim(), durationSec: Number.isFinite(d) && d > 0 ? d : 0 };
  };
}

/** BYOK 驗證：列出模型（不產生費用）。 */
export async function verifyGroqKey(apiKey: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  const r = await fetcher("https://api.groq.com/openai/v1/models", {
    headers: { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(TIMEOUTS.verify),
  });
  if (r.status === 401 || r.status === 403) return false;
  if (!r.ok) throw new Error(`groq ${r.status}`);
  return true;
}
