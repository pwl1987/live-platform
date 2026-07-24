// 操作审计日志
// 记录所有写操作（POST/PUT/DELETE）和关键 GET
// 仅在 SQLite 模式下工作（需要更高效的写入）
import { createRequire } from 'module';

const MAX_ROWS = 10000; // 最多保留 1 万条

let _auditDb = null;
function getAuditDb() {
  if (_auditDb) return _auditDb;
  try {
    const req = createRequire(import.meta.url);
    const { DatabaseSync } = req('node:sqlite');
    const DB_PATH = process.env.SQLITE_PATH || '/app/data/store.db';
    _auditDb = new DatabaseSync(DB_PATH);
    _auditDb.exec(`CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      user TEXT, role TEXT, ip TEXT,
      method TEXT, path TEXT, body TEXT,
      status INTEGER, duration INTEGER, ua TEXT
    )`);
    _auditDb.exec('CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC)');
    return _auditDb;
  } catch (e) {
    console.warn('[audit] SQLite 不可用，跳过审计:', e.message.slice(0, 80));
    return null;
  }
}

export function logAudit({ user, role, ip, method, path, body, status, duration, ua }) {
  const d = getAuditDb();
  if (!d) return;
  try {
    d.prepare(`INSERT INTO audit_log (ts, user, role, ip, method, path, body, status, duration, ua)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(Date.now(), user || null, role || null, ip || null, method, path,
        body ? JSON.stringify(body).slice(0, 2000) : null, status, duration, (ua || '').slice(0, 200));
    // 定期清理
    const cnt = d.prepare('SELECT COUNT(*) as c FROM audit_log').get().c;
    if (cnt > MAX_ROWS) {
      d.prepare('DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log ORDER BY id ASC LIMIT ?)')
        .run(cnt - MAX_ROWS);
    }
  } catch (e) {
    console.error('[audit] 写失败:', e.message);
  }
}

export function listAudit({ limit = 100, offset = 0, user, method, path, ip, from, to } = {}) {
  const d = getAuditDb();
  if (!d) return { rows: [], total: 0, available: false };
  const where = [];
  const params = [];
  if (user) { where.push('user LIKE ?'); params.push(`%${user}%`); }
  if (method) { where.push('method = ?'); params.push(method); }
  if (path) { where.push('path LIKE ?'); params.push(`%${path}%`); }
  if (ip) { where.push('ip = ?'); params.push(ip); }
  if (from) { where.push('ts >= ?'); params.push(Number(from)); }
  if (to) { where.push('ts <= ?'); params.push(Number(to)); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = d.prepare(`SELECT COUNT(*) as c FROM audit_log ${whereSql}`).get(...params).c;
  const rows = d.prepare(`SELECT * FROM audit_log ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return { rows, total, available: true };
}

export function clearAudit({ before }) {
  const d = getAuditDb();
  if (!d) return 0;
  const r = d.prepare('DELETE FROM audit_log WHERE ts < ?').run(before || Date.now() - 30 * 24 * 3600 * 1000);
  return r.changes;
}