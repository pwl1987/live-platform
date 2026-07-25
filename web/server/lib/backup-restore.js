// 备份恢复：解压沙箱 + 多重防护 + 可选 RSA 签名校验（1-7 中备份路径穿越修复）
// 设计要点：
//  - 仅解压到 0700 权限的随机 UUID 临时目录，进程独占、导入完成/失败强制递归删除；
//  - 解压前遍历 tar 元数据，拒绝软链接/硬链接/设备文件/绝对路径/跨目录(../)；
//  - 解压期实时累计文件数量与总容量，超过上限立即中止（防 tar 炸弹打满磁盘 inode/容量）；
//  - 解压整体超时控制，畸形 tar 不再长时间阻塞进程；
//  - 全局解压并发限制，避免多用户同时导入打满 CPU/磁盘 IO；
//  - 解压完成后二次扫描：拦截可执行后缀、禁止恢复密钥类文件（session-secret.json/.env）；
//  - 可选：生产环境要求 RSA-SHA256 分离签名，校验失败直接丢弃、不进入解压流程。

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { randomUUID } from 'crypto';
import * as tar from 'tar';
import { DANGEROUS_EXT, parseBytes } from './upload-validation.js';

// 允许解压落入的容器根目录。
// 备份以 `tar -C /` 生成相对条目（app/config/...），恢复时须以容器根 `/` 为基准拼出绝对目标，
// 故 RESTORE_BASE 固定为 `/`（不要用 process.cwd()，否则 WORKDIR=/app 会拼出幽灵路径 /app/app/...）。
const RESTORE_BASE = process.env.RESTORE_ROOT || '/';
export const ALLOWED_RESTORE_ROOTS = ['app/config', 'app/media', 'app/data/record'];

// 密钥类文件：备份导入禁止恢复（标准备份不含这些文件，出现即视为恶意注入/伪造信任根）。
// 覆盖：会话密钥、环境配置，以及任意私钥/公钥(.pem/.key)——防止植入私钥或覆盖受信公钥后伪造签名。
// 注意：password.json / zlm-config.ini 属于标准备份内容，恢复时应保留，故不在此列。
export const PROTECTED_KEY_FILES = new Set(['session-secret.json', '.env']);
const PROTECTED_KEY_EXT = new Set(['pem', 'key']);
export function isProtectedKeyFile(name) {
  const base = path.basename(String(name));
  if (PROTECTED_KEY_FILES.has(base)) return true;
  const ext = path.extname(base).toLowerCase().replace(/^\./, '');
  return PROTECTED_KEY_EXT.has(ext);
}

// 临时目录（宿主机 /tmp，UUID 隔离）
const RESTORE_TMP_DIR = '/tmp';
const RESTORE_TMP_PREFIX = 'restore-';

// 解压炸弹防护阈值（环境变量可配）
const MAX_EXTRACT_BYTES = parseBytes(
  process.env.BACKUP_MAX_EXTRACT_BYTES,
  5 * 1024 * 1024 * 1024, // 默认 5GB
);
const MAX_ENTRIES = parseInt(process.env.BACKUP_MAX_ENTRIES || '200000', 10);
const EXTRACT_TIMEOUT_MS = parseInt(process.env.BACKUP_EXTRACT_TIMEOUT_MS || '120000', 10);
const CONCURRENCY = Math.max(1, parseInt(process.env.BACKUP_EXTRACT_CONCURRENCY || '1', 10));

// 解压并发信号量：限制同时解压任务数
let _active = 0;
const _queue = [];
function withExtractLock(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      _active++;
      Promise.resolve()
        .then(fn)
        .then((r) => resolve(r))
        .catch((e) => reject(e))
        .finally(() => {
          _active--;
          if (_queue.length) _queue.shift()();
        });
    };
    if (_active < CONCURRENCY) run();
    else _queue.push(run);
  });
}

// 允许进入解压流程的 tar 条目类型（其余一律拒绝，含软链接/硬链接/设备文件）
const ALLOWED_ENTRY_TYPES = new Set(['File', 'Directory']);

// 路径净化（纯函数，测试契约：非法即 throw）：
//  - 绝对路径 -> ABSOLUTE_PATH
//  - 含 ../ -> PATH_TRAVERSAL
export function sanitizeTarPath(name) {
  const p = String(name).replace(/\\/g, '/');
  if (p.startsWith('/')) {
    const e = new Error('absolute path');
    e.reason = 'ABSOLUTE_PATH';
    throw e;
  }
  const parts = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      const e = new Error('path traversal');
      e.reason = 'PATH_TRAVERSAL';
      throw e;
    }
    parts.push(seg);
  }
  return parts.join('/');
}

