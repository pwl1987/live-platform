// 鉴权路由（登录/登出/当前用户/改密/两步验证）
import { Router } from 'express';
import {
  checkPassword, setPassword, readTwoFactorState, generateTwoFactorSecret,
  enableTwoFactor, disableTwoFactor, verifyTwoFactor, consumeRecoveryCode, regenerateRecoveryCodes,
} from '../lib/password.js';
import { checkLoginLock, recordLoginFail, clearLoginFail } from '../lib/rate-limit.js';
import { auth } from './_shared.js';

const router = Router();

router.post('/login', async (req, res) => {
  // 限流记键用真实 TCP 对端：req.ip 受 trust proxy 影响可被 X-Forwarded-For 轮换绕过锁定
  const ip = req.socket?.remoteAddress || 'unknown';
  // 1. 限流检查
  const lock = checkLoginLock(ip);
  if (lock.locked) {
    return res.status(429).json({ error: '登录尝试过多，请 15 分钟后再试', retryAfter: lock.retryAfter });
  }
  // 2. 校验密码
  let result;
  try {
    result = await checkPassword((req.body || {}).password);
  } catch (e) {
    return res.status(500).json({ error: '密码校验失败: ' + e.message });
  }
  if (!result.ok) {
    const fail = recordLoginFail(ip);
    if (fail.locked) return res.status(429).json({ error: '登录失败次数过多，IP 已锁定 15 分钟', retryAfter: fail.retryAfter });
    return res.status(401).json({ error: '密码错误', remaining: fail.remaining });
  }
  // 3. 成功：清空失败记录
  clearLoginFail(ip);
  if (result.twoFactorRequired) {
    // 已通过密码校验，但尚未完成第二步验证：仅置 pending 标记，不建立登录会话
    req.session.pending2fa = true;
    return res.json({ ok: true, twoFactorRequired: true });
  }
  req.session.user = { role: 'admin', loginAt: Date.now(), mustChangePassword: result.mustChange };
  res.json({ ok: true, user: req.session.user });
});

router.post('/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));

router.get('/me', auth, (req, res) => res.json({ user: req.session.user }));

// 修改密码
router.post('/change-password', auth, async (req, res) => {
  try {
    await setPassword((req.body || {}).newPassword);
    res.json({ ok: true, msg: '密码已更新，下次登录生效' });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ===== 两步验证（2FA）登录第二步 =====
// 前置：/login 已通过密码校验并置 pending2fa；本接口完成 TOTP/恢复码验证后建立会话
router.post('/login/2fa', async (req, res) => {
  if (!req.session?.pending2fa) return res.status(401).json({ error: '请先完成密码验证' });
  const ip = req.socket?.remoteAddress || 'unknown';
  const lock = checkLoginLock(ip);
  if (lock.locked) return res.status(429).json({ error: '尝试过多，请 15 分钟后再试', retryAfter: lock.retryAfter });
  const body = req.body || {};
  let ok = false;
  try {
    if (body.recoveryCode) ok = await consumeRecoveryCode(String(body.recoveryCode));
    else if (body.code) ok = await verifyTwoFactor(String(body.code));
  } catch (e) {
    return res.status(500).json({ error: '验证失败: ' + e.message });
  }
  if (!ok) {
    const fail = recordLoginFail(ip);
    if (fail.locked) return res.status(429).json({ error: '失败次数过多，IP 已锁定 15 分钟', retryAfter: fail.retryAfter });
    return res.status(401).json({ error: '验证码错误', remaining: fail.remaining });
  }
  clearLoginFail(ip);
  req.session.user = { role: 'admin', loginAt: Date.now(), mustChangePassword: false };
  delete req.session.pending2fa;
  res.json({ ok: true, user: req.session.user });
});

// ===== 两步验证（2FA）设置（需登录） =====
router.get('/2fa/status', auth, async (req, res) => {
  try { res.json(await readTwoFactorState()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// 生成新密钥（暂存于 session，确认后才会落盘启用）
router.post('/2fa/setup', auth, async (req, res) => {
  try {
    const st = await readTwoFactorState();
    if (!st.available) return res.status(400).json({ error: '当前密码模式不支持两步验证，请先修改密码交由文件管理' });
    if (st.enabled) return res.status(400).json({ error: '两步验证已启用' });
    const label = (req.body && req.body.label) || 'admin';
    const { secret, otpauth } = generateTwoFactorSecret(label);
    req.session.twoFactorSetup = { secret };
    res.json({ secret, otpauth });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 确认启用：校验 Authenticator 生成的码，写入密钥并生成恢复码（明文仅返回一次）
router.post('/2fa/confirm', auth, async (req, res) => {
  const setup = req.session.twoFactorSetup;
  if (!setup || !setup.secret) return res.status(400).json({ error: '请先调用 /2fa/setup 生成密钥' });
  try {
    const { recoveryCodes } = await enableTwoFactor(setup.secret, String((req.body || {}).token));
    delete req.session.twoFactorSetup;
    res.json({ ok: true, recoveryCodes });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 禁用（需当前有效 TOTP 码确认身份）
router.post('/2fa/disable', auth, async (req, res) => {
  try { await disableTwoFactor(String((req.body || {}).token)); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// 重新生成恢复码（旧码作废）
router.post('/2fa/recovery/regenerate', auth, async (req, res) => {
  try { const r = await regenerateRecoveryCodes(String((req.body || {}).token)); res.json({ ok: true, ...r }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

export default router;
