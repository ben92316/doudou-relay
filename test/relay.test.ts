// relay 專屬：Device HMAC（DEVICES secret）、完全 BYOK 強制、設定檢查。
import { beforeEach, describe, expect, it } from "vitest";
import { _resetNonces } from "../src/auth";
import worker, { configProblems, readBody, readByok } from "../src/index";
import type { Env } from "../src/env";
import { hexToBytes } from "../src/protocol/bytes";
import { importHmacKey, signRequest } from "../src/protocol/crypto";
import { parseResponse } from "../src/protocol/tlv";

const DEV = "3f2a1c9e-0000-4000-8000-000000000001";
const SECRET = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const env = (over: Partial<Env> = {}): Env =>
  ({
    AI: {} as Ai,
    CLAUDE_MODEL: "m",
    L2_PRIMARY: "workers_ai",
    API_TIER: "dev",
    OPENAI_ZDR_APPROVED: "false",
    DEVICES: JSON.stringify({ [DEV]: SECRET }),
    TURN_SIG_KEY: "ab".repeat(32),
    ...over,
  }) as Env;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

let n = 0;
async function signed(method: string, path: string, body = new Uint8Array(0), headers: Record<string, string> = {}, secret = SECRET) {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = (++n).toString(16).padStart(16, "0");
  const sig = await signRequest(await importHmacKey(hexToBytes(secret)), { method, path, timestamp: ts, nonce, body });
  return new Request(`https://relay.example${path}`, {
    method,
    body: method === "GET" ? undefined : body,
    headers: { "x-device-id": DEV, "x-timestamp": ts, "x-nonce": nonce, "x-signature": sig, ...headers },
  });
}


function turnBody() {
    const ctxJson = new TextEncoder().encode('{"pet_persona":"doudou","history":[]}');
    const wav = new Uint8Array(44 + 3200);
    const dv = new DataView(wav.buffer);
    wav.set(new TextEncoder().encode("RIFF"), 0);
    dv.setUint32(4, 36 + 3200, true);
    wav.set(new TextEncoder().encode("WAVEfmt "), 8);
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, 16000, true);
    dv.setUint32(28, 32000, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    wav.set(new TextEncoder().encode("data"), 36);
    dv.setUint32(40, 3200, true);
    const body = new Uint8Array(8 + ctxJson.length + wav.length);
    body.set([0x44, 0x51, 0x01, 0x00]);
    new DataView(body.buffer).setUint32(4, ctxJson.length);
    body.set(ctxJson, 8);
    body.set(wav, 8 + ctxJson.length);
  return body;
}

const FULL = { "x-byok-groq-key": "g", "x-byok-anthropic-key": "a", "x-byok-azure-key": "z", "x-byok-azure-region": "eastasia" };
const err = async (r: Response) => ((await r.json()) as { error: string }).error;
const limiter = (ok: boolean) => ({ limit: async () => ({ success: ok }) }) as unknown as RateLimit;

beforeEach(() => _resetNonces());

describe("healthz / 設定檢查（R-2）", () => {
  it("未驗證的 healthz 不揭露 problems 明細", async () => {
    const ok = await worker.fetch(new Request("https://r/healthz"), env(), ctx);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, relay: true });
    const bad = await worker.fetch(new Request("https://r/healthz"), env({ TURN_SIG_KEY: "x", DEVICES: "" }), ctx);
    expect(bad.status).toBe(503);
    expect(await bad.json()).toEqual({ ok: false, relay: true });
  });
  it("DEVICES 必須是非空且合法的 JSON 物件", () => {
    expect(configProblems(env({ DEVICES: "not json" }))).toEqual(["DEVICES must be valid JSON"]);
    expect(configProblems(env({ DEVICES: "[]" }))).toEqual(["DEVICES must be a JSON object"]);
    expect(configProblems(env({ DEVICES: "{}" }))).toEqual(["DEVICES is empty"]);
    expect(configProblems(env({ DEVICES: JSON.stringify({ [DEV]: "short" }) }))).toEqual(["DEVICES has an invalid entry"]);
    expect(configProblems(env({ AI: undefined as unknown as Ai }))).toHaveLength(1);
  });
  it("configProblems 與 l2Check 的 OpenAI ZDR 判斷一致", async () => {
    const openaiOnly = { AI: undefined as unknown as Ai, L2_PRIMARY: "openai" as const, OPENAI_API_KEY: "k" };
    expect(configProblems(env({ ...openaiOnly, API_TIER: "dev" }))).toEqual([]);
    // prod 未核准 ZDR：l2Check 不會呼叫 OpenAI → 沒有可用 L2，healthz 必須回 503
    expect(configProblems(env({ ...openaiOnly, API_TIER: "prod" }))).toHaveLength(1);
    expect((await worker.fetch(new Request("https://r/healthz"), env({ ...openaiOnly, API_TIER: "prod" }), ctx)).status).toBe(503);
    expect(configProblems(env({ ...openaiOnly, API_TIER: "prod", OPENAI_ZDR_APPROVED: "true" }))).toEqual([]);
    // 有 Workers AI 時 prod 未核准 ZDR 仍可用（退回 Llama Guard）
    expect(configProblems(env({ L2_PRIMARY: "openai", OPENAI_API_KEY: "k", API_TIER: "prod" }))).toEqual([]);
  });
});

