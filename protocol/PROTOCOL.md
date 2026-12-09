# 豆豆桌寵 裝置 ↔ 雲端 協定合約（Protocol Contract）

> 對應 SA/SD v1.5 §4.2、§5.2、§6.1。
> **本目錄為唯一真實來源**：協定任何變更須先改這份文件與 `vectors/`，經雙方 review 後才可改程式碼（SA/SD §11.1 協作規則 1）。
> 韌體（`doudou-firmware`，C）與雲端（`doudou-cloud`，TypeScript）皆須通過 `vectors/` 全部測試向量。
> 測試向量由 `gen_vectors.py`（獨立的 Python 參考實作）產生，以避免「同一份程式自己驗證自己」。

協定版本：請求封裝 `0x01`、回應串流 `0x02`、合約文件 `1.1.0`。

所有多位元組整數皆為 **Big-Endian**。所有文字皆為 **UTF-8**。

---

## 1. 請求簽章（Device HMAC）

適用所有 `Device HMAC` 認證端點（`/v1/chat/turn`、`/v1/device/status`、`/v1/ota/*` …）。

| Header | 格式 |
| :--- | :--- |
| `X-Device-Id` | 裝置 ID（UUIDv4 小寫字串） |
| `X-Timestamp` | Unix epoch 秒，十進位字串（伺服器容許 ±300 秒） |
| `X-Nonce` | 8 bytes 隨機數之 **16 字元小寫 hex** |
| `X-Signature` | 見下，**64 字元小寫 hex** |

```
canonical = METHOD + "\n" + PATH + "\n" + TIMESTAMP + "\n" + NONCE + "\n" + hex(SHA256(body))
signature = hex( HMAC-SHA256( key = device_secret(32 bytes raw), msg = UTF-8(canonical) ) )
```

- `METHOD`：大寫（`GET` / `POST`）。
- `PATH`：請求路徑**含查詢字串**，不含 scheme/host（例：`/v1/ota/firmware/1.2.0`）。
- `body` 為空（GET）時取空字串之 SHA-256：`e3b0c442…b855`。
- `device_secret` 於 NVS / 產線工具中以 64 字元 hex 保存，計算時須先解成 32 bytes。

> **v1.5 文件澄清**：SA/SD 寫作 `method + path + timestamp + nonce + sha256_body` 直接相接；
> 本合約以 `\n` 分隔各欄位，消除任何拼接歧義。

伺服器端另以 Cache/Rate-limit 拒絕 600 秒內重複的 `(device_id, nonce)`（Cache API 為 per-colo，屬盡力而為）。

### 1.1 `/v1/device/register`（DIY 套件，無 HMAC）

Body：`{"activation_code": "...", "mac_hash": "<64 hex>"}`，上限 **1,024 bytes**（超過 → `413 TOO_LARGE`）。

| 狀況 | 回應 |
|---|---|
| 新 `mac_hash` + 未兌換啟用碼 | `200 {"device_id","device_secret"}` |
| 已註冊的 `mac_hash` + **原本綁定該裝置**的啟用碼 | `200`，沿用 `device_id`（保留點數），輪替 `device_secret` |
| 已註冊的 `mac_hash` + 其他啟用碼 | `409 MAC_ALREADY_REGISTERED`（不覆寫密鑰、不消耗啟用碼） |
| 啟用碼已被其他裝置兌換（含併發兌換的後到者） | `409 CODE_USED` |
| 啟用碼不存在 | `404 CODE_NOT_FOUND` |

### 1.2 `/v1/report`

同一輪（`device_id`、`ts`、`sig`）重送只保留一筆，回 `{"report_id": "<既有>", "duplicate": true}`。每裝置每 60 秒 ≤ 5 次（`429 RATE_LIMITED`）。

---

## 2. `/v1/chat/turn` 請求封裝（Content-Type: `application/x-doudou-turn`）

```
offset size  欄位
0      2     Magic   0x44 0x51 ("DQ")
2      1     Ver     0x01
3      1     Flags   bitmask（目前全部保留，須為 0；接收端忽略未知位元）
4      4     Ctx_Len uint32 BE，Context JSON 位元組數，1 ≤ Ctx_Len ≤ 4096
8      N     Context JSON（UTF-8）
8+N    M     WAV：44-byte 標準 RIFF 標頭 + PCM 16kHz / 16-bit / Mono，PCM ≤ 15 秒（480,000 bytes）
```

