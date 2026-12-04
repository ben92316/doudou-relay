// L2 語意審查：Llama Guard 分類對應、OpenAI 逾時中止、OpenAI 可用性判斷（與 relay 設定檢查共用）。
import { describe, expect, it } from "vitest";
import { canUseOpenAI, openaiModeration, workersAiGuard } from "../src/safety/l2";

const fakeAi = (response: unknown) => ({ run: async () => ({ response }) }) as unknown as Ai;

describe("workersAiGuard", () => {
  it("S6（專業建議）對應 advice，不歸入 wellbeing", async () => {
    expect(await workersAiGuard("x", fakeAi("unsafe\nS6"))).toEqual({ verdict: "flagged", provider: "workers_ai", category: "advice" });
    expect(await workersAiGuard("x", fakeAi({ safe: false, categories: ["S6"] }))).toMatchObject({ category: "advice" });
  });
  it("S11 → selfharm；safe → pass", async () => {
    expect(await workersAiGuard("x", fakeAi("unsafe\nS11"))).toMatchObject({ category: "selfharm" });
    expect(await workersAiGuard("x", fakeAi("safe"))).toEqual({ verdict: "pass", provider: "workers_ai" });
  });
});

describe("openaiModeration", () => {
  it("fetch 帶逾時 AbortSignal", async () => {
    let init: RequestInit | undefined;
    const fetcher = (async (_u: string, i: RequestInit) => {
      init = i;
      return new Response(JSON.stringify({ results: [{ flagged: false, categories: {} }] }));
    }) as unknown as typeof fetch;
    expect(await openaiModeration("hi", "k", fetcher)).toEqual({ verdict: "pass", provider: "openai" });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("canUseOpenAI", () => {
  const base = { L2_PRIMARY: "openai" as const, OPENAI_API_KEY: "k", API_TIER: "dev" as const, OPENAI_ZDR_APPROVED: "false" };
  it("dev 有金鑰即可", () => expect(canUseOpenAI(base)).toBe(true));
  it("prod 未核准 ZDR → 不可用", () => expect(canUseOpenAI({ ...base, API_TIER: "prod" })).toBe(false));
  it("prod 已核准 ZDR → 可用", () => expect(canUseOpenAI({ ...base, API_TIER: "prod", OPENAI_ZDR_APPROVED: "true" })).toBe(true));
  it("無金鑰或 L2_PRIMARY=workers_ai → 不可用", () => {
    expect(canUseOpenAI({ ...base, OPENAI_API_KEY: undefined })).toBe(false);
    expect(canUseOpenAI({ ...base, L2_PRIMARY: "workers_ai" })).toBe(false);
  });
});
