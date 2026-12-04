# doudou-relay

豆豆桌寵的**個人自架、完全 BYOK** 精簡 Cloudflare Worker（SA/SD v1.5 §5.3「極端防變磚備案」）。
即使官方伺服器停止維運，進階使用者仍可一鍵部署到自己的免費 Cloudflare 帳號繼續使用。

## 與官方伺服器的差異
| 項目 | 官方 doudou-cloud | doudou-relay |
| :--- | :--- | :--- |
| 金鑰 | 點數模式（營運方金鑰）或 BYOK | **只支援完全 BYOK**（Groq + Anthropic + Azure，缺一回 400） |
| 裝置認證 | D1 註冊 | secret `DEVICES` 列出自己的裝置 |
| 計費／點數、註冊、家長回報、OTA | 有 | 無（OTA manifest 固定回 204） |
| 兒童安全 Prompt、三層過濾、記憶簽章、協定 | 有 | **相同**（程式碼自 doudou-cloud 同步） |
| L2 審查 | OpenAI Moderation／Workers AI | Workers AI Llama Guard（免費額度）；可選 OpenAI |

## 部署
```bash
npm ci
npx wrangler login
npx wrangler deploy
npm run gen-secret          # 產生 TURN_SIG_KEY 用的 64 hex
npx wrangler secret put TURN_SIG_KEY
npm run gen-secret          # 再產生一組作為裝置密鑰
npx wrangler secret put DEVICES   # 貼上 {"<裝置 ID>":"<裝置密鑰 64 hex>"}
curl https://doudou-relay.<你的子網域>.workers.dev/healthz
```
裝置 ID 可用任意 UUIDv4（例如 `node -e "console.log(crypto.randomUUID())"`）。

## 裝置設定
在豆豆的 SoftAP 設定頁填入：
- **Custom API Base URL**：`https://doudou-relay.<你的子網域>.workers.dev`（https、無結尾斜線）
- **裝置 ID／裝置密鑰**：與 `DEVICES` 相同
- **三把 BYOK 金鑰**與 Azure 區域

`/healthz` 只回 `{"ok": true|false}`；若為 `false`，請檢查 `TURN_SIG_KEY`（64 hex）、`DEVICES`（非空 JSON 物件）與 L2 設定。

> **重放保護**：`*.workers.dev` 上 Cloudflare Cache 不生效，relay 改以 isolate 內記憶體去重（盡力而為）並搭配速率限制。
> 想要完整的重放保護，請替 Worker 綁定自己的網域（Custom Domain），並把裝置的 API Base 改成該網域。

金鑰只存在裝置的加密 NVS，每次對話透過 TLS 標頭傳給你自己的 Worker，Worker 不儲存、不記錄。
請自行遵守 Groq、Anthropic、Azure 的使用政策。

## 開發
```bash
npm test && npm run typecheck
scripts/sync-from-cloud.sh ../doudou-cloud   # 維護者：同步共用程式（白名單複製，完成後自動 typecheck + test）
```
`protocol/` 為協定合約與共用測試向量（與官方伺服器、韌體相同）。
