// ZLMediaKit Hook 回调处理
// 房间状态鉴权：pending/ended 拒绝，ready/live 放行
import { getRoomByStream } from './room-manager.js';
import { auth } from './auth-manager.js';

// 判断 IP 是否落在指定 CIDR 内（纯函数，便于单测）。默认内部网段 172.16.0.0/12（Docker 默认 bridge）。
function ipToNum(ip) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip || '')) return null;
  return ip.split('.').reduce((acc, o) => (acc * 256 + parseInt(o, 10)) >>> 0, 0);
}
export function ipInCidr(ip, cidr) {
  if (!ip || !cidr) return false;
  const [base, bitsStr] = cidr.split('/');
  const bits = parseInt(bitsStr, 10);
  if (!Number.isFinite(bits)) return false;
  const ipNum = ipToNum(ip);
  const baseNum = ipToNum(base);
  if (ipNum == null || baseNum == null) return false;
  const mask = bits <= 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipNum & mask) === (baseNum & mask);
}
function isInternalIp(ip) {
  const cidr = process.env.LP_INTERNAL_CIDR || '172.16.0.0/12';
  return ipInCidr(ip, cidr);
}

// 通用：检查房间状态是否允许操作
function checkStreamAllowed(stream) {
  const room = getRoomByStream(stream);
  if (!room) return { code: -1, msg: `房间 ${stream} 不存在` };
  // ready（垫片）和 live（直播）允许推拉流；pending/ended 拒绝
  if (room.status === 'ready' || room.status === 'live') return { code: 0 };
  return { code: -1, msg: `房间状态 ${room.status}，不允许推拉流` };
}

export function handleOnPublish(req, res) {
  const { stream, ip, param } = req.body || {};
  // 先查房间状态
  const statusCheck = checkStreamAllowed(stream);
  if (statusCheck.code !== 0) {
    console.log(`[hook] on_publish 拒绝(状态) ${stream}: ${statusCheck.msg}`);
    return res.json(statusCheck);
  }
  // ready + 已设垫片：流名由平台 filler（ffmpeg 服务，内部网段）占用，拒绝外部推流抢占，
  // 避免用户推流顶掉垫片导致预览 404 / 垫片静默消失（fix: ready 状态垫片应稳定占有流名）。
  const room = getRoomByStream(stream);
  if (room && room.status === 'ready' && room.filler && !room.fillerActive && !isInternalIp(ip)) {
    console.log(`[hook] on_publish 拒绝(外部抢占 ready+filler) ${stream} from ${ip}`);
    return res.json({ code: -1, msg: 'ready 状态由平台垫片占用，禁止外部推流' });
  }
  // 再查鉴权白名单/token
  const authCheck = auth.checkPublish({ ip, param });
  if (authCheck.code !== 0) console.log(`[hook] on_publish 拒绝(鉴权) ${stream}: ${authCheck.msg}`);
  res.json(authCheck);
}

export function handleOnPlay(req, res) {
  const { stream, ip, param } = req.body || {};
  const statusCheck = checkStreamAllowed(stream);
  if (statusCheck.code !== 0) {
    console.log(`[hook] on_play 拒绝(状态) ${stream}: ${statusCheck.msg}`);
    return res.json(statusCheck);
  }
  const authCheck = auth.checkPlay({ ip, param });
  res.json(authCheck);
}

export function handleOnStreamChanged(req, res) {
  const { app, stream, regist } = req.body || {};
  if (regist) console.log(`[hook] 流注册 ${app}/${stream}`);
  res.json({ code: 0 });
}
export function handleOnStreamNotFound(req, res) { res.json({ code: 0 }); }
export function handleOnStreamNoneReader(req, res) { res.json({ code: 0, close: false }); }
export function handleOnRecordMp4(req, res) {
  const { file_path, stream } = req.body || {};
  console.log(`[hook] 录制完成 ${stream}: ${file_path}`);
  res.json({ code: 0 });
}
export function handleOnServerStarted(req, res) { console.log('[hook] ZLM 已启动'); res.json({ code: 0 }); }
export function handleOnServerKeepalive(req, res) { res.json({ code: 0 }); }
export function handleOnFlowReport(req, res) { res.json({ code: 0 }); }
