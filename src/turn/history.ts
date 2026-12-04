// 對話歷史驗證（cloud 與 relay 共用）：時效、turn_sig、L3，並排除安全短路輪次。
import { verifyTurn } from "../protocol/crypto";
import type { HistoryTurn } from "../protocol/envelope";
import { SAFE_PHRASES } from "../prompts/system";
import { isBlocking, l3Check } from "../safety/blacklist";

export const HISTORY_MAX_AGE = 1800;
const SAFE_SET = new Set<string>(Object.values(SAFE_PHRASES));

/**
 * 回傳可放進 LLM 的歷史輪次。
 * 安全短路輪次（a 為 SAFE_PHRASES 之一）即使 turn_sig 合法也排除：
 * 該輪的 u 已被 L1/L2/L3 擋下，不可藉合法簽章重新注入對話。
 */
export async function verifiedHistory(turnKey: CryptoKey, deviceId: string, history: HistoryTurn[], nowSec: number): Promise<HistoryTurn[]> {
  const out: HistoryTurn[] = [];
  for (const h of history) {
    if (nowSec - h.ts > HISTORY_MAX_AGE || h.ts > nowSec + 300) continue;
    if (SAFE_SET.has(h.a.trim())) continue;
    if (!(await verifyTurn(turnKey, { device_id: deviceId, ts: h.ts, u: h.u, a: h.a, mode: h.mode }, h.sig))) continue;
    const c = l3Check(h.u + "\n" + h.a);
    if (c && isBlocking(c)) continue;
    out.push(h);
  }
  return out;
}
