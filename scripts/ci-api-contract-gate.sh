#!/usr/bin/env bash
# =============================================================================
# 接口契约必测门禁（铁律四近似实现）
# -----------------------------------------------------------------------------
# 约束：若本次 diff 改动对外 API 面（routes/** 或 被路由内联调用的 lib 业务模块），
#       则 PR 必须带动 *.integration.test.js（真实端口/真实 store 的集成用例）。
#
# 用法：bash scripts/ci-api-contract-gate.sh <base-ref>
# 例：  bash scripts/ci-api-contract-gate.sh origin/main
# =============================================================================
set -euo pipefail

BASE_REF="${1:-origin/main}"

# 对外 API 面：路由文件 + 被路由直接调用的业务模块（排除纯测试/纯工具）
API_SURFACE=$(git diff --diff-filter=AM --name-only "$BASE_REF"...HEAD 2>/dev/null \
  || git diff --diff-filter=AM --name-only "$BASE_REF" 2>/dev/null \
  || true)

touch_api=0
while IFS= read -r f; do
  case "$f" in
    web/server/routes/*.js) touch_api=1 ;;
    web/server/lib/*.js)
      # 排除测试/工具/纯内部
      case "$f" in
        *__tests__*|*.test.js) ;;
        *) touch_api=1 ;;
      esac
      ;;
  esac
done <<< "$API_SURFACE"

if [ "$touch_api" -eq 0 ]; then
  echo "✅ [API-CONTRACT] 本次未改动对外 API 面，跳过契约必测"
  exit 0
fi

# 改动同时是否带了集成测试
has_integration=$(echo "$API_SURFACE" | grep -E '\.integration\.test\.js$' || true)
if [ -z "$has_integration" ]; then
  echo "❌ [API-CONTRACT] 接口契约必测未满足：本次改动涉及对外 API（routes/ 或业务 lib），"
  echo "   但 PR 未包含任何 *.integration.test.js 集成测试（铁律四：禁止纯 Mock 单测代替）。"
  echo "   请补充至少 1 个真实监听端口 / 真实 store 的集成用例后再提交。"
  exit 1
fi

echo "✅ [API-CONTRACT] 已检测到集成测试：$has_integration"
exit 0
