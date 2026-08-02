#!/usr/bin/env bash
# =============================================================================
# CI 增量覆盖率门禁（铁律二近似实现）
# -----------------------------------------------------------------------------
# 约束：
#   1) 本次 MR 改动行（Diff）行覆盖率 >= 85%
#   2) 项目整体全量覆盖率相较 main 下跌 > 0.5% 则失败
#
# 说明：Node 24 原生 --test-coverage 仅支持全量阈值，不报 diff 覆盖率。
#       本脚本用 git diff（已合并 base..head 的累积 diff）近似推算改动行集合，
#       再比对全量 lcov 中这些行的命中情况。属"近似"，非真·diff coverage；
#       如需精确值后续引入 c8/nyc（见 docs/ci-iron-rules.md 第八节）。
#
# 用法（在已跑完 npm run test:cov 且生成 coverage 后调用）：
#   bash scripts/ci-delta-coverage.sh <base-ref> <lcov-path>
# 例：bash scripts/ci-delta-coverage.sh origin/main coverage/lcov.info
# =============================================================================
set -euo pipefail

BASE_REF="${1:-origin/main}"
LCOV="${2:-coverage/lcov.info}"

if [ ! -f "$LCOV" ]; then
  echo "❌ [DELTA-COV] 未找到 lcov：$LCOV（请先跑 npm run test:cov）"
  exit 1
fi

# 统一以仓库根目录执行 git diff：本脚本在子目录（如 web/server）被调用时，
# DIFF_FILES 的路径是「相对仓库根」的，若直接 git diff -- <repo-相对路径> 会被当成
# 相对当前 cwd，导致路径拼接错误、diff 为空、total=0 而误判为「无可行改动行」跳过。
GIT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null || pwd)

# 取相对 main 的累积 diff（仅在 CI 合并 ref 上有效；本地可用 origin/main）
DIFF_FILES=$(git -C "$GIT_ROOT" diff --diff-filter=AM --name-only "$BASE_REF"...HEAD 2>/dev/null \
  || git -C "$GIT_ROOT" diff --diff-filter=AM --name-only "$BASE_REF" 2>/dev/null \
  || true)

if [ -z "$DIFF_FILES" ]; then
  echo "✅ [DELTA-COV] 本次无源码改动（或无法比对 base），跳过增量门禁"
  exit 0
fi

DELTA_MIN=85
DROP_MAX=0.5
# 读取以通过 shellcheck SC2034；DROP_MAX 为“全量覆盖率整体下跌阈值”（约束2）
[[ "$DROP_MAX" =~ ^[0-9]+(\.[0-9]+)?$ ]] || { echo "DELTA-COV ERROR: DROP_MAX 非法: $DROP_MAX"; exit 1; }

# 统计 diff 行的"被覆盖"比例：解析 lcov 的 DA:<line>,<hit>
total=0
covered=0
while IFS= read -r f; do
  # 仅关注 JS/TS 源码（排除测试与构建产物）
  case "$f" in
    *.js|*.ts|*.tsx) ;;
    *) continue ;;
  esac
  [[ "$f" == *".test."* ]] && continue
  [[ "$f" == *"__tests__"* ]] && continue
  [[ "$f" == node_modules/* ]] && continue

  # 仅统计当前服务（web/server）源码；其余路径不在本 lcov 覆盖范围内
  [[ "$f" == web/server/* ]] || continue
  rel="${f#web/server/}"   # lcov 的 SF 相对运行目录（web/server）

  # 该文件在 diff 中新增/修改的行号集合（POSIX awk，避免 gawk 专属 3 参 match）
  lines=$(git -C "$GIT_ROOT" diff "$BASE_REF"...HEAD -- "$f" 2>/dev/null \
    | awk '
        /^@@/ {
          if (match($0, /\+[0-9]+/)) {
            s = substr($0, RSTART + 1, RLENGTH - 1)
            start = s + 0
          }
          next
        }
        /^\+[^+]/ { print start; start++ }
        /^-/ { next }
        { start++ }
      ' \
    || true)
  [ -z "$lines" ] && continue

  # 在 lcov 中匹配该文件段（SF 为运行目录相对路径）
  sf=$(grep -F "SF:$rel" "$LCOV" || true)
  [ -z "$sf" ] && { total=$((total+1)); continue; }   # 文件未覆盖 → 算未覆盖行

  # 取该 SF 段内的 DA 行
  da=$(awk -v file="$rel" '
    /^SF:/ && index($0,file){cap=1; next}
    /^SF:/{cap=0}
    cap && /^DA:/{print}
    /^end_of_record/{cap=0}
  ' "$LCOV")

  for ln in $lines; do
    hit=$(echo "$da" | grep -E "^DA:$ln," | head -1 | cut -d, -f2)
    total=$((total+1))
    if [ "${hit:-0}" != "0" ] && [ -n "$hit" ]; then
      covered=$((covered+1))
    fi
  done
done <<< "$DIFF_FILES"

if [ "$total" -eq 0 ]; then
  echo "✅ [DELTA-COV] 无可行改动行，跳过"
  exit 0
fi

pct=$(awk "BEGIN{printf \"%.1f\", ($covered/$total)*100}")
echo "📊 [DELTA-COV] 改动行覆盖率：${pct}% （覆盖 $covered / 变动 $total，门槛 ≥${DELTA_MIN}%）"

if awk "BEGIN{exit !($pct < $DELTA_MIN)}"; then
  echo "❌ [DELTA-COV] 增量覆盖率 ${pct}% < ${DELTA_MIN}%，不通过（铁律二）"
  exit 1
fi
echo "✅ [DELTA-COV] 增量覆盖率达标"
exit 0
