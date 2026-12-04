#!/usr/bin/env bash
# 從 doudou-cloud 同步共用程式（協定、供應商、安全過濾、Prompt、單輪管線）。
# 用法：scripts/sync-from-cloud.sh ../doudou-cloud
# relay 專屬檔案（src/index.ts、src/auth.ts、src/env.ts、src/http.ts）不會被覆蓋。
set -euo pipefail
CLOUD="${1:?path to doudou-cloud}"
for d in protocol providers safety prompts turn; do
  rm -rf "src/$d" && cp -r "$CLOUD/src/$d" "src/$d"
done
rm -rf protocol && cp -r "$CLOUD/protocol" protocol
cp "$CLOUD/test/vectors.test.ts" "$CLOUD/test/pipeline.test.ts" "$CLOUD/test/l2.test.ts" test/
echo "synced from $(git -C "$CLOUD" rev-parse --short HEAD)"
