#!/bin/sh
# ffmpeg 服务启动包装（compose ffmpeg 服务经此 entrypoint 运行 server.js）。
# 设计目的：
#   1) 兼容 Ubuntu nodejs 包只提供 `nodejs` 二进制（部分镜像源不提供 `node` 别名），
#      避免 "executable file not found in $PATH" 导致容器静默重启、无任何日志。
#   2) 输出诊断信息，万一运行时缺失也能在 `docker compose logs` 中看到明确 FATAL，便于排查。
set -e

NODE_BIN="$(command -v node 2>/dev/null || command -v nodejs 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then
  echo "[ffmpeg-service][FATAL] 容器内未找到 node/nodejs 运行时。PATH=$PATH" >&2
  exit 1
fi

echo "[ffmpeg-service] 使用 Node 运行时: $NODE_BIN (PATH=$PATH)" >&2
exec "$NODE_BIN" /app/service/server.js