// 纯函数：校验单个 tar 条目（路径 + 类型）。非法即 throw（测试契约）
export function validateTarEntries(entries) {
  for (const e of entries) {
    const name = e.name;
    const type = e.type;
    if (!ALLOWED_ENTRY_TYPES.has(type)) {
      const err = new Error('special file');
      err.reason = 'SPECIAL_FILE';
      err.entry = name;
      err.type = type;
      throw err;
    }
    const norm = sanitizeTarPath(name); // 可能抛 ABSOLUTE_PATH / PATH_TRAVERSAL
    const full = path.join(RESTORE_BASE, norm);
    const allowed = ALLOWED_RESTORE_ROOTS.some((root) => {
      const r = path.join(RESTORE_BASE, root);
      return full === r || full.startsWith(r + path.sep);
    });
    if (!allowed) {
      const err = new Error('out of scope');
      err.reason = 'OUT_OF_SCOPE';
      err.entry = name;
      throw err;
    }
  }
  return { ok: true };
}

// 读取 tar 元数据（不落盘全部内容），用于解压前置校验
export async function inspectTarEntries(file) {
  const entries = [];
  await tar.t({
    file,
    onentry: (entry) => {
      entries.push({
        name: entry.header.path,
        type: entry.header.type,
        size: entry.header.size,
      });
    },
  });
  return entries;
}

// 解压前校验：gzip 头 + 路径/类型 + 作用域
export async function inspectAndValidate(file) {
  let buf;
  try {
    const fd = fs.openSync(file, 'r');
    buf = Buffer.alloc(2);
    fs.readSync(fd, buf, 0, 2, 0);
    fs.closeSync(fd);
  } catch (e) {
    return { ok: false, reason: 'READ_FAILED' };
  }
  if (!(buf[0] === 0x1f && buf[1] === 0x8b)) {
    return { ok: false, reason: 'NOT_GZIP' };
  }
  let entries;
  try {
    entries = await inspectTarEntries(file);
  } catch (e) {
    return { ok: false, reason: 'TAR_PARSE_ERROR' };
  }
  try {
    validateTarEntries(entries); // 非法即抛
  } catch (e) {
    return { ok: false, reason: e.reason, entry: e.entry, type: e.type };
  }
  return { ok: true, entries };
}

// 解压完成后二次扫描：可执行后缀 + 密钥文件
function scanExtracted(tmpRoot) {
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const fp = path.join(dir, name);
      let st;
      try {
        st = fs.statSync(fp);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(fp);
        continue;
      }
      const ext = path.extname(name).toLowerCase().replace(/^\./, '');
      if (DANGEROUS_EXT.has(ext)) {
        const err = new Error('dangerous content');
        err.reason = 'DANGEROUS_CONTENT';
        err.entry = name;
        err.ext = ext;
        throw err;
      }
      if (isProtectedKeyFile(name)) {
        const err = new Error('key file protected');
        err.reason = 'KEYFILE_PROTECTED';
        err.entry = name;
        throw err;
      }
    }
  };
  walk(tmpRoot);
}

// RSA-SHA256 分离签名校验（防篡改，需公钥；生产环境由 BACKUP_PUBLIC_KEY 指定）
function loadPublicKey() {
  const p = process.env.BACKUP_PUBLIC_KEY;
  if (!p) return null;
  try {
    return fs.readFileSync(p, 'utf-8');
  } catch {
    return null;
  }
}

// 是否强制要求签名（1-7 方案1：生产默认强制）
//  - 显式 dev（ENV_MODE/NODE_ENV=development）：不强制（便于本地开发导入）
//  - 生产（含未设 ENV 的裸跑，默认采取最大安全 posture）：强制要求签名
//  - 显式 BACKUP_ALLOW_UNSIGNED_IMPORT=true 可临时放行（不推荐用于生产）
export function backupSignatureRequired() {
  if (process.env.BACKUP_ALLOW_UNSIGNED_IMPORT === 'true') return false;
  const isDev = process.env.ENV_MODE === 'development' || process.env.NODE_ENV === 'development';
  if (isDev) return !!loadPublicKey();
  return true; // 生产默认强制
}

// 是否已配置公钥（路由层用于提示"未配置 BACKUP_PUBLIC_KEY"）
export function hasBackupPublicKey() {
  return !!loadPublicKey();
}

export function verifyBackupSignature(data, sig, publicKeyPem) {
  const pub = publicKeyPem || loadPublicKey();
  if (!pub) throw new Error('NO_PUBLIC_KEY');
  const sigBuf = Buffer.isBuffer(sig) ? sig : fs.readFileSync(sig);
  const verifier = crypto.createVerify('sha256');
  if (Buffer.isBuffer(data)) {
    verifier.update(data);
  } else {
    // 流式读取，避免 5GB 备份整包读入内存导致 OOM
    const fd = fs.openSync(data, 'r');
    try {
      const buf = Buffer.alloc(1024 * 1024);
      let n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) verifier.update(buf.subarray(0, n));
    } finally {
      fs.closeSync(fd);
    }
  }
  return verifier.verify({ key: pub, padding: crypto.constants.RSA_PKCS1_PADDING }, sigBuf);
}

export function signBackupFile(filePath, privateKeyPem) {
  const data = fs.readFileSync(filePath);
  return crypto.sign('sha256', data, { key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING });
}

