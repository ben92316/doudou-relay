// doudou-relay 進入點：個人自架、完全 BYOK（SA/SD §5.3）。
// 隱私：禁止 console.log 請求標頭、Context JSON 或任何對話內容；BYOK 金鑰只在本次請求記憶體中使用。
import { devicesProblem, preAuthenticate, verifyAuthenticated } from "./auth";
import type { Env } from "./env";
import { httpError, json, now } from "./http";
import { hexToBytes } from "./protocol/bytes";
import { importHmacKey } from "./protocol/crypto";
import { ENVELOPE_MAX, parseContext, parseEnvelope } from "./protocol/envelope";
import { TlvWriter, tlvErrorResponse } from "./protocol/tlv";
import { claudeLlm, verifyAnthropicKey } from "./providers/anthropic";
import { AZURE_REGION_RE, azureTts, verifyAzureKey } from "./providers/azure";
import { groqStt, verifyGroqKey } from "./providers/groq";
import { canUseOpenAI, l2Check } from "./safety/l2";
import { verifiedHistory } from "./turn/history";
import { MODES, runTurn, type Mode } from "./turn/pipeline";

const JSON_MAX = 16 * 1024;

let turnKeyCache: { raw: string; key: CryptoKey } | null = null;
async function turnKey(env: Env): Promise<CryptoKey> {
  if (turnKeyCache?.raw !== env.TURN_SIG_KEY) turnKeyCache = { raw: env.TURN_SIG_KEY, key: await importHmacKey(hexToBytes(env.TURN_SIG_KEY)) };
  return turnKeyCache.key;
}

export function configProblems(env: Env): string[] {
  const p: string[] = [];
  if (!/^[0-9a-fA-F]{64}$/.test(env.TURN_SIG_KEY ?? "")) p.push("TURN_SIG_KEY must be 64 hex");
  const dp = devicesProblem(env.DEVICES);
  if (dp) p.push(dp);
  // 與 l2Check 共用 canUseOpenAI：prod 未核准 ZDR 時 OpenAI 不會被呼叫，不可算作可用的 L2
  if (!env.AI && !canUseOpenAI(env))
    p.push("no L2 moderation provider (bind Workers AI, or set OPENAI_API_KEY with L2_PRIMARY=openai; prod also requires OPENAI_ZDR_APPROVED=true)");
  return p;
}

type Byok = { groq: string; anthropic: string; azure: string; region: string };
/** relay 只支援完全 BYOK：全無 → null（BYOK_REQUIRED）；部分或區域格式錯 → "partial"（BYOK_INCOMPLETE）。 */
export function readByok(h: Headers): Byok | null | "partial" {
  const v = [h.get("x-byok-groq-key"), h.get("x-byok-anthropic-key"), h.get("x-byok-azure-key"), h.get("x-byok-azure-region")].map((x) => x?.trim() ?? "");
  if (v.every((x) => !x)) return null;
  if (v.some((x) => !x) || !AZURE_REGION_RE.test(v[3]!)) return "partial";
  return { groq: v[0]!, anthropic: v[1]!, azure: v[2]!, region: v[3]! };
}

const byokError = (b: null | "partial") => httpError(400, b === null ? "BYOK_REQUIRED" : "BYOK_INCOMPLETE");

