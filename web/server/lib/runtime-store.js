// P5: 运行时状态持久化
// 把原本仅存于内存的状态（switcher / delay / audio）序列化到 config/runtime/*.json
// web 重启后自动恢复，孤儿 job 由常驻 ffmpeg 服务 adopt（不再由 web 清理容器，AD-7）
import fs from 'fs';
import path from 'path';

const CONFIG_DIR = process.env.CONFIG_PATH || path.join(process.cwd(), 'config');
const RUNTIME_DIR = path.join(CONFIG_DIR, 'runtime');

function ensureDir() {
  if (!fs.existsSync(RUNTIME_DIR)) fs.mkdirSync(RUNTIME_DIR, { recursive: true });
}

function fp(name) { return path.join(RUNTIME_DIR, `${name}.json`); }

// 原子读
export function loadRuntime(name, fallback = null) {
  ensureDir();
  const f = fp(name);
  if (!fs.existsSync(f)) return fallback;
  try { return JSON.parse(fs.readFileSync(f, 'utf-8')); }
  catch { return fallback; }
}

// 原子写（与 store.js 一致的 .tmp + rename）
export function saveRuntime(name, data) {
  ensureDir();
  const f = fp(name);
  const tmp = `${f}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, f);
  return data;
}

// 删除某项（如 switcher 已 stopDelay）
export function deleteRuntime(name) {
  const f = fp(name);
  if (fs.existsSync(f)) try { fs.unlinkSync(f); } catch {}
}