// ZLM 回调路由（免登录）。
// 鉴权模型：经核实 ZLM 在 hook 回调中【不会】携带 secret（config.ini 的 [hook] 段所有
// on_* URL 均为裸地址，ZLMediaKit 也不自动追加 ?secret=），因此无法用 secret 校验。
// 本项目 zlm 与 web 同属 docker 内网，回调来源为 zlm 容器，故采用「来源网段信任」做纵深防御：
// 仅允许来自私有/回环网段（或由 ALLOWED_HOOK_CIDRS 显式指定）的请求，拒绝公网伪造回调。
import { Router } from 'express';
import * as hook from '../lib/hook-handler.js';
import { logger } from '../lib/logger.js';

const router = Router();

// 默认信任私有网段 + 回环（docker compose 默认网络下 zlm 容器 IP 落在 172.16/12 内）。
// 如需更严格限制，设置 ALLOWED_HOOK_CIDRS=192.168.1.0/24,10.0.0.0/8 等覆盖默认。
const PRIVATE_CIDRS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8'];
const allowedCidrs = (process.env.ALLOWED_HOOK_CIDRS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const trustCidrs = allowedCidrs.length > 0 ? allowedCidrs : PRIVATE_CIDRS;

function ipToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = (n << 8) | v;
  }
  return n >>> 0;
}

function inCidr(ipInt, cidr) {
  const [base, bits = '32'] = cidr.split('/');
  const baseInt = ipToInt(base);
  const maskBits = Number(bits);
  if (baseInt === null || !Number.isInteger(maskBits) || maskBits < 0 || maskBits > 32) return false;
  const mask = maskBits === 0 ? 0 : (0xffffffff << (32 - maskBits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function isTrustedHookSource(req) {
  // 必须用真实 TCP 对端：req.ip 受 trust proxy 影响可被 X-Forwarded-For 伪造
  const ip = req.socket?.remoteAddress || '';
  const ipv4 = ip.replace(/^::ffff:/, '').replace(/^::1$/, '127.0.0.1');
  const ipInt = ipToInt(ipv4);
  if (ipInt === null) return false;
  return trustCidrs.some((c) => inCidr(ipInt, c));
}

router.use((req, res, next) => {
  if (isTrustedHookSource(req)) return next();
  logger.warn({ ip: req.ip, path: req.path }, 'ZLM hook 回调来源不在信任网段（疑似外部伪造）');
  return res.status(403).json({ code: -1, msg: 'untrusted hook source' });
});

router.post('/hook/on_publish', hook.handleOnPublish);
router.post('/hook/on_play', hook.handleOnPlay);
router.post('/hook/on_stream_changed', hook.handleOnStreamChanged);
router.post('/hook/on_stream_not_found', hook.handleOnStreamNotFound);
router.post('/hook/on_stream_none_reader', hook.handleOnStreamNoneReader);
router.post('/hook/on_record_mp4', hook.handleOnRecordMp4);
router.post('/hook/on_server_started', hook.handleOnServerStarted);
router.post('/hook/on_server_keepalive', hook.handleOnServerKeepalive);
router.post('/hook/on_flow_report', hook.handleOnFlowReport);

export default router;
