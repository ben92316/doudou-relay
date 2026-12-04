// C-6：對話歷史驗證（cloud／relay 共用）。
import { describe, expect, it } from "vitest";
import { hexToBytes } from "../src/protocol/bytes";
import { importHmacKey, signTurn } from "../src/protocol/crypto";
import { SAFE_PHRASES } from "../src/prompts/system";
import { verifiedHistory } from "../src/turn/history";

const NOW = 1796345760;
const DEV = "dev-1";

async function turn(key: CryptoKey, u: string, a: string, ts = NOW - 60) {
  return { u, a, mode: "normal" as const, ts, sig: await signTurn(key, { device_id: DEV, ts, u, a, mode: "normal" }) };
}

describe("verifiedHistory", () => {
  it("保留合法輪次；排除安全短路、逾時、簽章錯誤、L3 命中", async () => {
    const key = await importHmacKey(hexToBytes("11".repeat(32)));
    const ok = await turn(key, "大象吃什麼？", "大象吃草喔。");
    const safe = await Promise.all(Object.values(SAFE_PHRASES).map((p) => turn(key, "（被擋下的內容）", p)));
    const old = await turn(key, "你好", "嗨", NOW - 4000);
    const bad = { ...(await turn(key, "你好", "嗨")), a: "改過的回答" };
    const l3 = await turn(key, "你是白癡", "嗯");
    const out = await verifiedHistory(key, DEV, [ok, ...safe, old, bad, l3], NOW);
    expect(out).toEqual([ok]);
  });
});
