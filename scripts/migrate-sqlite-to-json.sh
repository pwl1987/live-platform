#!/usr/bin/env bash
# 从 SQLite 回退到 JSON 存储
# 用法: sudo ./scripts/migrate-sqlite-to-json.sh
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

echo "[migrate-sqlite->json]"

# 1. 先备份
bash "$DIR/scripts/backup-now.sh"

# 2. 停 web
docker compose stop web

# 3. 导出 SQLite 到 JSON
echo "[1/3] 从 SQLite 导出到 JSON..."
docker run --rm \
  -v "$DIR/data:/in/data:ro" \
  -v "$DIR/config:/out/config" \
  -w /out \
  --entrypoint node \
  node:24-alpine \
  -e "
    const fs = require('fs');
    const path = require('path');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync('/in/data/store.db');
    let n = 0;
    for (const table of ['kv_store', 'runtime_kv']) {
      const rows = db.prepare('SELECT name, data FROM ' + table).all();
      for (const r of rows) {
        const dir = table === 'runtime_kv' ? '/out/config/runtime' : '/out/config';
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, r.name + '.json'), r.data);
        n++;
      }
    }
    db.close();
    console.log('  导出 ' + n + ' 条');
  "

# 4. 切到 json 驱动
echo "[2/3] 设置 STORE_DRIVER=json 并重启 web..."
sed -i 's/^STORE_DRIVER=.*/STORE_DRIVER=json/' .env
docker compose up -d --force-recreate --no-deps web
sleep 3
echo "[done] 验证 web 日志:"
docker logs --tail 8 live-web