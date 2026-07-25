// 鉴权路由（登录/登出/当前用户/改密）
import { Router } from 'express';
import { checkPassword, setPassword } from '../lib/password.js';
import { checkLoginLock, recordLoginFail, clearLoginFail } from '../lib/rate-limit.js';
import { auth } from './_shared.js';

const router = Router();

router.post('/login', async (req, res) => {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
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

export default router;
