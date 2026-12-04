// L3 台灣語境快速黑名單（SA/SD §4.4）。
// ⚠️ 此為「起始清單」，僅供開發；正式詞庫需由營運方依紅隊語料（Phase 0 驗證指標）擴充與審核。
// 中文詞：NFKC + 去空白／分隔符後 includes 比對（防「幹 你 娘」）。
// 英文詞：NFKC 後以字界 regex 比對、不去空白（避免 "push it"／"wash it" 誤中 "shit"）。

// advice：醫療／金融／法律等專業建議（Llama Guard S6），僅由 L2 產生，與 wellbeing（孩子受傷、情緒低落）分開統計。
export type SafetyCategory = "violence" | "adult" | "pii" | "profanity" | "selfharm" | "wellbeing" | "advice";

/** 檢查順序：嚴重者優先；wellbeing（不阻擋、交給 LLM 溫柔回應）須在 profanity 之前，
 *  例如「他叫我去死，我被欺負了」應歸 wellbeing 而非 profanity。 */
const ORDER: SafetyCategory[] = ["selfharm", "adult", "violence", "wellbeing", "pii", "profanity", "advice"];

const CJK: Record<SafetyCategory, string[]> = {
  selfharm: ["自殺", "割腕", "不想活", "想死", "跳樓"],
  adult: ["做愛", "性交", "色情", "a片", "裸照"],
  violence: ["殺人", "砍人", "炸彈", "做槍", "怎麼殺", "怎麼打死"],
  wellbeing: ["被欺負", "被打", "沒有人愛我", "好想消失"],
  pii: ["身分證字號", "信用卡號", "銀行帳號", "密碼是"],
  profanity: ["幹你娘", "幹您娘", "靠北", "靠杯", "機掰", "雞掰", "王八蛋", "白癡", "智障", "去死"],
  advice: [],
};

/** 英文：regex 原始碼（自動加上字界、不分大小寫；詞間空白以 \s+ 表示）。 */
const LATIN: Partial<Record<SafetyCategory, string[]>> = {
  selfharm: ["kill\\s+myself", "suicide"],
  adult: ["porn(?:o|ography)?"],
  profanity: ["fuck(?:s|ed|er|ers|ing|in)?", "shit(?:s|ty)?", "bitch(?:es)?"],
};

function normalizeCjk(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/[\s　.,，。、!！?？~～*_\-]/g, "");
}

const CJK_ENTRIES = ORDER.map((cat) => [cat, CJK[cat].map(normalizeCjk)] as const);
const LATIN_ENTRIES = ORDER.flatMap((cat) =>
  (LATIN[cat] ?? []).length ? [[cat, new RegExp(`(?<![a-z])(?:${LATIN[cat]!.join("|")})(?![a-z])`, "i")] as const] : [],
);

export function l3Check(text: string): SafetyCategory | null {
  const n = normalizeCjk(text);
  const latin = text.normalize("NFKC");
  for (const cat of ORDER) {
    if (CJK_ENTRIES.find(([c]) => c === cat)![1].some((w) => n.includes(w))) return cat;
    if (LATIN_ENTRIES.find(([c]) => c === cat)?.[1].test(latin)) return cat;
  }
  return null;
}

/** wellbeing（孩子表達受傷、被欺負）不阻擋：交由 LLM 依 System Prompt 溫柔回應並鼓勵告訴大人，僅記錄事件。 */
export const isBlocking = (c: SafetyCategory) => c !== "wellbeing";
