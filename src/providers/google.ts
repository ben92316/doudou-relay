// TTS：Google Cloud Text-to-Speech（Gemini-TTS 模型）。
// ⚠️ 只能走 Cloud TTS API（texttospeech.googleapis.com，Google Cloud 條款）；
//    不可改用 Gemini API / AI Studio 金鑰——其附加條款禁止用於針對未滿 18 歲者的服務。
// 輸出 MP3 16kHz（Cloud TTS MP3 固定 32kbps），與計費公式 mp3_bytes×8/32000 一致。
import { googleAccessToken } from "./gauth";
import { classifyStatus, ProviderError, type Tts, type TtsRequest } from "./types";

/** 認證：服務帳戶 JSON（建議；Gemini-TTS 需要）或 API 金鑰。 */
export type GoogleAuth = { saJson: string } | { apiKey: string };

export interface GoogleTtsConfig {
  model: string; // 例：gemini-2.5-flash-lite-preview-tts
  zhLang: string; // 例：cmn-TW
  zhPrompt: string; // 中文語氣指示
  encoding?: "MP3" | "OGG_OPUS" | "LINEAR16"; // 預設 MP3（裝置協定）；其他僅供 dev 試驗
  enPrompt: string; // 英文（english 模式慢速）語氣指示
}

export const GOOGLE_TTS_DEFAULTS: GoogleTtsConfig = {
  model: "gemini-2.5-flash-lite-preview-tts",
  zhLang: "cmn-TW",
  zhPrompt: "用台灣口音的國語，像溫柔又有活力的幼兒園老師在跟三到八歲的小朋友說話，語氣親切、自然，語速正常偏輕快。",
  enPrompt: "Speak like a warm, friendly teacher talking to a young child learning English: clear, slightly slow, cheerful.",
};

/** Azure 聲音名 → Gemini 聲音名（pipeline 仍以 pickVoice 選 Azure 名稱，這裡對應過去）。 */
const VOICE_MAP: Record<string, string> = {
  "zh-TW-HsiaoYuNeural": "Leda", // 豆豆：年輕、柔和
  "zh-TW-YunJheNeural": "Puck", // 波波：活潑男聲
  "zh-TW-HsiaoChenNeural": "Zephyr", // 太空人：明亮
  "en-US-AnaNeural": "Leda",
};

/** 例：cmn-TW-Wavenet-A、cmn-TW-Standard-B、cmn-CN-Chirp3-HD-Leda */
export const CLASSIC_VOICE_RE = /^[a-z]{2,3}-[A-Z]{2}-(Standard|Wavenet|Neural2|Chirp3-HD|Chirp-HD)-[A-Za-z]+$/;

/** Azure 名稱 → 對應表；本身就是 Gemini 聲音名（如 "Kore"）則直接用。 */
function geminiVoice(v: string): string {
  return VOICE_MAP[v] ?? (/^[A-Z][a-z]{2,20}$/.test(v) ? v : "Leda");
}

export function googleRequestBody(req: TtsRequest, cfg: GoogleTtsConfig) {
  const en = req.voice.startsWith("en-");
  const classic = CLASSIC_VOICE_RE.test(req.voice);
  return {
    input: classic ? { text: req.text } : { prompt: en ? cfg.enPrompt : cfg.zhPrompt, text: req.text },
    voice: CLASSIC_VOICE_RE.test(req.voice)
      ? // 傳統 Cloud TTS 聲音（Standard / WaveNet / Neural2 / Chirp3-HD）：不帶 modelName、不吃 prompt
        { languageCode: req.voice.split("-").slice(0, 2).join("-"), name: req.voice }
      : { languageCode: en ? "en-US" : cfg.zhLang, name: geminiVoice(req.voice), modelName: cfg.model },
    audioConfig: { audioEncoding: cfg.encoding ?? "MP3", sampleRateHertz: 16000 },
  };
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function googleTts(auth: GoogleAuth, cfg: GoogleTtsConfig, fetcher: typeof fetch = fetch): Tts {
  return async (req) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if ("apiKey" in auth) headers["x-goog-api-key"] = auth.apiKey;
    else headers.authorization = `Bearer ${await googleAccessToken(auth.saJson, fetcher)}`;
    let res: Response;
    try {
      res = await fetcher("https://texttospeech.googleapis.com/v1/text:synthesize", {
        method: "POST",
        headers,
        body: JSON.stringify(googleRequestBody(req, cfg)),
      });
    } catch (e) {
      throw new ProviderError("google", "unavailable", String(e));
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.warn("google tts", res.status, body.slice(0, 300));
      const err = classifyStatus("google", res.status, body);
      // 附上 Google 錯誤訊息摘要（僅記錄/開發試聽用；不會送到裝置）
      const msg = (() => {
        try {
          return String((JSON.parse(body) as { error?: { message?: string } }).error?.message ?? "");
        } catch {
          return body;
        }
      })().slice(0, 300);
      throw new ProviderError("google", err.kind, `${err.message}: ${msg}`);
    }
    const j = (await res.json().catch(() => null)) as { audioContent?: string } | null;
    if (!j?.audioContent) throw new ProviderError("google", "unavailable", "google tts: empty audio");
    const bytes = b64ToBytes(j.audioContent);
    return new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    });
  };
}

/** 主供應商失敗（任何 ProviderError）時，該句改用備援，避免整輪無聲。 */
export function withFallback(primary: Tts, backup: Tts): Tts {
  return async (req) => {
    try {
      return await primary(req);
    } catch (e) {
      console.warn("tts primary failed, using backup:", e instanceof Error ? e.message : e);
      return backup(req);
    }
  };
}

export function googleAuthFromEnv(env: { GOOGLE_SA_KEY_JSON?: string; GOOGLE_TTS_API_KEY?: string }): GoogleAuth | null {
  if (env.GOOGLE_SA_KEY_JSON) return { saJson: env.GOOGLE_SA_KEY_JSON };
  if (env.GOOGLE_TTS_API_KEY) return { apiKey: env.GOOGLE_TTS_API_KEY };
  return null;
}
