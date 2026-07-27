#!/usr/bin/env bash
# zlm-cli.sh — ZLM 逃生舱：web 不可用时直连 ZLM 接管关键房间（FR-16 / 5-2）
# 不依赖 web 端口，仅依赖 ZLM API 可达 + secret 读取（AD-2 懒读取 config.ini）
#
# 用法:
#   zlm-cli.sh [--dry-run] [--host H] [--port P] [--secret S] [--conf C] <command> [args]
#
# 命令:
#   list                       列出当前所有流 (app/stream/readerCount/originType)
#   info   <stream>            查看某流媒体信息 (默认 app=live vhost=__defaultVhost__)
#   stop   <key>               停流 (delStreamProxy + delStreamPusherProxy)
#   takeover <stream> <srcUrl> 用指定源以该 stream 名重新拉流（接管房间）
#   filler  <stream> <fillerUrl> 切垫片（语义同 takeover，用垫片源 URL）
#   secret                     显示当前生效 secret（前 8 位）及来源，用于诊断
#   help | --help              显示本帮助
#   version | --version        显示版本
#
# 环境变量: ZLM_HOST / ZLM_API_PORT / ZLM_APP / ZLM_VHOST / ZLM_SECRET / ZLM_CONF_INI_PATH
set -euo pipefail

VERSION="1.0.0"
DIR="$(cd "$(dirname "$0")/.." && pwd)"

# ---- 全局选项解析 ----
DRYRUN=false
ZLM_HOST="${ZLM_HOST:-127.0.0.1}"
ZLM_API_PORT="${ZLM_API_PORT:-80}"
ZLM_APP="${ZLM_APP:-live}"
ZLM_VHOST="${ZLM_VHOST:-__defaultVhost__}"
cmd=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRYRUN=true; shift;;
    --host)  ZLM_HOST="$2"; shift 2;;
    --port)  ZLM_API_PORT="$2"; shift 2;;
    --secret) ZLM_SECRET="$2"; shift 2;;
    --conf)  ZLM_CONF_INI_PATH="$2"; shift 2;;
    -h|--help)    cmd="help"; break;;
    -V|--version) cmd="version"; break;;
    *) break;;
  esac
done

[[ -z "$cmd" ]] && { cmd="${1:-help}"; if [[ $# -gt 0 ]]; then shift; fi; }

# ---- secret 读取（AD-2 懒读取 config.ini） ----
read_secret_src() {
  if [[ -n "${ZLM_SECRET:-}" ]]; then echo "env"; return; fi
  local conf="${ZLM_CONF_INI_PATH:-$DIR/zlm/conf/config.ini}"
  if [[ -f "$conf" ]] && grep -qm1 '^secret=' "$conf" 2>/dev/null; then
    echo "file"; return
  fi
  echo "none"
}

SECRET_SRC="$(read_secret_src)"
case "$SECRET_SRC" in
  env)  SECRET="${ZLM_SECRET}";;
  file) SECRET="$(grep -m1 '^secret=' "${ZLM_CONF_INI_PATH:-$DIR/zlm/conf/config.ini}" | cut -d= -f2-)";;
  *)    SECRET="";;
esac

# ---- ZLM GET 封装 ----
call_get() {
  local api="$1"; local qs="${2:-}"
  local url="http://${ZLM_HOST}:${ZLM_API_PORT}/index/api/${api}"
  if $DRYRUN; then
    local hide="${SECRET:0:4}****"
    echo "[dry-run] curl -s --get \"$url\" --data-urlencode \"secret=${hide}\"${qs:+ --data-urlencode \"$qs\"}"
    return 0
  fi
  if [[ -z "$SECRET" ]]; then
    echo "[warn] 未读取到 ZLM secret，调用可能返回 401" >&2
  fi
  curl -s --get "$url" --data-urlencode "secret=${SECRET}" ${qs:+--data-urlencode "$qs"}
  echo
}

# ---- 命令实现 ----
cmd_help() { sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'; }
cmd_version() { echo "zlm-cli $VERSION"; }

cmd_secret() {
  if [[ "$SECRET_SRC" == "none" ]]; then
    echo "secret source: none (未设置 ZLM_SECRET 且未找到 config.ini 中的 secret=)"
    return 0
  fi
  echo "secret source: $SECRET_SRC"
  echo "secret (前8位): ${SECRET:0:8}"
}

cmd_list() {
  local out
  out="$(call_get getMediaList)"
  if command -v jq >/dev/null 2>&1; then
    echo "$out" | jq -r '.data[]? | "\(.app)/\(.stream)\treaders=\(.readerCount // .totalReaderCount // 0)\torigin=\(.originType)"' 2>/dev/null || echo "$out"
  else
    echo "$out"
  fi
}

cmd_info() {
  local stream="${1:?用法: zlm-cli.sh info <stream>}"
  call_get getMediaInfo "vhost=${ZLM_VHOST}&app=${ZLM_APP}&stream=${stream}"
}

cmd_stop() {
  local key="${1:?用法: zlm-cli.sh stop <stream>}"
  local app="$ZLM_APP" stream="$key"
  if [[ "$key" == */* ]]; then app="${key%%/*}"; stream="${key#*/}"; fi
  echo "[stop] delStreamProxy vhost=${ZLM_VHOST} app=${app} stream=${stream}"
  call_get delStreamProxy "vhost=${ZLM_VHOST}&app=${app}&stream=${stream}"
  echo "[stop] delStreamPusherProxy vhost=${ZLM_VHOST} app=${app} stream=${stream}"
  call_get delStreamPusherProxy "vhost=${ZLM_VHOST}&app=${app}&stream=${stream}"
}

cmd_takeover() {
  local stream="${1:?用法: zlm-cli.sh takeover <stream> <sourceUrl>}"
  local url="${2:?用法: zlm-cli.sh takeover <stream> <sourceUrl>}"
  echo "[takeover] 以源 $url 接管流 ${ZLM_VHOST}/${ZLM_APP}/${stream}"
  call_get addStreamProxy "vhost=${ZLM_VHOST}&app=${ZLM_APP}&stream=${stream}&url=${url}&rtp_type=0"
}

cmd_filler() {
  local stream="${1:?用法: zlm-cli.sh filler <stream> <fillerUrl>}"
  local url="${2:?用法: zlm-cli.sh filler <stream> <fillerUrl>}"
  echo "[filler] 切垫片: 以垫片源 $url 接管流 ${ZLM_VHOST}/${ZLM_APP}/${stream}"
  call_get addStreamProxy "vhost=${ZLM_VHOST}&app=${ZLM_APP}&stream=${stream}&url=${url}&rtp_type=0"
}

case "$cmd" in
  help)     cmd_help;;
  version)  cmd_version;;
  secret)   cmd_secret;;
  list)     cmd_list;;
  info)     cmd_info "${1:-}";;
  stop)     cmd_stop "${1:-}";;
  takeover) cmd_takeover "${1:-}" "${2:-}";;
  filler)   cmd_filler "${1:-}" "${2:-}";;
  *) echo "未知命令: $cmd"; cmd_help; exit 1;;
esac