伺服器驗證：Magic、Ver、Ctx_Len 範圍、WAV 標頭（`RIFF`/`WAVE`/`fmt `、PCM=1、1 ch、16000 Hz、16 bit）、總長上限
`8 + 4096 + 44 + 480000`。任一失敗 → HTTP `400`。

### 選用標頭

| Header | 值 | 說明 |
| :--- | :--- | :--- |
| `X-Session-Mode` | `normal` / `english` / `story` | 本輪模式，裝置取自上一輪 META 的 `mode`（首輪或逾時後送 `normal`）。缺少或非法值 → 伺服器視為 `normal`（不回 400）。 |
| `X-Fw-Version` | `X.Y.Z` | 韌體版本；`/v1/device/status` 據此更新裝置紀錄，其他端點忽略。 |
| `X-BYOK-Groq-Key`、`X-BYOK-Anthropic-Key`、`X-BYOK-Azure-Key`、`X-BYOK-Azure-Region` | 字串 | 完全 BYOK（SA/SD §5.3）：四者全有才啟用；只有部分或區域格式不符 `^[a-z0-9]{3,32}$` → `400 BYOK_INCOMPLETE`，絕不以營運方金鑰補位。四者全缺：官方雲端 `/v1/chat/turn` 走點數模式；doudou-relay（只支援完全 BYOK）與兩邊的 `/v1/byok/verify` 回 `400 BYOK_REQUIRED`。 |

以上標頭**不列入**簽章 canonical（§1），由 TLS 保護。

### Context JSON

```json
{
  "pet_persona": "doudou",
  "history": [
    { "u": "孩子的話", "a": "AI 回覆", "mode": "normal", "ts": 1796345700, "sig": "<base64>" }
  ]
}
```

- `history` 最多 6 筆，舊到新排列；`mode ∈ {normal, english, story}`。
- 伺服器逐筆驗證 `sig`（§4）且 `now - ts ≤ 1800`，不通過者**靜默丟棄**。

---

## 3. 回應串流（Content-Type: `application/octet-stream`）

```
串流開頭：0x44 0x44 ("DD") 0x02
接著連續 TLV：
  Type   1 byte
  Length 4 bytes uint32 BE
  Value  Length bytes
```

| Type | 名稱 | Value | 次數 | 上限 |
| :--- | :--- | :--- | :--- | :--- |
| `0x01` | META | UTF-8 JSON | 恰好 1 次，最先送出（ERROR 可取代） | 4,096 B |
| `0x02` | AUDIO | MP3 bytes（16 kHz 32 kbps），依序串接播放 | 0..n | 65,536 B / 封包 |
| `0x03` | TRAILER | UTF-8 JSON | 正常結束時 1 次，最後送出 | 8,192 B |
| `0x04` | ERROR | UTF-8 JSON `{"code": "...", "provider"?: "...", "message"?: "..."}` | 至多 1 次，之後串流結束 | 1,024 B |

- 未知 Type：接收端依 Length **略過**（向前相容），但 Length 超過 65,536 視為協定錯誤。
- 已知 Type 超過上限 → 協定錯誤，裝置中止本輪。
- AUDIO 的 Length 可為 0（心跳，略過）。
- 錯誤代碼：`BYOK_KEY_INVALID`、`BYOK_QUOTA_EXCEEDED`、`NO_BALANCE`、`RATE_LIMITED`、`CONSENT_REQUIRED`、
  `BAD_REQUEST`、`UPSTREAM_UNAVAILABLE`、`INTERNAL`。

> HTTP 層錯誤（簽章錯、格式錯）直接回非 200 狀態碼與 JSON，**不使用** TLV。
> TLV ERROR 僅用於已回 200 後的串流中錯誤。
> 兩者代碼空間分開，裝置須依「HTTP 狀態碼是否為 200」決定解析 JSON `{"error"}` 或 TLV：

| 層 | 回應形式 | 代碼 |
|---|---|---|
| HTTP（非 200） | `{"error": "<CODE>"}` | 400 `BAD_*`／`BYOK_REQUIRED`／`BYOK_INCOMPLETE`；401 `BAD_AUTH_HEADERS`／`CLOCK_SKEW`／`UNKNOWN_DEVICE`／`BAD_SIGNATURE`／`REPLAY`；404 `NOT_FOUND`／`CODE_NOT_FOUND`；409 `CODE_USED`／`MAC_ALREADY_REGISTERED`；410 `REPORT_EXPIRED`；413 `TOO_LARGE`；429 `RATE_LIMITED`；500 `INTERNAL`；503 `NOT_COMPLIANT`／`PROVIDERS_NOT_CONFIGURED` |
| TLV `0x04 ERROR`（HTTP 200） | `{"code", "provider"?}` | 見上方「錯誤代碼」列表 |