async function handleTurn(req: Request, env: Env, ctx: ExecutionContext, deviceId: string, body: Uint8Array) {
  const startMs = Date.now();
  const e = parseEnvelope(body);
  if (!e.ok) return httpError(400, e.error);
  const context = parseContext(e.value.context);
  if (!context) return httpError(400, "BAD_CONTEXT");
  const byok = readByok(req.headers);
  if (!byok || byok === "partial") return byokError(byok as null | "partial");
  if (env.RL_TURN && !(await env.RL_TURN.limit({ key: deviceId })).success) return tlvErrorResponse("RATE_LIMITED"); // 與 cloud 一致：TLV ERROR
  const hdrMode = req.headers.get("x-session-mode") as Mode | null;
  const mode: Mode = hdrMode && MODES.includes(hdrMode) ? hdrMode : "normal";
  const history = await verifiedHistory(await turnKey(env), deviceId, context.history, now());

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = new TlvWriter(writable.getWriter());
  const job = (async () => {
    try {
      await runTurn(
        {
          providers: { stt: groqStt(byok.groq), llm: claudeLlm(byok.anthropic, env.CLAUDE_MODEL), tts: azureTts(byok.azure, byok.region) },
          l2: (t) => l2Check(t, env),
          turnKey: await turnKey(env),
          deviceId,
          persona: context.pet_persona,
          mode,
          history,
          billing: { mode: "byok" },
          onSafetyEvent: () => {},
          now,
          nowMs: () => Date.now(),
          startMs,
        },
        e.value.wav,
        writer,
      );
    } catch {
      try {
        await writer.error("INTERNAL");
      } catch {
        /* 已關閉 */
      }
    }
  })();
  ctx.waitUntil(job);
  return new Response(readable, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
}

async function handleByokVerify(req: Request, env: Env, deviceId: string) {
  const b = readByok(req.headers);
  if (!b || b === "partial") return byokError(b as null | "partial");
  if (env.RL_VERIFY && !(await env.RL_VERIFY.limit({ key: deviceId })).success) return httpError(429, "RATE_LIMITED");
  const wrap = (p: Promise<boolean>) => p.then((ok) => (ok ? "ok" : "invalid")).catch(() => "error");
  const [groq, anthropic, azure] = await Promise.all([wrap(verifyGroqKey(b.groq)), wrap(verifyAnthropicKey(b.anthropic)), wrap(verifyAzureKey(b.azure, b.region))]);
  return json({ groq, anthropic, azure });
}

/** 串流讀取 body 並逐塊計數；超過 max 立即 cancel 並回 null（413）。不依賴 Content-Length。 */
export async function readBody(req: Request, max: number): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length") ?? "0") > max) return null;
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(req, env, ctx);
    } catch {
      return httpError(500, "INTERNAL"); // 不記錄請求內容
    }
  },
} satisfies ExportedHandler<Env>;

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const p = new URL(req.url).pathname;
    const m = req.method;
    if (m === "GET" && p === "/healthz") {
      // 未驗證端點：只回整體狀態，不揭露設定細節（細節請用 `wrangler tail` 或部署者自行檢查）
      const ok = configProblems(env).length === 0;
      return json({ ok, relay: true }, ok ? 200 : 503);
    }
    if (m === "POST" && p === "/v1/device/register") return httpError(501, "RELAY_NO_REGISTER");
    if (configProblems(env).length) return httpError(503, "RELAY_NOT_CONFIGURED");

    // 先檢查標頭與裝置，再讀 body（未知裝置不必讀可能很大的 body）
    const pre = await preAuthenticate(req, env);
    if (!pre.ok) return httpError(pre.status, pre.code);
    const body = m === "GET" ? new Uint8Array(0) : await readBody(req, p === "/v1/chat/turn" ? ENVELOPE_MAX : JSON_MAX);
    if (!body) return httpError(413, "TOO_LARGE");
    const auth = await verifyAuthenticated(req, pre, body);
    if (!auth.ok) return httpError(auth.status, auth.code);

    if (m === "POST" && p === "/v1/chat/turn") return handleTurn(req, env, ctx, auth.deviceId, body);
    if (m === "POST" && p === "/v1/byok/verify") return handleByokVerify(req, env, auth.deviceId);
    // 自架：家長即部署者，同意由部署者自行負責；點數不適用
    if (m === "GET" && p === "/v1/device/status") return json({ balance_sec: null, balance_min: null, fw_latest: null, consent: true, relay: true });
    if (m === "POST" && p === "/v1/device/consent") return json({ ok: true });
    if (m === "POST" && p === "/v1/report") return httpError(501, "RELAY_NO_REPORT");
    if (m === "GET" && p === "/v1/ota/manifest") return new Response(null, { status: 204 });
    return httpError(404, "NOT_FOUND");
}

