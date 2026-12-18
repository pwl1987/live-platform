// 回归测试（对抗测试 Finding 1）：hook 网段信任必须用真实 TCP 对端，
// req.ip 受 trust proxy 影响可被 X-Forwarded-For 伪造内网来源绕过网段限制。
// 技巧：把 ALLOWED_HOOK_CIDRS 设为不可能的网段，使真实回环对端不可信——
// 修复前（看 req.ip）：XFF=172.17.0.9 会被当内网放行；修复后（看 socket）：必须 403。
process.env.ALLOWED_HOOK_CIDRS = '203.0.113.0/24'; // TEST-NET-3，本机不可能落在其中
const { default: hookRouter } = await import('../hook.js');

import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';

function listen(app, fn) {
  return new Promise((resolve, reject) => {
    const srv = app.listen(0, async () => {
      try { await fn(srv.address().port); resolve(); } catch (e) { reject(e); }
      finally { srv.close(); }
    });
  });
}

test('hook 信任只看真实 TCP 对端，不受 XFF 伪造影响', async () => {
  const app = express();
  app.set('trust proxy', 1); // 复刻生产配置：req.ip 跟随 XFF
  app.use(express.json());
  app.use('/api', hookRouter);
  await listen(app, async (port) => {
    const url = `http://127.0.0.1:${port}/api/hook/on_publish?app=live&stream=t&ip=1.2.3.4&params=`;
    const post = (headers) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
    // 1. 真实对端(回环) + XFF 伪装内网：修复前 req.ip=172.17.0.9 会放行，修复后必须 403
    const spoof = await post({ 'x-forwarded-for': '172.17.0.9' });
    assert.equal(spoof.status, 403, 'XFF 伪装内网不得通过网段信任');
    // 2. 真实对端(回环) + XFF 恰好是白名单网段：XFF 也不得放行
    const spoofAllowed = await post({ 'x-forwarded-for': '203.0.113.5' });
    assert.equal(spoofAllowed.status, 403, 'XFF 落在白名单也不得放行');
    // 3. 无 XFF 的不可信对端：基准 403
    const plain = await post({});
    assert.equal(plain.status, 403);
  });
});
