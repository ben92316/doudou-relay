// Google 服務帳戶 → OAuth access token（JWT bearer grant，RS256，WebCrypto）。
// 服務帳戶 JSON 存在 Cloudflare Secret GOOGLE_SA_KEY_JSON；token 於同一 isolate 內快取至到期前 5 分鐘。
import { ProviderError } from "./types";

interface SaKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
let cache: { email: string; token: string; exp: number } | null = null;

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): Uint8Array {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function parseSaKey(json: string): SaKey {
  let k: Partial<SaKey>;
  try {
    k = JSON.parse(json) as Partial<SaKey>;
  } catch {
    throw new ProviderError("google", "auth", "GOOGLE_SA_KEY_JSON is not valid JSON");
  }
  if (!k.client_email || !k.private_key) throw new ProviderError("google", "auth", "GOOGLE_SA_KEY_JSON missing fields");
  return k as SaKey;
}

export async function signJwt(key: SaKey, nowSec: number): Promise<string> {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({
      iss: key.client_email,
      scope: SCOPE,
      aud: key.token_uri ?? "https://oauth2.googleapis.com/token",
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const pk = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(key.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pk, new TextEncoder().encode(`${header}.${claims}`)));
  return `${header}.${claims}.${b64url(sig)}`;
}

/** 回傳可用的 access token（快取）。 */
export async function googleAccessToken(saJson: string, fetcher: typeof fetch = fetch): Promise<string> {
  const key = parseSaKey(saJson);
  const nowSec = Math.floor(Date.now() / 1000);
  if (cache && cache.email === key.client_email && cache.exp - 300 > nowSec) return cache.token;
  const jwt = await signJwt(key, nowSec);
  let res: Response;
  try {
    res = await fetcher(key.token_uri ?? "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${jwt}`,
    });
  } catch (e) {
    throw new ProviderError("google", "unavailable", `token: ${String(e)}`);
  }
  const j = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; error_description?: string } | null;
  if (!res.ok || !j?.access_token)
    throw new ProviderError("google", res.status >= 500 ? "unavailable" : "auth", `token ${res.status}: ${j?.error_description ?? ""}`);
  cache = { email: key.client_email, token: j.access_token, exp: nowSec + (j.expires_in ?? 3600) };
  return j.access_token;
}

export function _resetTokenCache() {
  cache = null;
}
