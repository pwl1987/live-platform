// StoreDriver 实现：JSON 文件后端（默认）
// 接口与 sqlite-driver.js 完全一致，业务经 store.js 门面调用，切换后端零改动。
// 数据模型：每个集合一个 config/<name>.json（运行时态在 config/runtime/）。
import fs from 'fs';
import path from 'path';

// configDir() 惰性读取：避免模块级常量在首次加载时冻结 process.env.CONFIG_PATH，
// 使测试中切换 CONFIG_PATH 或同进程多次初始化都能拿到正确的当前目录。
function configDir() {
  return process.env.CONFIG_PATH || path.join(process.cwd(), 'config');
}
export const name = 'json';

function writeFileInner(file, data) {
  if (!fs.existsSync(configDir())) fs.mkdirSync(configDir(), { recursive: true });
  const fp = path.join(configDir(), file);
  const tmp = `${fp}.tmp`;
  const bak = `${fp}.bak`;
  const json = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmp, json);
  if (fs.existsSync(fp)) { try { fs.copyFileSync(fp, bak); } catch { } }
  fs.renameSync(tmp, fp);
  return data;
}

function readFileInner(file) {
  const fp = path.join(configDir(), file);
  try {
    return JSON.parse(fs.readFileSync(fp, 'utf-8'));
  } catch (e) {
    const bak = `${fp}.bak`;
    if (fs.existsSync(bak)) {
      console.warn(`[json-driver] ${file} 主文件损坏，回退 .bak`);
      try {
        const data = JSON.parse(fs.readFileSync(bak, 'utf-8'));
        fs.writeFileSync(fp, JSON.stringify(data, null, 2));
        return data;
      } catch { }
    }
    throw e;
  }
}

function runtimeDir() {
  const d = path.join(configDir(), 'runtime');
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  return d;
}

export function readJSON(file) { return readFileInner(file); }
export function writeJSON(file, data) { return writeFileInner(file, data); }
export function ensureStore(file, defaultValue) {
  if (!fs.existsSync(configDir())) fs.mkdirSync(configDir(), { recursive: true });
  const fp = path.join(configDir(), file);
  if (!fs.existsSync(fp)) { writeFileInner(file, defaultValue); return defaultValue; }
  return readFileInner(file);
}
export function readRuntimeJSON(file) {
  const fp = path.join(runtimeDir(), `${file}.json`);
  if (!fs.existsSync(fp)) return null;
  try { return JSON.parse(fs.readFileSync(fp, 'utf-8')); } catch { return null; }
}
export function writeRuntimeJSON(file, data) {
  const fp = path.join(runtimeDir(), `${file}.json`);
  const tmp = `${fp}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, fp);
  return data;
}
export function deleteRuntimeJSON(file) {
  const fp = path.join(runtimeDir(), `${file}.json`);
  if (fs.existsSync(fp)) try { fs.unlinkSync(fp); } catch { }
}
export function listKvKeys(table = 'kv_store') {
  const isRuntime = table && String(table).includes('runtime');
  const dir = isRuntime ? path.join(configDir(), 'runtime') : configDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { name: f.replace(/\.json$/, ''), mtime: st.mtimeMs };
    });
}
export function closeStore() { /* 文件后端无需关闭连接 */ }

// ===== Story 1.3 JSON→SQLite 迁移辅助：扫描可迁移源文件 =====
// 排除安全敏感文件（password.json / session-secret.json 由各自模块直接 fs 读写，不进 store）
// 与 .bak 备份文件；其余 config/*.json 视为业务集合，runtime/*.json 视为运行时态。
const MIGRATE_EXCLUDE = new Set(['password.json', 'session-secret.json']);

export function scanJsonFiles() {
  const config = [];
  const runtime = [];
  if (fs.existsSync(configDir())) {
    for (const f of fs.readdirSync(configDir())) {
      if (!f.endsWith('.json') || f.endsWith('.bak')) continue;
      if (MIGRATE_EXCLUDE.has(f)) continue;
      const fp = path.join(configDir(), f);
      if (fs.statSync(fp).isFile()) config.push(f);
    }
  }
  const rd = path.join(configDir(), 'runtime');
  if (fs.existsSync(rd)) {
    for (const f of fs.readdirSync(rd)) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(rd, f);
      if (fs.statSync(fp).isFile()) runtime.push(f.replace(/\.json$/, ''));
    }
  }
  return { config, runtime };
}
export function readFileRaw(file) {
  try { return JSON.parse(fs.readFileSync(path.join(configDir(), file), 'utf-8')); }
  catch { return undefined; }
}
export function readRuntimeRaw(file) {
  try { return JSON.parse(fs.readFileSync(path.join(configDir(), 'runtime', `${file}.json`), 'utf-8')); }
  catch { return undefined; }
}

// json 后端无需迁移/完整性校验（本身即文件，且读时已有 .bak 回退）
export function init() { return { ok: true, migrated: 0 }; }
