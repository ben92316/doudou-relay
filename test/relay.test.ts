// relay 專屬：Device HMAC（DEVICES secret）、完全 BYOK 強制、設定檢查。
import { describe, expect, it } from "vitest";
import worker, { configProblems, readByok } from "../src/index";
import type { Env } from "../src/env";
import { hexToBytes } from "../src/protocol/bytes";
import { importHmacKey, signRequest } from "../src/protocol/crypto";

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

describe("relay", () => {
  it("healthz reports config problems", async () => {
    const ok = await worker.fetch(new Request("https://r/healthz"), env(), ctx);
    expect(ok.status).toBe(200);
    const bad = await worker.fetch(new Request("https://r/healthz"), env({ TURN_SIG_KEY: "x", DEVICES: "" }), ctx);
    expect(bad.status).toBe(503);
    expect(configProblems(env({ AI: undefined as unknown as Ai }))).toHaveLength(1);
  });

  it("accepts a correctly signed request and rejects wrong secret / unknown device", async () => {
    const r = await worker.fetch(await signed("GET", "/v1/device/status"), env(), ctx);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ relay: true, consent: true });
    const wrong = await worker.fetch(await signed("GET", "/v1/device/status", undefined, {}, "ff".repeat(32)), env(), ctx);
    expect(wrong.status).toBe(401);
    const unknown = await worker.fetch(await signed("GET", "/v1/device/status"), env({ DEVICES: "{}" }), ctx);
    expect(((await unknown.json()) as { error: string }).error).toBe("UNKNOWN_DEVICE");
  });

  it("has no OTA, registration or reports", async () => {
    expect((await worker.fetch(await signed("GET", "/v1/ota/manifest"), env(), ctx)).status).toBe(204);
    expect((await worker.fetch(new Request("https://r/v1/device/register", { method: "POST" }), env(), ctx)).status).toBe(501);
  });

  it("requires all four BYOK headers", async () => {
    const full = { "x-byok-groq-key": "g", "x-byok-anthropic-key": "a", "x-byok-azure-key": "z", "x-byok-azure-region": "eastasia" };
    expect(readByok(new Headers(full))).not.toBeNull();
    expect(readByok(new Headers({ ...full, "x-byok-azure-key": "" }))).toBeNull();
    expect(readByok(new Headers({ ...full, "x-byok-azure-region": "East Asia" }))).toBeNull();
    // 合法封裝但缺 BYOK → 400（不會呼叫任何供應商）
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
    const r = await worker.fetch(await signed("POST", "/v1/chat/turn", body), env(), ctx);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toBe("BYOK_REQUIRED");
  });
});