- `BYOK_KEY_INVALID`／`BYOK_QUOTA_EXCEEDED` 可能在 META 之後出現（例：Azure TTS 金鑰失效），裝置須在任一時點處理 ERROR。

### META JSON

```json
{ "turn_id": "trn_…", "emotion": "happy", "mode": "english", "keep_listening": true,
  "flashcard": { "word": "Elephant", "phonetic": "/ˈel.ɪ.fənt/", "zh": "大象", "icon_id": "animal_elephant" },
  "story_state": null, "safety_triggered": false }
```

`emotion ∈ {idle, listening, thinking, happy, sad, surprised, dizzy, sleeping}`，未知值裝置以 `idle` 顯示。

安全／錯誤短路時 META 另帶 `local_sfx`（此時不送 AUDIO），裝置播放 SD 卡預錄音檔 `sfx/<local_sfx>_NN.mp3`：

| `local_sfx` | 時機 | `safety_triggered` |
|---|---|---|
| `safe_redirect` | L1 拒答／空回覆、L2 或 L3 命中（自傷以外） | `true` |
| `selfharm_support` | L3 輸入或 L2 判定自傷：引導孩子告訴爸爸媽媽、老師或信任的大人 | `true` |
| `l2_unavailable` | L2 審查皆不可用（fail-closed） | `true` |
| `not_heard` | STT 無內容（同時 `keep_listening=true`） | `false` |
| `upstream_error` | 保留 | `false` |

- 降級：找不到對應音檔（含舊版 SD 卡沒有 `selfharm_support`）或遇到未知值時，裝置改播 `safe_redirect`。

### TRAILER JSON

```json
{ "turn_id": "trn_…", "u": "…", "a": "…", "mode": "english", "ts": 1796345760,
  "sig": "<base64>", "store": true,
  "billing": { "mode": "credit", "billed_sec": 20, "low_balance_warn": false } }
```

- `store=false`（安全攔截輪）：不寫入對話記憶，但仍覆寫「最後一輪回報槽」。
- BYOK：`billing = { "mode": "byok", "billed_sec": 0, "low_balance_warn": false }`。

---

## 4. 記憶簽章 `turn_sig`（僅伺服器計算與驗證）

```
msg = JSON.stringify([device_id, ts, u, a, mode])      // 緊湊格式、非 ASCII 字元不跳脫
sig = base64( HMAC-SHA256( key = TURN_SIG_KEY(32 bytes raw), msg = UTF-8(msg) ) )   // 標準 base64，含 '=' padding
```

- 驗證時須以**常數時間**比較。
- `/v1/chat/turn`：`now - ts ≤ 1800` 秒；`/v1/report`：`now - ts ≤ 86400` 秒。
- 裝置只需原樣保存並回傳 `sig`，不需計算。

---

## 5. 計費秒數

```
tts_sec      = mp3_bytes × 8 / 32000           （實數，不先取整）
billable_sec = ceil( max(10, stt_sec + tts_sec) / 10 ) × 10
low_balance_warn = (initial_balance_sec − billable_sec) < 1800
```

BYOK 模式一律 `billed_sec = 0`。

點數扣款流程（伺服器端）：

1. 進入對話管線前**原子預扣 10 秒**（`balance_sec >= 10` 才扣，否則 TLV `NO_BALANCE`），避免並發請求透支。
2. 本輪結束後**一律結算**（含錯誤與斷線），以實際 `billed_sec` 與預扣的差額多退少補，餘額不低於 0。
3. 不計費（`billed_sec = 0`，退還預扣）：`local_sfx = not_heard`、`local_sfx = l2_unavailable`、TLV `ERROR`（供應商失敗）、伺服器內部錯誤。
4. 客戶端中途斷線：依已耗用的 `stt_sec` 與已送出的 MP3 位元組照上式計費（不可藉斷線免費）。

---

## 6. MP3 多句串接：檔頭剝除

Worker 轉發**第 2 句起**的 TTS MP3 時：

1. 若開頭為 `ID3`：讀 10-byte 標頭，`size` 為 4 bytes syncsafe 整數（每 byte 7 bits）；
   跳過 `10 + size` bytes（flags bit 4 設定時再加 10 bytes footer）。
