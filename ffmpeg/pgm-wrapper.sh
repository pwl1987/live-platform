#!/bin/bash
# pgm-wrapper.sh — PGM 零断流切换包装脚本
#
# ALWAYS 使用双输入 streamselect 模式（无论初始 map），
# 通过 stdin + 本地 FIFO 双控制通道向运行中的 ffmpeg 发送 filter 命令切换 map，
# 实现零重启、零断流转仓。
#
# 用法（被 room-manager 调起）:
#   pgm-wrapper.sh <room_id> <initial_map> <filler_url> <src_url> <out_url>
#   环境变量（可选）:
#     DELAY_MS  每路输入的线路延时(ms)，默认 0；Stage 1b 软切对齐时用，硬切(CUT)无需。
#
# 切换命令:
#   map 0  — 切到主源（src）
#   map 1  — 切到垫片（filler）
#   stop   — 停止 PGM
#
# 控制通道:
#   web 侧 ffmpeg-client.sendCommand → ffmpeg 服务 → child.stdin（本进程 fd0）
#   本地 /run/ffmpeg/pgm-<room_id>.switch FIFO（调试/兜底）
#   两条线经后台转发汇流到同一 switch_map 出口，最终写入 ffmpeg stdin(CMD_FIFO)。

set -o pipefail

ROOM_ID="${1:?need room_id}"
INITIAL_MAP="${2:?need initial_map}"
FILLER_URL="${3:?need filler_url}"
SRC_URL="${4:?need src_url}"
OUT_URL="${5:?need out_url}"

# Strategy A 归一化：每路输入强制对齐到 1280x720@25 / yuv420p，消除切换瞬间的
# 分辨率跳变与花屏（外部编码器不可控，全靠自身转码把 GOP 钉死）。
NORM_W=1280
NORM_H=720
NORM_FPS=25
# 每路线路延时(ms)，默认 0；仅软切对齐时使用，硬切不受影响。
DELAY_MS="${DELAY_MS:-0}"

FIFO="/run/ffmpeg/pgm-${ROOM_ID}.switch"
CMD_FIFO="/run/ffmpeg/pgm-${ROOM_ID}.cmd"

cleanup() {
  rm -f "$FIFO" "$CMD_FIFO"
  if [ -n "$FFPID" ] && kill -0 "$FFPID" 2>/dev/null; then
    kill "$FFPID" 2>/dev/null
    wait "$FFPID" 2>/dev/null
  fi
}
trap cleanup EXIT

log() { echo "[pgm-wrapper:${ROOM_ID}] $*" >&2; }

rm -f "$FIFO" "$CMD_FIFO"
mkfifo "$FIFO" "$CMD_FIFO"

# 重要：以 exec 打开 CMD_FIFO 读写两端（<>），保持 fd 打开，否则 ffmpeg 启动时 open(CMD_FIFO)
# 会因无写入者而永久阻塞。双端打开（<>）既不阻塞 ffmpeg 的只读 open，也能正常写入命令。
exec 3<>"$CMD_FIFO"
# .switch FIFO 同样读写双开（<>），持有常开写端，避免无外部写入者时 read 读到 EOF 提前退出。
exec 4<>"$FIFO"

CURRENT_MAP="$INITIAL_MAP"

# 构造归一化 + streamselect 的 filter_complex。
# 每路输入先走过归一化链（scale/pad/setsar/format/fps/setpts），
# 音频对齐采样格式并可选加 adelay；最终用 streamselect 选路。
build_filter() {
  local ssmap="$1"
  local adelay=""
  if [ "$DELAY_MS" -gt 0 ] 2>/dev/null; then
    adelay=",adelay=${DELAY_MS}|${DELAY_MS}"
  fi
  FILTER="\
[0:v]scale=${NORM_W}:${NORM_H}:force_original_aspect_ratio=decrease,pad=${NORM_W}:${NORM_H}:(ow-iw)/2:(oh-ih)/2,setsar=1/1,format=yuv420p,fps=${NORM_FPS},setpts=PTS-STARTPTS[filler_v];\
[1:v]scale=${NORM_W}:${NORM_H}:force_original_aspect_ratio=decrease,pad=${NORM_W}:${NORM_H}:(ow-iw)/2:(oh-ih)/2,setsar=1/1,format=yuv420p,fps=${NORM_FPS},setpts=PTS-STARTPTS[src_v];\
[filler_v][src_v]streamselect@vsel=inputs=2:map=${ssmap}[v];\
[0:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asetpts=N/SR/TB[filler_a];\
[1:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo${adelay},asetpts=N/SR/TB[src_a];\
[filler_a][src_a]astreamselect@asel=inputs=2:map=${ssmap}[a]"
}

start_ffmpeg() {
  local map="$1"
  local ssmap=$(( map == 0 ? 1 : 0 ))
  build_filter "$ssmap"

  # fd 0 绑定 CMD_FIFO（ffmpeg 通过 stdin 读 streamselect 命令）
  # 关键：不用直接 & 后台化（Zsh/Bash 的 fd 继承在 & 下不可靠），用 () & 子 shell 包裹
  # stderr 落盘到 per-room 日志，便于运维排查（ffmpeg 服务仅经 UDS 广播，容器日志看不到）
  (
    ffmpeg \
      -i "$FILLER_URL" \
      -i "$SRC_URL" \
      -filter_complex "$FILTER" \
      -map "[v]" -map "[a]" \
      -c:v libx264 -preset veryfast -tune zerolatency -g 50 \
      -c:a aac -f flv "$OUT_URL" \
      0<&3
  ) 2>>"/run/ffmpeg/pgm-${ROOM_ID}.log" &

  FFPID=$!
  log "started PID=$FFPID pgmMap=$map streamselectMap=$ssmap delayMs=$DELAY_MS"
}

# 向 ffmpeg stdin 发送 streamselect 命令（写入 fd 3，即 CMD_FIFO 写入端）
send_cmd() {
  echo "$1" >&3
}

switch_map() {
  local new_map="$1"
  if [ "$new_map" = "$CURRENT_MAP" ]; then
    log "already at map=$new_map, skip"
    return 0
  fi
  log "switching map $CURRENT_MAP → $new_map"
  if [ -n "$FFPID" ] && kill -0 "$FFPID" 2>/dev/null; then
    local ssmap=$(( new_map == 0 ? 1 : 0 ))
    send_cmd "streamselect@vsel map ${ssmap}"
    send_cmd "astreamselect@asel map ${ssmap}"
    sleep 0.3
    CURRENT_MAP="$new_map"
    return 0
  else
    log "ffmpeg not running, restart with new map"
    start_ffmpeg "$new_map"
    CURRENT_MAP="$new_map"
    return 0
  fi
}

start_ffmpeg "$INITIAL_MAP"

# 后台：把 web 经 stdin(fd0) 发来的控制命令转发进 .switch FIFO(fd4)，
# 与本地直接写入 .switch FIFO 的命令汇流到同一条 switch_map 出口。
( while IFS= read -r line; do [ -n "$line" ] && echo "$line" >&4; done ) <&0 &

# 主循环只从 fd4 读，所有命令(web + 本地)统一走 switch_map → ffmpeg。
while IFS= read -r cmd_line <&4; do
  log "cmd: $cmd_line"
  case "$cmd_line" in
    map\ 0|map\ 1)  switch_map "${cmd_line##* }" ;;
    stop)           log "stop"; exit 0 ;;
    *)              log "unknown: $cmd_line" ;;
  esac
done
