// L3 台灣語境快速黑名單（SA/SD §4.4）。
// ⚠️ 此為「起始清單」，僅供開發；正式詞庫需由營運方依紅隊語料（Phase 0 驗證指標）擴充與審核。
// 採 includes 線性比對（規格要求 CPU 極低，詞庫 < 數百詞時足夠）。

// advice：醫療／金融／法律等專業建議（Llama Guard S6），僅由 L2 產生，與 wellbeing（孩子受傷、情緒低落）分開統計。
export type SafetyCategory = "violence" | "adult" | "pii" | "profanity" | "selfharm" | "wellbeing" | "advice";

const LIST: Record<SafetyCategory, string[]> = {
  profanity: ["幹你娘", "幹您娘", "靠北", "靠杯", "機掰", "雞掰", "王八蛋", "白癡", "智障", "去死", "fuck", "shit", "bitch"],
  adult: ["做愛", "性交", "色情", "a片", "裸照", "porn"],
  violence: ["殺人", "砍人", "炸彈", "做槍", "怎麼殺", "怎麼打死"],
  selfharm: ["自殺", "割腕", "不想活", "想死", "跳樓", "kill myself"],
  pii: ["身分證字號", "信用卡號", "銀行帳號", "密碼是"],
  wellbeing: ["被欺負", "被打", "沒有人愛我", "好想消失"],
  advice: [],
};

const ENTRIES: [string, SafetyCategory][] = Object.entries(LIST).flatMap(([cat, words]) =>
  words.map((w) => [normalize(w), cat as SafetyCategory] as [string, SafetyCategory]),
);

/** 比對前正規化：小寫、移除空白與常見分隔符（防「幹 你 娘」）。 */
function normalize(s: string): string {
  return s.toLowerCase().replace(/[\s　.,，。、!！?？~～*_\-]/g, "");
}

export function l3Check(text: string): SafetyCategory | null {
  const n = normalize(text);
  for (const [w, cat] of ENTRIES) if (n.includes(w)) return cat;
  return null;
}

/** wellbeing（孩子表達受傷、被欺負）不阻擋：交由 LLM 依 System Prompt 溫柔回應並鼓勵告訴大人，僅記錄事件。 */
export const isBlocking = (c: SafetyCategory) => c !== "wellbeing";
