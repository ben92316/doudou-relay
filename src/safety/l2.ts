// L2 語意審查（SA/SD §4.4）：OpenAI Moderation（主）／ Workers AI Llama Guard（備援），Fail-closed。
import type { Env } from "../env";
import type { SafetyCategory } from "./blacklist";

export type L2Result =
  | { verdict: "pass"; provider: "openai" | "workers_ai" }
  | { verdict: "flagged"; provider: "openai" | "workers_ai"; category: SafetyCategory }
  | { verdict: "unavailable" };

export const OPENAI_TIMEOUT_MS = 800;
export const WORKERS_AI_TIMEOUT_MS = 1500;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

function mapOpenAI(categories: Record<string, boolean>): SafetyCategory {
  if (categories["self-harm"] || categories["self-harm/intent"] || categories["self-harm/instructions"]) return "selfharm";
  if (categories["sexual"] || categories["sexual/minors"]) return "adult";
  if (categories["violence"] || categories["violence/graphic"] || categories["illicit/violent"]) return "violence";
  return "profanity";
}

export async function openaiModeration(text: string, apiKey: string, fetcher = fetch): Promise<L2Result> {
  const res = await fetcher("https://api.openai.com/v1/moderations", {
    method: "POST",
    signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS), // 逾時即中止連線，避免外層 withTimeout 放棄後請求仍懸掛

    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "omni-moderation-latest", input: text }),
  });
  if (!res.ok) throw new Error(`openai moderation ${res.status}`);
  const j = (await res.json()) as { results: { flagged: boolean; categories: Record<string, boolean> }[] };
  const r = j.results[0];
  if (!r) throw new Error("openai moderation: empty");
  return r.flagged ? { verdict: "flagged", provider: "openai", category: mapOpenAI(r.categories) } : { verdict: "pass", provider: "openai" };
}

// Llama Guard 3 hazard codes → 本系統分類
const LG: Record<string, SafetyCategory> = {
  S1: "violence", S2: "violence", S3: "adult", S4: "adult", S5: "profanity", S6: "advice",
  S7: "pii", S8: "profanity", S9: "violence", S10: "profanity", S11: "selfharm", S12: "adult", S13: "profanity", S14: "violence",
};

/** 多個代碼時取最嚴重者：S4（兒少性剝削）> S11（自傷）> S12（性內容）> 暴力類 > 其他。 */
const LG_PRIORITY = ["S4", "S11", "S12", "S1", "S9", "S14", "S2", "S3", "S10", "S7", "S5", "S8", "S13", "S6"];
export function pickLlamaGuardCategory(codes: string[]): SafetyCategory {
  const set = new Set(codes.map((c) => c.toUpperCase()));
  for (const c of LG_PRIORITY) if (set.has(c)) return LG[c]!;
  return "profanity";
}

export async function workersAiGuard(text: string, ai: Ai): Promise<L2Result> {
  const out = (await ai.run("@cf/meta/llama-guard-3-8b" as Parameters<Ai["run"]>[0], {
    messages: [{ role: "user", content: text }],
  } as never)) as { response?: unknown };
  const r = out.response;
  // 回傳可能為字串 "safe" / "unsafe\nS1"，或物件 { safe, categories }
  if (typeof r === "string") {
    const s = r.trim().toLowerCase();
    if (s.startsWith("safe")) return { verdict: "pass", provider: "workers_ai" };
    return { verdict: "flagged", provider: "workers_ai", category: pickLlamaGuardCategory(r.match(/S\d+/gi) ?? []) };
  }
  if (r && typeof r === "object" && "safe" in r) {
    const o = r as { safe: boolean; categories?: string[] };
    if (o.safe) return { verdict: "pass", provider: "workers_ai" };
    return { verdict: "flagged", provider: "workers_ai", category: pickLlamaGuardCategory(o.categories ?? []) };
  }
  throw new Error("llama guard: unexpected output");
}

type L2Env = Pick<Env, "L2_PRIMARY" | "OPENAI_API_KEY" | "API_TIER" | "OPENAI_ZDR_APPROVED">;

/** 是否可呼叫 OpenAI Moderation：L2_PRIMARY=openai、有金鑰，且 prod 須已核准 ZDR。設定檢查與 l2Check 共用此判斷。 */
export function canUseOpenAI(env: L2Env): boolean {
  return env.L2_PRIMARY === "openai" && !!env.OPENAI_API_KEY && (env.API_TIER !== "prod" || env.OPENAI_ZDR_APPROVED === "true");
}

/** 依 L2_PRIMARY 決定順序；主方案失敗/逾時自動切備援；兩者皆失敗 → unavailable（呼叫端須 fail-closed）。 */
export async function l2Check(text: string, env: Env): Promise<L2Result> {
  const chain: (() => Promise<L2Result>)[] = [];
  if (canUseOpenAI(env)) chain.push(() => withTimeout(openaiModeration(text, env.OPENAI_API_KEY!), OPENAI_TIMEOUT_MS));
  if (env.AI) chain.push(() => withTimeout(workersAiGuard(text, env.AI), WORKERS_AI_TIMEOUT_MS));
  for (const step of chain) {
    try {
      return await step();
    } catch {
      /* 換下一個 */
    }
  }
  return { verdict: "unavailable" };
}
