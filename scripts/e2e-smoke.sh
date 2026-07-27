#!/usr/bin/env bash
# 端到端冒烟：拉起 docker compose 全栈后，对 web 控制台做真实接口冒烟。
# 覆盖：存活探针 / 登录鉴权 / 当前用户 / 就绪探针(校验 ZLM + ffmpeg 服务可达) /
#       房间列表 / CSRF 写路径(增删房间) / 登出。
# 设计原则：只读为主 + 一处幂等增删（用带时间戳的唯一 id，绝不污染既有业务数据）。
set -euo pipefail

BASE="${E2E_BASE_URL:-http://localhost:3000}"
JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT

fail() { echo "❌ $1"; exit 1; }

# 登录：优先用注入的 WEB_PASSWORD，失败回退默认 admin123（config 已固化默认口令时）。
login() {
  local pw="$1"
  curl -sS -c "$JAR" -X POST "$BASE/api/login" \
    -H 'Content-Type: application/json' \
    -d "{\"password\":\"$pw\"}"
}

echo "==> 存活探针 /api/healthz"
curl -fsS "$BASE/api/healthz" >/dev/null || fail "healthz 不可达"

echo "==> 登录 /api/login"
LOGIN="$(login "${WEB_PASSWORD:-admin123}")"
if ! echo "$LOGIN" | grep -q '"ok":true'; then
  LOGIN="$(login "admin123")"
  echo "$LOGIN" | grep -q '"ok":true' || fail "登录失败: $LOGIN"
fi
echo "登录成功(响应含会话，已脱敏不打印)"

echo "==> 当前用户 /api/me"
ME="$(curl -fsS -b "$JAR" "$BASE/api/me")"
echo "$ME"
echo "$ME" | grep -q '"role":"admin"' || fail "/api/me 未返回 admin"

echo "==> 就绪探针 /api/health (校验 ZLM + ffmpeg 服务可达，带重试容启动延迟)"
READY=0
for _ in $(seq 1 36); do
  HEALTH="$(curl -fsS -b "$JAR" "$BASE/api/health" || true)"
  if echo "$HEALTH" | grep -q '"status":"ok"'; then READY=1; break; fi
  sleep 5
done
echo "$HEALTH"
[ "$READY" -eq 1 ] || fail "/api/health 未就绪(可能 ZLM/ffmpeg 服务不可达)"

echo "==> 房间列表 /api/rooms"
ROOMS="$(curl -fsS -b "$JAR" "$BASE/api/rooms")"
echo "$ROOMS" | grep -q '\[' || fail "/api/rooms 返回异常"

echo "==> 获取 CSRF token /api/csrf-token"
TOK="$(curl -fsS -b "$JAR" -c "$JAR" "$BASE/api/csrf-token" \
  | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')"
[ -n "$TOK" ] || fail "未拿到 CSRF token"

ROOM_ID="smoke-$(date +%s)"
echo "==> 创建房间 (CSRF 写路径) /api/rooms id=$ROOM_ID"
CREATE="$(curl -sS -b "$JAR" -X POST "$BASE/api/rooms" \
  -H "x-csrf-token: $TOK" -H 'Content-Type: application/json' \
  -d "{\"id\":\"$ROOM_ID\",\"name\":\"E2E Smoke\"}")"
echo "$CREATE"
echo "$CREATE" | grep -q "\"id\":\"$ROOM_ID\"" || fail "创建房间失败: $CREATE"

echo "==> 删除房间 (清理) /api/rooms/$ROOM_ID"
DEL="$(curl -sS -b "$JAR" -X DELETE "$BASE/api/rooms/$ROOM_ID" -H "x-csrf-token: $TOK")"
echo "$DEL"
echo "$DEL" | grep -q '"ok":true' || fail "删除房间失败: $DEL"

echo "==> 登出 /api/logout"
curl -fsS -b "$JAR" -X POST "$BASE/api/logout" >/dev/null

echo "✅ 端到端冒烟全部通过"
