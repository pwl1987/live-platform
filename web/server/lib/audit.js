// 操作审计日志
// 现在走统一存储 driver 抽象（不再自行连接 DB、不再写 SQLite 专属 SQL）：
// 由 store.js 选中的 driver 提供 logAudit/listAudit/clearAudit 实现，
// JSON 后端无审计能力时自动降级（available:false），SQLite 后端落 audit_log 表。
// 这样 S2 换 MySQL/PG 时审计随 driver 生效，无需在 audit.js 改任何 SQL。
import { getDriver } from './store.js';

export function logAudit(entry) {
  const fn = getDriver().logAudit;
  if (typeof fn === 'function') fn(entry);
}

export function listAudit(opts) {
  const fn = getDriver().listAudit;
  if (typeof fn === 'function') return fn(opts || {});
  return { rows: [], total: 0, available: false };
}

export function clearAudit(opts) {
  const fn = getDriver().clearAudit;
  if (typeof fn === 'function') return fn(opts || {});
  return 0;
}