describe("authenticate 錯誤路徑", () => {
  const status = async (r: Request, e = env()) => {
    const res = await worker.fetch(r, e, ctx);
    return [res.status, res.status === 200 ? "" : await err(res)];
  };
  it("正確簽章 → 200", async () => {
    const r = await worker.fetch(await signed("GET", "/v1/device/status"), env(), ctx);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ relay: true, consent: true });
  });
  it("缺標頭／時鐘偏差／未知裝置／簽章錯誤", async () => {
    expect(await status(new Request("https://r/v1/device/status"))).toEqual([401, "BAD_AUTH_HEADERS"]);
    const skew = await signed("GET", "/v1/device/status");
    const h = new Headers(skew.headers);
    h.set("x-timestamp", String(Math.floor(Date.now() / 1000) - 1000));
    expect(await status(new Request(skew.url, { headers: h }))).toEqual([401, "CLOCK_SKEW"]);
    const other = "3f2a1c9e-0000-4000-8000-000000000002";
    expect(await status(await signed("GET", "/v1/device/status"), env({ DEVICES: JSON.stringify({ [other]: SECRET }) }))).toEqual([401, "UNKNOWN_DEVICE"]);
    expect(await status(await signed("GET", "/v1/device/status", undefined, {}, "ff".repeat(32)))).toEqual([401, "BAD_SIGNATURE"]);
  });
  it("同一請求重送 → REPLAY（workers.dev 上靠 in-isolate 去重）", async () => {
    const r = await signed("GET", "/v1/device/status");
    expect((await worker.fetch(r.clone(), env(), ctx)).status).toBe(200);
    expect(await status(r)).toEqual([401, "REPLAY"]);
  });
  it("未通過標頭檢查時不讀 body", async () => {
    let pulled = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const req = new Request("https://r/v1/byok/verify", { method: "POST", body: big, duplex: "half" } as RequestInit);
    expect((await worker.fetch(req, env(), ctx)).status).toBe(401);
    expect(pulled).toBeLessThanOrEqual(1);
  });
  it("已驗證標頭但 body 超大且無 Content-Length → 413", async () => {
    const s = await signed("POST", "/v1/byok/verify");
    const big = new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(new Uint8Array(64 * 1024)) });
    const req = new Request(s.url, { method: "POST", headers: s.headers, body: big, duplex: "half" } as RequestInit);
    expect((await worker.fetch(req, env(), ctx)).status).toBe(413);
  });
});

describe("BYOK 錯誤碼（R-2）", () => {
  it("readByok：全無 null、半套 partial、完整物件", () => {
    expect(readByok(new Headers())).toBeNull();
    expect(readByok(new Headers({ ...FULL, "x-byok-azure-key": "" }))).toBe("partial");
    expect(readByok(new Headers({ ...FULL, "x-byok-azure-region": "East Asia" }))).toBe("partial");
    expect(readByok(new Headers(FULL))).toEqual({ groq: "g", anthropic: "a", azure: "z", region: "eastasia" });
  });
  it("/v1/chat/turn：全無 BYOK_REQUIRED、半套 BYOK_INCOMPLETE、超過速率 TLV RATE_LIMITED", async () => {
    const b = turnBody();
    expect(await err(await worker.fetch(await signed("POST", "/v1/chat/turn", b), env(), ctx))).toBe("BYOK_REQUIRED");
    expect(await err(await worker.fetch(await signed("POST", "/v1/chat/turn", b, { "x-byok-groq-key": "g" }), env(), ctx))).toBe("BYOK_INCOMPLETE");
    const r = await worker.fetch(await signed("POST", "/v1/chat/turn", b, FULL), env({ RL_TURN: limiter(false) }), ctx);
    expect(r.status).toBe(200);
    const ev = parseResponse(new Uint8Array(await r.arrayBuffer())).events;
    expect(ev).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode(ev[0]!.payload)).code).toBe("RATE_LIMITED");
  });
  it("/v1/byok/verify：全無 BYOK_REQUIRED、半套 BYOK_INCOMPLETE、超過速率 429", async () => {
    expect(await err(await worker.fetch(await signed("POST", "/v1/byok/verify"), env(), ctx))).toBe("BYOK_REQUIRED");
    expect(await err(await worker.fetch(await signed("POST", "/v1/byok/verify", undefined, { "x-byok-groq-key": "g" }), env(), ctx))).toBe("BYOK_INCOMPLETE");
    expect((await worker.fetch(await signed("POST", "/v1/byok/verify", undefined, FULL), env({ RL_VERIFY: limiter(false) }), ctx)).status).toBe(429);
  });
});

describe("其他端點", () => {
  it("consent 一律 ok；無 OTA、註冊、回報", async () => {
    const c = await worker.fetch(await signed("POST", "/v1/device/consent", new TextEncoder().encode('{"consent_version":"1","agreed":true}')), env(), ctx);
    expect(await c.json()).toEqual({ ok: true });
    expect((await worker.fetch(await signed("GET", "/v1/ota/manifest"), env(), ctx)).status).toBe(204);
    expect((await worker.fetch(await signed("POST", "/v1/report"), env(), ctx)).status).toBe(501);
    expect((await worker.fetch(new Request("https://r/v1/device/register", { method: "POST" }), env(), ctx)).status).toBe(501);
  });
  it("readBody 無 Content-Length 時串流計數，超過上限即中止並回 null", async () => {
    let pulled = 0;
    let cancelled = false;
    const big = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        if (pulled > 1000) return c.close(); // 若未中止會讀到 4 MB
        c.enqueue(new Uint8Array(4096));
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request("https://r/x", { method: "POST", body: big, duplex: "half" } as RequestInit);
    expect(await readBody(req, 10_000)).toBeNull();
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(10);
    const ok = await readBody(new Request("https://r/x", { method: "POST", body: new Uint8Array([1, 2, 3]) }), 10);
    expect(ok && [...ok]).toEqual([1, 2, 3]);
  });
});
