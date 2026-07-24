// ZLMediaKit Hook 回调处理
// 房间状态鉴权：pending/ended 拒绝，ready/live 放行
import { getRoomByStream } from './room-manager.js';
import { auth } from './auth-manager.js';

// 通用：检查房间状态是否允许操作
function checkStreamAllowed(stream) {
  const room = getRoomByStream(stream);
  if (!room) return { code: -1, msg: `房间 ${stream} 不存在` };
  // ready（垫片）和 live（直播）允许推拉流；pending/ended 拒绝
  if (room.status === 'ready' || room.status === 'live') return { code: 0 };
  return { code: -1, msg: `房间状态 ${room.status}，不允许推拉流` };
}

export function handleOnPublish(req, res) {
  const { app, stream, ip, param } = req.body || {};
  // 先查房间状态
  const statusCheck = checkStreamAllowed(stream);
  if (statusCheck.code !== 0) {
    console.log(`[hook] on_publish 拒绝(状态) ${stream}: ${statusCheck.msg}`);
    return res.json(statusCheck);
  }
  // 再查鉴权白名单/token
  const authCheck = auth.checkPublish({ ip, param });
  if (authCheck.code !== 0) console.log(`[hook] on_publish 拒绝(鉴权) ${stream}: ${authCheck.msg}`);
  res.json(authCheck);
}

export function handleOnPlay(req, res) {
  const { app, stream, ip, param } = req.body || {};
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
