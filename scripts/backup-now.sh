#!/usr/bin/env bash
# 手动触发一次备份（在宿主机上运行，绕开 web 容器）
# 用法: sudo ./scripts/backup-now.sh
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

BACKUP_DIR="${BACKUP_DIR:-/home/ubuntu/live-platform/backups}"
mkdir -p "$BACKUP_DIR"

TS=$(date +%Y%m%d-%H%M%S)
FILE="$BACKUP_DIR/backup-${TS}.tar.gz"

echo "[backup] 打包到 $FILE ..."
tar -czf "$FILE" \
  --ignore-failed-read \
  config/ media/ data/record/ zlm/conf/config.ini

SIZE=$(du -h "$FILE" | awk '{print $1}')
echo "[backup] 完成: $FILE ($SIZE)"

# 清理旧备份（保留最近 7 份）
cd "$BACKUP_DIR"
find . -maxdepth 1 -name 'backup-*.tar.gz' -printf '%T@ %p\n' | sort -rk1 | tail -n +8 | cut -d' ' -f2- | xargs -r rm -f
echo "[backup] 当前保留:"
ls -lh "$BACKUP_DIR"/backup-*.tar.gz 2>/dev/null || echo "  (无)"