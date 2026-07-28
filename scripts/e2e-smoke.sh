#!/usr/bin/env bash
# 端到端冒烟：拉起 docker compose 全栈后，对 web 控制台做真实接口冒烟。
# 覆盖：存活探针 / 登录鉴权 / 当前用户 / 就绪探针(校验 ZLM + ffmpeg 服务可达) /
#       房间列表 / CSRF 写路径(增删房间) / 媒体级链路(推 RTMP→验 HLS 可解码) / 登出。
# 设计原则：只读为主 + 一处幂等增删（用带时间戳的唯一 id，绝不污染既有业务数据）。
set -euo pipefail

BASE="${E2E_BASE_URL:-http://localhost:3000}"
# ZLM 在宿主机暴露的端口（CI e2e job 注入 ZLM_HTTP_PORT/ZLM_RTMP_PORT）
ZLM_PUB_HTTP="${ZLM_HTTP_PORT:-8092}"
ZLM_PUB_RTMP="${ZLM_RTMP_PORT:-1935}"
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
  HEALTH="$(curl -sS -b "$JAR" "$BASE/api/health" || true)"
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
echo "==> 创建房间 (CSRF 写路径) /api/rooms 请求 id=$ROOM_ID"
CREATE="$(curl -sS -b "$JAR" -X POST "$BASE/api/rooms" \
  -H "x-csrf-token: $TOK" -H 'Content-Type: application/json' \
  -d "{\"id\":\"$ROOM_ID\",\"name\":\"E2E Smoke\"}")"
echo "$CREATE"
# 服务端按 defaultRoom 规则自行生成 id（忽略客户端 id），以返回 id 为准做后续断言/清理
ROOM_ID="$(echo "$CREATE" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')"
[ -n "$ROOM_ID" ] || fail "创建房间失败(未返回 id): $CREATE"
echo "$CREATE" | grep -q '"status":"pending"' || fail "创建房间失败: $CREATE"

echo "==> 删除房间 (清理) /api/rooms/$ROOM_ID"
DEL="$(curl -sS -b "$JAR" -X DELETE "$BASE/api/rooms/$ROOM_ID" -H "x-csrf-token: $TOK")"
echo "$DEL"
echo "$DEL" | grep -q '"ok":true' || fail "删除房间失败: $DEL"

# ============ 媒体级链路：推 RTMP 测试流 → 校验 HLS 可解码 ============
# 验证整条媒体通路：推流经 ZLM → 转 HLS → 可被 ffprobe 解出 video 流。
# 依赖 ffmpeg/ffprobe：CI e2e job 已 apt 安装；本地未安装则跳过（不阻断）。
media_probe() {
  if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
    echo "⚠️ 跳过媒体级冒烟(ffmpeg/ffprobe 未安装)"
    return 0
  fi
  local stream; stream="smoke-media-$(date +%s)"
  local reqid="room-$stream"
  echo "==> 媒体级：创建房间 stream=$stream 并置 ready"
  local C; C="$(curl -sS -b "$JAR" -X POST "$BASE/api/rooms" \
    -H "x-csrf-token: $TOK" -H 'Content-Type: application/json' \
    -d "{\"id\":\"$reqid\",\"name\":\"E2E Media\",\"stream\":\"$stream\"}")"
  echo "$C"
  # 服务端按 defaultRoom 规则自行生成 id（忽略客户端 id），以返回 id 为准
  local rid; rid="$(echo "$C" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')"
  [ -n "$rid" ] || fail "媒体级：创建房间失败(未返回 id): $C"
  echo "$C" | grep -q "\"stream\":\"$stream\"" || fail "媒体级：创建房间失败: $C"
  curl -sS -b "$JAR" -X POST "$BASE/api/rooms/$rid/ready" \
    -H "x-csrf-token: $TOK" >/dev/null \
    || fail "媒体级：房间置 ready 失败"

  echo "==> 媒体级：向 ZLM 推 RTMP 测试流 rtmp://127.0.0.1:${ZLM_PUB_RTMP}/live/$stream"
  ffmpeg -hide_banner -loglevel error \
    -f lavfi -i "testsrc=size=320x240:rate=15" \
    -f lavfi -i "sine=frequency=440:sample_rate=44100" \
    -c:v libx264 -preset ultrafast -pix_fmt yuv420p -r 15 \
    -c:a aac -f flv "rtmp://127.0.0.1:${ZLM_PUB_RTMP}/live/$stream" &
  local FF="$!"
  # 等 ZLM 打包 HLS 并被 ffprobe 解到 video 流
  # 注意 HLS 地址格式为 /live/<stream>/hls.m3u8（与前端 url-generator/UnifiedPlayer 一致），
  # 而非 /live/<stream>.m3u8，否则 ffprobe 直接 404。
  local ok=0
  for _ in $(seq 1 30); do
    if ffprobe -v error -show_entries stream=codec_type -of csv=p=0 \
        "http://127.0.0.1:${ZLM_PUB_HTTP}/live/$stream/hls.m3u8" 2>/dev/null \
        | grep -q video; then ok=1; break; fi
    sleep 2
  done
  kill "$FF" 2>/dev/null || true
  wait "$FF" 2>/dev/null || true
  # 清理房间
  curl -sS -b "$JAR" -X DELETE "$BASE/api/rooms/$rid" \
    -H "x-csrf-token: $TOK" >/dev/null 2>&1 || true
  [ "$ok" -eq 1 ] || fail "媒体级冒烟失败：HLS 未产出可解码 video 流 stream=$stream"
  echo "媒体级冒烟通过：HLS 含 video 流"
}
media_probe

echo "==> 登出 /api/logout"
curl -fsS -b "$JAR" -X POST "$BASE/api/logout" \
  -H "x-csrf-token: $TOK" >/dev/null

echo "✅ 端到端冒烟全部通过"
