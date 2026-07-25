// 密码管理：首次启动强制设置密码，强度校验
// 优先级：环境变量 WEB_PASSWORD > 数据库存储的 password_hash > 随机生成
// 2-5 / L-04：文件读取改为 fs.promises 异步，避免阻塞启动事件循环；加载失败抛出明确错误
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';

const CONFIG_DIR = process.env.CONFIG_PATH || path.join(process.cwd(), 'config');
const PWD_FILE = process.env.PASSWORD_FILE || path.join(CONFIG_DIR, 'password.json');

// 异步读取密码文件：ENOENT（首次启动）返回 null；其它读取/解析错误抛出明确错误
async function readFile() {
  if (!fs.existsSync(PWD_FILE)) return null;
  try {
    const raw = await fs.promises.readFile(PWD_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`读取密码文件失败 (${PWD_FILE}): ${e.message}`, { cause: e });
  }
}

// 异步写入（原子：先写 .tmp 再 rename）
async function writeFile(data) {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = PWD_FILE + '.tmp';
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.promises.rename(tmp, PWD_FILE);
}

// PBKDF2 哈希（Node 原生，零依赖）
function makeHash(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex');
  return { salt, hash: h, algo: 'pbkdf2-sha256-100000' };
}
function verify(password, salt, expectedHash) {
  const { hash: actual } = makeHash(password, salt);
  return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expectedHash, 'hex'));
}

// 密码强度：12 位以上，必须含大小写字母 + 数字
function checkStrength(pwd) {
  if (typeof pwd !== 'string' || pwd.length < 12) return '密码至少 12 位';
  if (!/[a-z]/.test(pwd)) return '密码必须含小写字母';
  if (!/[A-Z]/.test(pwd)) return '密码必须含大写字母';
  if (!/[0-9]/.test(pwd)) return '密码必须含数字';
  if (pwd.length < 14 && !/[^a-zA-Z0-9]/.test(pwd)) return '密码建议包含特殊字符';
  return null; // 通过
}

// 获取当前生效密码：env > db > 首次启动生成并打印
async function getCurrent() {
  const envPwd = process.env.WEB_PASSWORD;
  if (envPwd && envPwd.length >= 12) {
    // env 模式：直接当明文使用（旧行为，但要求 12+ 位）
    return { source: 'env', plaintext: envPwd, hash: null, salt: null, mustChange: false };
  }
  const file = await readFile();
  if (file && file.hash) {
    return { source: 'db', plaintext: null, hash: file.hash, salt: file.salt, mustChange: !!file.mustChange };
  }
  // 首次启动：生成强密码
  const generated = generateRandom();
  const { salt, hash: h } = makeHash(generated);
  await writeFile({ salt, hash: h, createdAt: new Date().toISOString(), mustChange: true });
  logger.info('\n' + '='.repeat(70));
  logger.info('[password] 首次启动，已自动生成强密码（仅在容器日志中显示一次）:');
  logger.info('  用户名: admin');
  logger.info(`  密  码: ${generated}`);
  logger.info('  请登录后立即修改！');
  logger.info('='.repeat(70));
  return { source: 'generated', plaintext: generated, hash: h, salt, mustChange: true };
}

function generateRandom() {
  // 16 位随机密码：大小写 + 数字 + 2 个特殊字符
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const special = '!@#$%&*';
  const all = upper + lower + digits + special;
  let pwd = '';
  // 保证 4 类各至少 1 个
  pwd += upper[Math.floor(Math.random() * upper.length)];
  pwd += lower[Math.floor(Math.random() * lower.length)];
  pwd += digits[Math.floor(Math.random() * digits.length)];
  pwd += special[Math.floor(Math.random() * special.length)];
  for (let i = 4; i < 16; i++) pwd += all[Math.floor(Math.random() * all.length)];
  return pwd.split('').sort(() => Math.random() - 0.5).join('');
}

// 校验密码
export async function checkPassword(input) {
  const cur = await getCurrent();
  if (cur.source === 'env') return { ok: input === cur.plaintext, mustChange: false };
  return { ok: verify(input, cur.salt, cur.hash), mustChange: cur.mustChange };
}

// 修改密码
export async function setPassword(newPwd) {
  const err = checkStrength(newPwd);
  if (err) throw new Error(err);
  const { salt, hash: h } = makeHash(newPwd);
  await writeFile({ salt, hash: h, createdAt: new Date().toISOString(), mustChange: false, updatedAt: new Date().toISOString() });
  return true;
}

// 用于首次启动时打印（异步，不阻塞事件循环；失败仅记录日志，不阻断启动）
export function initPassword() {
  return getCurrent().catch((e) => logger.error({ err: e.message }, '[password] 初始化失败'));
}