// 在带超时的并发锁内执行解压，防护 tar 炸弹与长时间阻塞
async function extractWithGuards(file, tmpRoot) {
  let totalBytes = 0;
  let entryCount = 0;
  let abortReason = null;

  const extractPromise = tar.x({
    file,
    cwd: tmpRoot,
    gzip: true,
    filter: (entryPath, stat) => {
      if (abortReason) return false;
      // 路径/类型前置校验（非法即视为拒绝该条目）
      try {
        validateTarEntries([{ name: entryPath, type: stat.type }]);
      } catch {
        return false;
      }
      if (stat.type === 'File') {
        entryCount++;
        totalBytes += stat.size || 0;
        if (entryCount > MAX_ENTRIES) {
          abortReason = 'ENTRY_LIMIT';
          return false;
        }
        if (totalBytes > MAX_EXTRACT_BYTES) {
          abortReason = 'SIZE_LIMIT';
          return false;
        }
      }
      return true;
    },
  });
  // 吞掉解压内部错误，避免超时清理引发未处理拒绝；错误通过下方 extractErr 暴露
  let extractErr = null;
  extractPromise.catch((e) => {
    extractErr = e;
  });

  const timedOut = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(true), EXTRACT_TIMEOUT_MS);
    extractPromise.then(() => {
      clearTimeout(t);
      resolve(false);
    });
  });

  if (timedOut) {
    abortReason = 'EXTRACT_TIMEOUT'; // 通知 filter 停止接收后续条目，避免后台 tar 流继续落盘
    // 等待后台 tar 流尽快结束（filter 已拒绝剩余条目，不会再写文件），最长再等 5s
    await Promise.race([extractPromise.catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
    return { ok: false, reason: 'EXTRACT_TIMEOUT' };
  }
  if (extractErr) return { ok: false, reason: 'EXTRACT_FAILED' };
  if (abortReason) return { ok: false, reason: abortReason };
  return { ok: true };
}

// 主入口：校验 + 解压 + 二次扫描 + 搬移
// opts.unsafe: 跳过前置校验（仅测试用）
export async function restoreBackupFromFile(file, opts = {}) {
  let entries = [];
  if (!opts.unsafe) {
    const v = await inspectAndValidate(file);
    if (!v.ok) return { ok: false, reason: v.reason, entry: v.entry, type: v.type };
    entries = v.entries;
  }

  const tmpRoot = path.join(RESTORE_TMP_DIR, `${RESTORE_TMP_PREFIX}${randomUUID()}`);
  const cleanup = () => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* ignore */
    }
  };

  try {
    fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    const ex = await withExtractLock(() => extractWithGuards(file, tmpRoot));
    if (!ex.ok) {
      cleanup();
      return ex;
    }
    // 二次扫描
    try {
      scanExtracted(tmpRoot);
    } catch (e) {
      cleanup();
      return { ok: false, reason: e.reason, entry: e.entry, ext: e.ext };
    }
    // 逐条目搬移到运行容器
    for (const en of entries) {
      let norm;
      try {
        norm = sanitizeTarPath(en.name);
      } catch {
        cleanup();
        return { ok: false, reason: 'OUT_OF_SCOPE', entry: en.name };
      }
      if (isProtectedKeyFile(norm)) {
        cleanup();
        return { ok: false, reason: 'KEYFILE_PROTECTED', entry: en.name };
      }
      const src = path.join(tmpRoot, norm);
      const dst = path.join(RESTORE_BASE, norm);
      if (!dst.startsWith(path.join(RESTORE_BASE, path.sep))) {
        cleanup();
        return { ok: false, reason: 'OUT_OF_SCOPE', entry: en.name };
      }
      if (en.type === 'Directory') {
        fs.mkdirSync(dst, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        try {
          fs.renameSync(src, dst);
        } catch (e) {
          if (e && e.code === 'EXDEV') {
            // 跨文件系统：复制后删除源（rename 无法跨挂载点）
            fs.copyFileSync(src, dst);
            fs.unlinkSync(src);
          } else {
            throw e;
          }
        }
      }
    }
  } catch (e) {
    cleanup();
    return { ok: false, reason: e && e.reason ? e.reason : 'EXTRACT_FAILED' };
  }

  cleanup();
  return { ok: true, entries };
}

// 清理残留解压临时目录（导入崩溃/异常退出时兜底）
export function cleanupStaleRestoreTemp(maxAgeMs = 600000) {
  let n = 0;
  try {
    for (const name of fs.readdirSync(RESTORE_TMP_DIR)) {
      if (!name.startsWith(RESTORE_TMP_PREFIX)) continue;
      const fp = path.join(RESTORE_TMP_DIR, name);
      let st;
      try {
        st = fs.statSync(fp);
      } catch {
        continue;
      }
      const mtime = st.mtimeMs || st.birthtimeMs || 0;
      const age = Date.now() - mtime;
      if (age > maxAgeMs) {
        try {
          fs.rmSync(fp, { recursive: true, force: true, maxRetries: 3 });
          n++;
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
  return n;
}

let _reaperTimer = null;
export function startRestoreTempReaper(intervalMs = 300000) {
  if (_reaperTimer) return;
  cleanupStaleRestoreTemp();
  _reaperTimer = setInterval(() => cleanupStaleRestoreTemp(), intervalMs);
  if (typeof _reaperTimer.unref === 'function') _reaperTimer.unref();
}
