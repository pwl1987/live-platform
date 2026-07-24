#!/usr/bin/env bash
# 把 config/*.json 和 config/runtime/*.json 迁移到 SQLite 数据库
# 用法（在宿主机执行，会自动重启 web 容器）:
#   sudo ./scripts/migrate-json-to-sqlite.sh
#
# 注意：
#   1. 迁移前会自动做一次全量备份（防止意外）
#   2. 迁移后 JSON 文件保留不动（可随时回退）
#   3. 重启 web 容器使 STORE_DRIVER=sqlite 生效
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

echo "[migrate-json->sqlite]"
echo "  源: $DIR/config/*.json"
echo "  目标: $DIR/data/store.db"

# 1. 先备份（确保有兜底）
echo "[1/4] 先做一次全量备份..."
bash "$DIR/scripts/backup-now.sh"

# 2. 临时停 web（避免迁移中数据被改写）
echo "[2/4] 停止 web 容器..."
docker compose stop web

# 3. 用 Node 脚本把 JSON 灌进 SQLite
echo "[3/4] 灌数据到 SQLite..."
docker run --rm \
  -v "$DIR/config:/in/config:ro" \
  -v "$DIR/data:/out/data" \
  -w /out \
  --entrypoint node \
  node:24-alpine \
  -e "
    const fs = require('fs');
    const path = require('path');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync('/out/data/store.db');
    db.exec('CREATE TABLE IF NOT EXISTS kv_store (name TEXT PRIMARY KEY, data TEXT NOT NULL, mtime INTEGER NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS runtime_kv (name TEXT PRIMARY KEY, data TEXT NOT NULL, mtime INTEGER NOT NULL)');
    let n = 0;
    function walk(dir, table) {
      if (!fs.existsSync(dir)) return;
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json') && !f.endsWith('.bak')) continue;
        if (f.endsWith('.bak')) continue;
        const fp = path.join(dir, f);
        const data = fs.readFileSync(fp, 'utf-8');
        const name = f.replace(/\.json\$/, '');
        db.prepare('INSERT INTO ' + table + ' (name, data, mtime) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET data=excluded.data, mtime=excluded.mtime').run(name, data, Date.now());
        n++;
      }
    }
    walk('/in/config', 'kv_store');
    walk('/in/config/runtime', 'runtime_kv');
    db.close();
    console.log('  导入 ' + n + ' 条');
  "

# 4. 切到 sqlite 驱动并重启
echo "[4/4] 设置 STORE_DRIVER=sqlite 并重启 web..."
if grep -q '^STORE_DRIVER=' .env; then
  sed -i 's/^STORE_DRIVER=.*/STORE_DRIVER=sqlite/' .env
else
  echo 'STORE_DRIVER=sqlite' >> .env
fi
docker compose up -d --force-recreate --no-deps web
sleep 3
echo "[done] 验证 web 日志:"
docker logs --tail 8 live-web
echo
echo "[提示] 迁移后 JSON 文件已保留在 $DIR/config/，需要回退只需改 .env STORE_DRIVER=json 并重启 web"