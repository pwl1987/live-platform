// 密码管理：首次启动强制设置密码，强度校验
// 优先级：环境变量 WEB_PASSWORD > 数据库存储的 password_hash > 随机生成
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const CONFIG_DIR = process.env.CONFIG_PATH || path.join(process.cwd(), 'config');
const PWD_FILE = process.env.PASSWORD_FILE || path.join(CONFIG_DIR, 'password.json');

function readFile() {
    if (!fs.existsSync(PWD_FILE)) return null;
    try { return JSON.parse(fs.readFileSync(PWD_FILE, 'utf-8')); } catch { return null; }
}
function writeFile(data) {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const tmp = PWD_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, PWD_FILE);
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
function getCurrent() {
    const envPwd = process.env.WEB_PASSWORD;
    if (envPwd && envPwd.length >= 12) {
        // env 模式：直接当明文使用（旧行为，但要求 12+ 位）
        return { source: 'env', plaintext: envPwd, hash: null, salt: null, mustChange: false };
    }
    const file = readFile();
    if (file && file.hash) {
        return { source: 'db', plaintext: null, hash: file.hash, salt: file.salt, mustChange: !!file.mustChange };
    }
    // 首次启动：生成强密码
    const generated = generateRandom();
    const { salt, hash: h } = makeHash(generated);
    writeFile({ salt, hash: h, createdAt: new Date().toISOString(), mustChange: true });
    console.log('\n' + '='.repeat(70));
    console.log('[password] 首次启动，已自动生成强密码（仅在容器日志中显示一次）:');
    console.log(`  用户名: admin`);
    console.log(`  密  码: ${generated}`);
    console.log('  请登录后立即修改！');
    console.log('='.repeat(70) + '\n');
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
export function checkPassword(input) {
    const cur = getCurrent();
    if (cur.source === 'env') return { ok: input === cur.plaintext, mustChange: false };
    return { ok: verify(input, cur.salt, cur.hash), mustChange: cur.mustChange };
}

// 修改密码
export function setPassword(newPwd) {
    const err = checkStrength(newPwd);
    if (err) throw new Error(err);
    const { salt, hash: h } = makeHash(newPwd);
    writeFile({ salt, hash: h, createdAt: new Date().toISOString(), mustChange: false, updatedAt: new Date().toISOString() });
    return true;
}

// 用于首次启动时打印
export function initPassword() { getCurrent(); }