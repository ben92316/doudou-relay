// doudou-relay：個人自架、完全 BYOK 的精簡 Worker（SA/SD §5.3「極端防變磚備案」）。
// 與官方 doudou-cloud 相比：無 D1、無點數、無註冊、無 OTA；保留兒童安全 Prompt、三層過濾、記憶簽章與相同協定。

export interface Env {
  AI: Ai; // Workers AI（Llama Guard，L2 審查；免費額度）
  RL_TURN?: RateLimit; // 每裝置對話速率限制（wrangler.toml [[ratelimits]]）
  RL_VERIFY?: RateLimit; // 每裝置 BYOK 驗證速率限制

  // ---- vars（wrangler.toml）----
  CLAUDE_MODEL: string;
  L2_PRIMARY: "openai" | "workers_ai";
  /** 與官方相容的欄位；relay 一律視為非 prod。 */
  API_TIER: "dev" | "prod";
  OPENAI_ZDR_APPROVED: string;

  // ---- secrets（wrangler secret put）----
  /** JSON：{"<device_id>": "<device_secret 64 hex>"}，可列多台。 */
  DEVICES: string;
  /** 64 hex：記憶簽章金鑰（`npm run gen-secret` 產生）。 */
  TURN_SIG_KEY: string;
  /** 選用：OpenAI Moderation（L2_PRIMARY=openai 時使用；沒有就只用 Workers AI）。 */
  OPENAI_API_KEY?: string;
}
