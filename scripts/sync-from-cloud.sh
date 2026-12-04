#!/usr/bin/env bash
# 從 doudou-cloud 同步共用程式（協定、供應商、安全過濾、Prompt、單輪管線）與共用測試，最後跑 typecheck + test。
# 用法：scripts/sync-from-cloud.sh [../doudou-cloud]（預設為 relay 同層的 doudou-cloud）
# relay 專屬檔案（src/index.ts、src/auth.ts、src/env.ts、src/http.ts）不會被覆蓋。
set -euo pipefail

RELAY="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"   # 不依賴呼叫時的工作目錄
CLOUD="$(cd "${1:-$RELAY/../doudou-cloud}" && pwd)"
cd "$RELAY"

# relay 只用 BYOK 的 Groq / Anthropic / Azure；不帶入 Google TTS（google.ts、gauth.ts）
PROVIDERS=(anthropic.ts azure.ts groq.ts types.ts)
DIRS=(protocol safety prompts turn)
TESTS=(vectors.test.ts pipeline.test.ts l2.test.ts history.test.ts)

# ---- 先驗證來源完整，任何缺漏都不動 relay ----
[ -f "$CLOUD/package.json" ] && grep -q '"name": "doudou-cloud"' "$CLOUD/package.json" || { echo "not a doudou-cloud checkout: $CLOUD" >&2; exit 1; }
for d in "${DIRS[@]}"; do [ -d "$CLOUD/src/$d" ] || { echo "missing $CLOUD/src/$d" >&2; exit 1; }; done
for f in "${PROVIDERS[@]}"; do [ -f "$CLOUD/src/providers/$f" ] || { echo "missing providers/$f" >&2; exit 1; }; done
for t in "${TESTS[@]}"; do [ -f "$CLOUD/test/$t" ] || { echo "missing test/$t" >&2; exit 1; }; done
[ -d "$CLOUD/protocol/vectors" ] || { echo "missing protocol/vectors" >&2; exit 1; }

# ---- 複製 ----
for d in "${DIRS[@]}"; do
  rm -rf "src/$d" && cp -r "$CLOUD/src/$d" "src/$d"
done
rm -rf src/providers && mkdir -p src/providers
for f in "${PROVIDERS[@]}"; do cp "$CLOUD/src/providers/$f" src/providers/; done
rm -rf protocol && cp -r "$CLOUD/protocol" protocol
for t in "${TESTS[@]}"; do cp "$CLOUD/test/$t" test/; done

echo "synced from $(git -C "$CLOUD" rev-parse --short HEAD)"
npm run typecheck && npm test
