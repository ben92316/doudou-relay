// TTS：Azure AI Speech Neural（輸出 16kHz 32kbps mono MP3，與計費公式一致）。
import { classifyStatus, ProviderError, type Tts } from "./types";

export const AZURE_REGION_RE = /^[a-z0-9]{3,32}$/;

function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);
}

export function ssml(text: string, voice: string, rate: string): string {
  const lang = voice.slice(0, 5);
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><voice name="${voice}"><prosody rate="${rate}">${escapeXml(text)}</prosody></voice></speak>`;
}

export function azureTts(apiKey: string, region: string, fetcher: typeof fetch = fetch): Tts {
  if (!AZURE_REGION_RE.test(region)) throw new ProviderError("azure", "auth", "invalid region");
  return async ({ text, voice, rate }) => {
    let res: Response;
    try {
      res = await fetcher(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
        method: "POST",
        headers: {
          "ocp-apim-subscription-key": apiKey,
          "content-type": "application/ssml+xml",
          "x-microsoft-outputformat": "audio-16khz-32kbitrate-mono-mp3",
          "user-agent": "doudou-gateway",
        },
        body: ssml(text, voice, rate),
      });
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
