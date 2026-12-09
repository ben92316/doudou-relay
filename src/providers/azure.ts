// TTS：Azure AI Speech Neural（輸出 16kHz 32kbps mono MP3，與計費公式一致）。
import { classifyStatus, fetchHeadersWithin, ProviderError, TIMEOUTS, type Tts } from "./types";

export const AZURE_REGION_RE = /^[a-z0-9]{3,32}$/;

function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);
}

/** 句與句之間的停頓（毫秒）。 */
export const SENTENCE_GAP_MS = 200;

/** speakLang：多語聲音（*Multilingual*）可用 <lang> 指定口音，例如 zh-TW。 */
export function ssml(text: string, voice: string, rate: string, speakLang?: string, gapMs = SENTENCE_GAP_MS): string {
  const lang = voice.slice(0, 5);
  let body = `<prosody rate="${rate}">${escapeXml(text)}</prosody>`;
  if (speakLang) body = `<lang xml:lang="${speakLang}">${body}</lang>`;
  // 逐句合成再串接：Azure 預設每段前後各加靜音，串起來句間會空 1–1.5 秒 → 改為開頭 0、結尾固定短停頓。
  const sil = `<mstts:silence type="Leading-exact" value="0ms"/><mstts:silence type="Tailing-exact" value="${gapMs}ms"/><mstts:silence type="Sentenceboundary-exact" value="${gapMs}ms"/>`;
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${lang}"><voice name="${voice}">${sil}${body}</voice></speak>`;
}

export interface AzureVoiceOverride {
  zhVoice?: string; // 取代豆豆預設中文聲音，例：zh-CN-XiaoyouMultilingualNeural
  zhLang?: string; // 搭配多語聲音指定口音，例：zh-TW
  zhRate?: string; // 例："+10%"
  gapMs?: number; // 句間停頓（毫秒）
  pcm?: boolean; // true：輸出 raw 16kHz/16-bit/mono PCM（WebSocket Profile B）；預設 MP3 32kbps
}

export function azureTts(apiKey: string, region: string, fetcher: typeof fetch = fetch, ov: AzureVoiceOverride = {}): Tts {
  if (!AZURE_REGION_RE.test(region)) throw new ProviderError("azure", "auth", "invalid region");
  return async (req) => {
    let { voice, rate } = req;
    const { text } = req;
    let speakLang: string | undefined;
    if (voice === ZH_VOICE.doudou) {
      if (ov.zhVoice) voice = ov.zhVoice;
      if (ov.zhRate) rate = ov.zhRate;
      speakLang = ov.zhLang;
    }
    let res: Response;
    try {
      res = await fetchHeadersWithin(fetcher, `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
        method: "POST",
        headers: {
          "ocp-apim-subscription-key": apiKey,
          "content-type": "application/ssml+xml",
          "x-microsoft-outputformat": ov.pcm ? "raw-16khz-16bit-mono-pcm" : "audio-16khz-32kbitrate-mono-mp3",
          "user-agent": "doudou-gateway",
        },
        body: ssml(text, voice, rate, speakLang, ov.gapMs),
        signal: req.signal,
      }, TIMEOUTS.ttsHeaders);
    } catch (e) {
      throw new ProviderError("azure", "unavailable", String(e));
    }
    if (!res.ok || !res.body) throw classifyStatus("azure", res.status, await res.text().catch(() => ""));
    return res.body;
  };
}

/** BYOK 驗證：換發 token（不產生合成費用）。 */
export async function verifyAzureKey(apiKey: string, region: string, fetcher: typeof fetch = fetch): Promise<boolean> {
  if (!AZURE_REGION_RE.test(region)) return false;
  const r = await fetcher(`https://${region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`, {
    method: "POST",
    headers: { "ocp-apim-subscription-key": apiKey, "content-length": "0" },
    signal: AbortSignal.timeout(TIMEOUTS.verify),
  });
  if (r.status === 401 || r.status === 403) return false;
  if (!r.ok) throw new Error(`azure ${r.status}`);
  return true;
}

// ---------- 聲音選擇 ----------

const ZH_VOICE: Record<string, string> = {
  doudou: "zh-TW-HsiaoYuNeural",
  bobo: "zh-TW-YunJheNeural",
  astronaut: "zh-TW-HsiaoChenNeural",
};
export const EN_VOICE = "en-US-AnaNeural";

/** english 模式下，以拉丁字母為主的句子用美式童聲（0.9x），其餘用台灣中文聲音。 */
export function pickVoice(sentence: string, mode: string, persona: string): { voice: string; rate: string } {
  if (mode === "english") {
    const latin = (sentence.match(/[A-Za-z]/g) ?? []).length;
    const cjk = (sentence.match(/[㐀-鿿]/g) ?? []).length;
    if (latin > cjk * 2) return { voice: EN_VOICE, rate: "-10%" };
  }
  return { voice: ZH_VOICE[persona] ?? ZH_VOICE.doudou!, rate: "0%" };
}
