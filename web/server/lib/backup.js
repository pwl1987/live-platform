// P2 定时全量备份
// 把 config/ + media/ + zlm/conf/config.ini 打包成 tar.gz 到 BACKUP_DIR
// 保留最近 N 份（默认 7 份，按天滚动）
import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

// 容器内路径 → 宿主机路径映射（与 docker-compose 一致）
const CONFIG_DIR = process.env.CONFIG_PATH || '/app/config';        // 容器内业务配置
const MEDIA_DIR = process.env.MEDIA_PATH || '/app/media';           // 容器内素材库
const RECORD_DIR = process.env.RECORD_PATH || '/app/data/record';   // 容器内录制
const ZLM_CONF = '/app/config/zlm-config.ini';                      // 容器内 ZLM 配置

// 备份输出目录（宿主机路径，绑定挂载到容器内）
const BACKUP_DIR = process.env.BACKUP_DIR || '/app/backups';

// 保留份数（环境变量可配，默认 7）
const KEEP = parseInt(process.env.BACKUP_KEEP || '7', 10);

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function pad2(n) { return n < 10 ? `0${n}` : `${n}`; }

function timestamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

// 执行一次全量备份，返回产物文件路径
export async function runBackup({ silent = false } = {}) {
  ensureDir(BACKUP_DIR);
  const file = path.join(BACKUP_DIR, `backup-${timestamp()}.tar.gz`);
  // 只打包存在的目录/文件（alpine/bsdtar 不支持 GNU tar 的 --ignore-failed-read）
  const sources = [];
  for (const p of [CONFIG_DIR, MEDIA_DIR, RECORD_DIR, '/app/config/zlm-config.ini']) {
    try { if (fs.existsSync(p)) sources.push(p.replace(/^\//, '')); }
    catch { }
  }
  if (sources.length === 0) throw new Error('没有可备份的数据源');
  const cmd = `tar -czf ${file} -C / ${sources.map((s) => `'${s}'`).join(' ')}`;
  try {
    const { stderr } = await execAsync(cmd, { timeout: 120000 });
    if (stderr && !silent) console.warn('[backup] tar stderr:', stderr.slice(0, 200));
    const size = fs.statSync(file).size;
    if (!silent) console.log(`[backup] 备份完成: ${file} (${(size / 1024).toFixed(1)} KB)`);
    await prune();
    return { file, size };
  } catch (e) {
    console.error('[backup] 备份失败:', e.message);
    throw e;
  }
}

// 清理过期备份（保留最近 N 份）
async function prune() {
  try {
    const files = fs.readdirSync(BACKUP_DIR)
      .filter((f) => f.startsWith('backup-') && f.endsWith('.tar.gz'))
      .map((f) => ({ name: f, path: path.join(BACKUP_DIR, f), mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const f of files.slice(KEEP)) {
      try { fs.unlinkSync(f.path); } catch { }
      console.log(`[backup] 删除过期备份: ${f.name}`);
    }
  } catch (e) {
    console.error('[backup] 清理失败:', e.message);
  }
}

// 列出所有备份
export function listBackups() {
  ensureDir(BACKUP_DIR);
  return fs.readdirSync(BACKUP_DIR)
    .filter((f) => f.startsWith('backup-') && f.endsWith('.tar.gz'))
    .map((f) => {
      const st = fs.statSync(path.join(BACKUP_DIR, f));
      return { name: f, size: st.size, mtime: st.mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

// 注册定时任务（每日凌晨 3 点执行），由 index.js 调用
export function scheduleBackups() {
  // 简易实现，避免引入额外依赖
  const ONE_HOUR = 60 * 60 * 1000;
  const ONE_MIN = 60 * 1000;
  function scheduleNext() {
    const now = new Date();
    const next = new Date(now);
    next.setHours(3, 0, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    const delay = next.getTime() - now.getTime();
    console.log(`[backup] 下次备份: ${next.toISOString()} (${(delay / ONE_HOUR).toFixed(1)} 小时后)`);
    setTimeout(async () => {
      try { await runBackup(); } catch { }
      scheduleNext();
    }, delay);
  }
  // 启动后 30 秒先做一次初始备份
  setTimeout(async () => {
    try { await runBackup(); } catch { }
    scheduleNext();
  }, 30 * 1000);
  console.log('[backup] 定时备份已注册（每日 03:00）');
}