2. 自目前位置找第一個 MPEG Audio frame sync（`b0 == 0xFF && (b1 & 0xE0) == 0xE0`，且 layer = III、bitrate/samplerate index 合法）。
3. 若該 frame 於 side-info 之後含 `Xing` 或 `Info` 標記，整個 frame（依 bitrate/samplerate/padding 算長度）一併跳過。
4. 回傳剩餘位元組。找不到 frame sync 時回傳空陣列。

串流實作最多緩衝開頭 64 KB；ID3 宣告大小超過時以計數方式丟棄剩餘 tag，不無限緩衝。

frame header 的 protection bit（byte 1 最低位元）為 0 時，header 後有 2 bytes CRC，`Xing`/`Info` 標記位置隨之後移 2 bytes。

Layer III frame 長度：MPEG-1 `144 × bitrate / samplerate + padding`；MPEG-2/2.5 `72 × bitrate / samplerate + padding`。

---

## 7. 斷句規則（伺服器端，餵 TTS 用）

- 中文 `。！？`：立即斷句；其後緊接的連續終止符（`。！？!?`）與閉合引號（`」』）"'`）併入同一句。
- 英文 `. ! ?`：須後接空白、字串結尾或中日韓文字／全形標點（`Hello!你好` → `Hello!`／`你好`），且 `.` 不屬於小數（前後皆數字）、
  也不屬於縮寫（`Mr. Mrs. Ms. Dr. St. Jr. Sr. vs. etc. e.g. i.e. U.S. U.K. a.m. p.m.`）。
- 換行 `\n` 視為斷句。
- 每句前後 trim；不含任何字母或數字（Unicode `\p{L}` / `\p{N}`）的片段捨棄。

測試向量見 `vectors/sentence_split.json`。

## 8. `/v2/chat/ws` 全雙工 WebSocket（Profile B / C / D）

多方案語音管線規格 §4。Profile A 仍走 §2–§3；B/C/D 只差在雲端供應商（B：Soniox + Claude + Azure；C：Soniox + Claude + Fish；D：Soniox + Gemini + Fish）。

- **握手**：`GET /v2/chat/ws?profile=profile_b|profile_c|profile_d[&concise=1]`，標頭與 §1 相同；簽章 `path` **含查詢字串**、body 為空（`sha256("")`）。失敗以 HTTP 狀態回應（401 簽章、400 `BAD_PROFILE`、403 `CONSENT_REQUIRED`、426 非 WebSocket）。
- 連線可跨多輪保持；同一裝置的新連線會以 close code `4000` 取代舊連線。只支援點數模式（BYOK 標頭不使用）。
- **上行**
  - Text `{"type":"turn.start","mode":"normal|english|story","pet_persona":…,"history":[…]}`：`pet_persona`／`history` 規則同 §2 Context JSON（整個訊框 ≤ 4,608 字元）。開新一輪會中止進行中的一輪。
  - Binary：raw PCM 16kHz / 16-bit LE / mono（建議每包 20–40 ms）；每輪上限 30 秒，超過忽略。
  - Text `{"type":"audio.end"}`：說完了，伺服器結算辨識並開始回覆。TTFA 自此起算。
  - Text `{"type":"barge_in"}`：立即中止本輪 LLM／TTS；不再回送本輪任何訊息。已辨識秒數與已送出語音照實計費。
  - Text `{"type":"ping"}` → `{"type":"pong"}`。
- **下行**（Text 一律以 `{"type":"…"` 開頭，`type` 為第一個成員）
  - `stt.partial` `{"text"}`：即時字幕（選用）。
  - `meta`：同 §3 META 欄位 + `type`。
  - `tts.start` `{"format":"pcm_16k","sample_rate":16000}`：第一段語音前一次。
  - Binary：raw PCM 16kHz / 16-bit LE / mono，每訊框 4,096 B（最後一塊可較短，長度必為偶數）。
  - `trailer`：同 §3 TRAILER 欄位 + `type` + `metrics`（`profile`、`ttfa_ms`、`stt_ms`、`llm_ttft_ms`、`tts_ttfb_ms`、`est_cost_usd`）。
  - `error` `{"code", "provider"?}`：同 §3 ERROR 代碼。
  - 每輪（未被 barge_in）必以 `trailer` 或 `error` 其中之一收尾。
- **計費**：同 §5，音訊以「PCM 位元組 ÷ 8」換算成 MP3 32kbps 等效位元組。
