#!/usr/bin/env bash
# P4: 迁移脚本 - 一键把数据同步到新服务器
# 用法:
#   ./scripts/migrate.sh user@新服务器IP
#   ./scripts/migrate.sh user@新服务器IP /path/to/project
#
# 同步内容（不重建容器，容器由 compose 启动）:
#   config/         业务配置 JSON
#   media/          素材库（视频/图片）
#   data/record/    录制文件
#   backups/        历史备份
#   zlm/conf/       ZLM 配置
#   .env            环境变量
#
# 前提: 新服务器已 docker compose up 过一次（生成了目录结构），但**容器未运行**或已停止
set -euo pipefail

REMOTE="${1:-}"
REMOTE_DIR="${2:-/home/ubuntu/live-platform}"

if [[ -z "$REMOTE" ]]; then
  echo "用法: $0 user@新服务器IP [远程目录]" >&2
  exit 1
fi

LOCAL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$LOCAL_DIR"

echo "[migrate] 源: $LOCAL_DIR"
echo "[migrate] 目标: $REMOTE:$REMOTE_DIR"

# 1. 先在本地做一次最新备份（防止传输中出问题）
echo "[migrate] 先在本地做一次备份..."
if [[ -d "$LOCAL_DIR/scripts/backup-now.sh" ]]; then
  bash "$LOCAL_DIR/scripts/backup-now.sh" || true
fi

# 2. 同步数据目录（排除 node_modules）
RSYNC_OPTS=(-avz --progress --delete-after
  --exclude='node_modules'
  --exclude='.git'
  --exclude='__pycache__'
  --exclude='client/dist'
  --exclude='backups/*.tar.gz.tmp'
)

echo "[migrate] 同步 config/ ..."
rsync "${RSYNC_OPTS[@]}" config/ "${REMOTE}:${REMOTE_DIR}/config/"

echo "[migrate] 同步 media/ ..."
rsync "${RSYNC_OPTS[@]}" media/ "${REMOTE}:${REMOTE_DIR}/media/"

echo "[migrate] 同步 data/ ..."
rsync "${RSYNC_OPTS[@]}" data/ "${REMOTE}:${REMOTE_DIR}/data/"

echo "[migrate] 同步 backups/ ..."
rsync "${RSYNC_OPTS[@]}" backups/ "${REMOTE}:${REMOTE_DIR}/backups/"

echo "[migrate] 同步 zlm/conf/ ..."
rsync "${RSYNC_OPTS[@]}" zlm/conf/ "${REMOTE}:${REMOTE_DIR}/zlm/conf/"

echo "[migrate] 同步 .env ..."
scp .env "${REMOTE}:${REMOTE_DIR}/.env"

echo ""
echo "[migrate] 完成。请到新服务器执行:"
echo "  cd $REMOTE_DIR"
echo "  sudo docker compose up -d"
echo "  # 如有需要，检查 .env 中 SERVER_IP 是否需要调整为新服务器的 IP"