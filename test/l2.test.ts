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

import { pickLlamaGuardCategory } from "../src/safety/l2";
import { l3Check } from "../src/safety/blacklist";

describe("Llama Guard 多代碼（C-13）", () => {
  it("取最嚴重類別", async () => {
    expect(pickLlamaGuardCategory(["S6", "S11"])).toBe("selfharm");
    expect(pickLlamaGuardCategory(["S1", "S4"])).toBe("adult");
    expect(pickLlamaGuardCategory(["S10", "S12"])).toBe("adult");
    expect(pickLlamaGuardCategory(["S99"])).toBe("profanity");
    expect(await workersAiGuard("x", fakeAi("unsafe\nS6,S11"))).toMatchObject({ category: "selfharm" });
    expect(await workersAiGuard("x", fakeAi({ safe: false, categories: ["S10", "S4"] }))).toMatchObject({ category: "adult" });
  });
});

describe("l3Check（C-12）", () => {
  it("英文以字界比對，不誤中 push it / wash it", () => {
    expect(l3Check("push it")).toBeNull();
    expect(l3Check("wash it please")).toBeNull();
    expect(l3Check("Oh shit!")).toBe("profanity");
    expect(l3Check("fucking")).toBe("profanity");
    expect(l3Check("I want to kill  myself")).toBe("selfharm");
  });
  it("NFKC：全形字母與中文分隔仍可命中", () => {
    expect(l3Check("ＦＵＣＫ")).toBe("profanity");
    expect(l3Check("看Ａ片")).toBe("adult");
    expect(l3Check("幹 你 娘")).toBe("profanity");
  });
  it("wellbeing 優先於 profanity；selfharm 最優先", () => {
    expect(l3Check("他叫我去死，我被欺負了")).toBe("wellbeing");
    expect(l3Check("我被欺負了，好想自殺")).toBe("selfharm");
  });
});
