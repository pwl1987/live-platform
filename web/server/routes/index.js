// API 路由（四状态机 + 角标 + EPG + 延时 + 音频 + 切播）
import { Router } from 'express';
import * as hook from '../lib/hook-handler.js';
import * as zlm from '../lib/zlm-client.js';
import * as monitor from '../lib/monitor.js';
import { generateUrls } from '../lib/url-generator.js';
import { rooms } from '../lib/room-manager.js';
import { overlays } from '../lib/overlay-manager.js';
import { startDelay, stopDelay, adjustDelay } from '../lib/delay-manager.js';
import { startAudioNormalize, stopAudioNormalize, startAudioMonitor, stopAudioMonitor, getAudioMonitorStatus } from '../lib/audio-manager.js';
import { startSwitcher, stopSwitcher, switchTo, getSwitcherState } from '../lib/switcher-manager.js';
import { epg } from '../lib/epg-manager.js';
import { checkStream } from '../lib/stream-checker.js';
import { scheduleRoom, unscheduleAll } from '../lib/scheduler.js';
import { auth as authMgr } from '../lib/auth-manager.js';
import { listManagedContainers } from '../lib/docker-orchestrator.js';
import { runBackup, listBackups } from '../lib/backup.js';
import { checkPassword, setPassword } from '../lib/password.js';
import { checkLoginLock, recordLoginFail, clearLoginFail } from '../lib/rate-limit.js';
import { listAudit, clearAudit } from '../lib/audit.js';
import multer from 'multer';
import path from 'path';
import fs from 'fs';

const router = Router();
function auth(req, res, next) {
  if (req.session?.user) return next();
  if (req.path.startsWith('/hook/')) return next();
  res.status(401).json({ error: '未登录' });
}

// ===== 鉴权 =====
router.post('/login', (req, res) => {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  // 1. 限流检查
  const lock = checkLoginLock(ip);
  if (lock.locked) {
    return res.status(429).json({ error: '登录尝试过多，请 15 分钟后再试', retryAfter: lock.retryAfter });
  }
  // 2. 校验密码
  const result = checkPassword((req.body || {}).password);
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
router.post('/change-password', auth, (req, res) => {
  try {
    setPassword((req.body || {}).newPassword);
    res.json({ ok: true, msg: '密码已更新，下次登录生效' });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ===== Hook =====
router.post('/hook/on_publish', hook.handleOnPublish);
router.post('/hook/on_play', hook.handleOnPlay);
router.post('/hook/on_stream_changed', hook.handleOnStreamChanged);
router.post('/hook/on_stream_not_found', hook.handleOnStreamNotFound);
router.post('/hook/on_stream_none_reader', hook.handleOnStreamNoneReader);
router.post('/hook/on_record_mp4', hook.handleOnRecordMp4);
router.post('/hook/on_server_started', hook.handleOnServerStarted);
router.post('/hook/on_server_keepalive', hook.handleOnServerKeepalive);
router.post('/hook/on_flow_report', hook.handleOnFlowReport);

// ===== 全局 =====
router.get('/health', auth, async (req, res) => res.json(await zlm.healthCheck()));
router.get('/dashboard', auth, async (req, res) => { try { res.json(await monitor.getDashboard()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/streams', auth, async (req, res) => { try { res.json(await zlm.getMediaList()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/ffmpeg-containers', auth, async (req, res) => res.json(await listManagedContainers()));
router.get('/auth', auth, (req, res) => res.json(authMgr.getConfig()));
router.put('/auth', auth, (req, res) => res.json(authMgr.update(req.body)));
router.get('/urls', auth, (req, res) => res.json(generateUrls(req.query.app || 'live', req.query.stream || 'live', { token: req.query.token })));

// ===== 素材库（含角标图片）=====
const MEDIA_DIR = process.env.MEDIA_PATH || '/app/media';
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const sub = req.body.type === 'overlay' ? 'overlays' : (file.mimetype.startsWith('image') ? 'images' : 'videos');
      const dir = path.join(MEDIA_DIR, sub);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => cb(null, `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 2 * 1024 * 1024 * 1024 },
});
router.post('/media/upload', auth, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '未上传文件' });
  const sub = req.body.type === 'overlay' ? 'overlays' : (req.file.mimetype?.startsWith('image') ? 'images' : 'videos');
  res.json({ ok: true, file: req.file.filename, path: `/media/${sub}/${req.file.filename}`, size: req.file.size });
});
router.get('/media', auth, (req, res) => {
  const { type } = req.query;
  const result = {};
  for (const t of ['videos', 'images', 'overlays']) {
    if (type && type !== 'all' && type !== t) continue;
    const dir = path.join(MEDIA_DIR, t);
    if (fs.existsSync(dir)) result[t] = fs.readdirSync(dir).filter((f) => !f.startsWith('.')).map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { name: f, path: `/media/${t}/${f}`, size: st.size, mtime: st.mtimeMs };
    });
  }
  res.json(result);
});

// ===== 房间（四状态机）=====
router.get('/rooms', auth, (req, res) => res.json(rooms.list()));
router.post('/rooms', auth, (req, res) => { try { res.json(rooms.add(req.body)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.get('/rooms/:id', auth, (req, res) => { const r = rooms.get(req.params.id); if (!r) return res.status(404).json({ error: '房间不存在' }); res.json(r); });
router.put('/rooms/:id', auth, (req, res) => { const r = rooms.update(req.params.id, req.body); if (!r) return res.status(404).json({ error: '房间不存在' }); if (req.body.schedule) scheduleRoom(r); res.json(r); });
router.delete('/rooms/:id', auth, async (req, res) => { try { unscheduleAll(req.params.id); res.json({ ok: await rooms.remove(req.params.id) }); } catch (e) { res.status(400).json({ error: e.message }); } });

// 状态转换（必须在 :feature 通配路由之前定义）
router.post('/rooms/:id/ready', auth, async (req, res) => { try { res.json(await rooms.ready(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/rooms/:id/start', auth, async (req, res) => { try { res.json(await rooms.start(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/rooms/:id/stop', auth, async (req, res) => { try { res.json(await rooms.stop(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/rooms/:id/reset', auth, async (req, res) => { try { res.json(await rooms.reset(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });

// 房间功能配置（通配，放最后）
router.post('/rooms/:id/:feature', auth, (req, res) => {
  const valid = ['source', 'filler', 'epg', 'forwards', 'record', 'insert', 'transcode', 'overlays', 'schedule'];
  if (!valid.includes(req.params.feature)) return res.status(400).json({ error: '无效功能' });
  try { res.json(rooms.setFeature(req.params.id, req.params.feature, req.body)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// 拉流检测
router.post('/source/check', auth, async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: '请输入地址' });
  res.json(await checkStream(url));
});

// ===== 角标库 =====
router.get('/overlays', auth, (req, res) => res.json(overlays.list()));
router.post('/overlays', auth, (req, res) => { try { res.json(overlays.add(req.body)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.put('/overlays/:id', auth, (req, res) => { const r = overlays.update(req.params.id, req.body); if (!r) return res.status(404).json({ error: '角标不存在' }); res.json(r); });
router.delete('/overlays/:id', auth, (req, res) => res.json({ ok: overlays.remove(req.params.id) }));

// ===== EPG =====
router.get('/epg/:roomId', auth, (req, res) => res.json(epg.get(req.params.roomId) || { programs: [], loop: 'daily' }));
router.post('/epg/:roomId', auth, (req, res) => { try { res.json(epg.set(req.params.roomId, req.body)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.get('/epg/:roomId/current', auth, (req, res) => res.json({ program: epg.getCurrentProgram(req.params.roomId) }));

// ===== 直播延时播出 =====
router.post('/rooms/:id/delay/start', auth, async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    if (!room) throw new Error('房间不存在');
    const { delaySec = 30 } = req.body || {};
    const result = await startDelay(room.stream, delaySec);
    rooms.update(req.params.id, { delay: { active: true, ...result } });
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/rooms/:id/delay/stop', auth, async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    await stopDelay(room.stream);
    rooms.update(req.params.id, { delay: null });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.put('/rooms/:id/delay/adjust', auth, async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    const { delaySec } = req.body || {};
    const result = await adjustDelay(room.stream, delaySec);
    rooms.update(req.params.id, { delay: { active: true, ...result } });
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ===== 音频归一化 =====
router.post('/rooms/:id/audio/start', auth, async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    const result = await startAudioNormalize(room.stream, req.body || { mode: 'loudnorm' });
    rooms.update(req.params.id, { audio: { active: true, ...result, config: req.body } });
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/rooms/:id/audio/stop', auth, async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    await stopAudioNormalize(room.stream);
    rooms.update(req.params.id, { audio: null });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 音量监控（启动 + 通过 SSE 推送响度数据）
// P2: 加重试 / 超时 / 状态通知 / keepalive（lib/audio-manager.js）
router.get('/rooms/:id/audio/monitor', auth, (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return res.status(404).json({ error: '房间不存在' });
  // SSE 头（必须先于 writeHead/flush）
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',  // 禁用 nginx 缓冲
  });
  // 立即 flush 头部 + 第一条消息（让前端 EventSource 立即进入 onopen）
  res.write(':ok\n\n');
  res.write('event: connected\ndata: {"type":"connected","stream":"' + room.stream + '"}\n\n');
  // 启动监控：onLevel 推响度、onStatus 推状态
  startAudioMonitor(
    room.stream,
    (level) => {
      try { res.write(`event: level\ndata: ${JSON.stringify({ type: 'level', ...level })}\n\n`); }
      catch (e) { /* 连接已关闭 */ }
    },
    (status) => {
      try { res.write(`event: status\ndata: ${JSON.stringify({ type: 'status', ...status })}\n\n`); }
      catch (e) { /* 连接已关闭 */ }
    },
  );
  // 客户端断开：停止监控（避免资源泄漏）
  req.on('close', () => {
    stopAudioMonitor(room.stream);
  });
});
// 主动查询监控状态
router.get('/rooms/:id/audio/monitor/status', auth, (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return res.status(404).json({ error: '房间不存在' });
  res.json(getAudioMonitorStatus(room.stream));
});

// ===== 紧急切播 =====
router.post('/rooms/:id/switcher/start', auth, async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    const { mainUrl, backupUrl, slateText, autoFailover } = req.body || {};
    const result = await startSwitcher(room.stream, {
      mainUrl: mainUrl || `rtmp://zlm:1935/live/${room.stream}`,
      backupUrl, slateText, autoFailover: autoFailover !== false,
    });
    rooms.update(req.params.id, { switcher: result });
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/rooms/:id/switcher/stop', auth, async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    await stopSwitcher(room.stream);
    rooms.update(req.params.id, { switcher: null });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/rooms/:id/switcher/cut', auth, async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    const { target } = req.body || {}; // 0=主 1=备 2=垫片
    await switchTo(room.stream, target);
    res.json(getSwitcherState(room.stream));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.get('/rooms/:id/switcher/state', auth, (req, res) => {
  const room = rooms.get(req.params.id);
  res.json(getSwitcherState(room.stream) || { current: null });
});

// ===== 备份（P3：导出/导入）=====
router.get('/backup/list', auth, (req, res) => res.json({ backups: listBackups() }));
router.post('/backup/run', auth, async (req, res) => {
  try {
    const r = await runBackup();
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// 下载最新备份（或指定文件名）
router.get('/backup/export', auth, async (req, res) => {
  const list = listBackups();
  const name = req.query.name || (list[0] && list[0].name);
  if (!name) return res.status(404).json({ error: '没有可用的备份' });
  const fp = path.join(process.env.BACKUP_DIR || '/app/backups', name);
  if (!fs.existsSync(fp)) return res.status(404).json({ error: '备份文件不存在' });
  res.download(fp, name);
});
// 上传恢复（multipart，字段名 file）
const backupUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 * 1024 } });
router.post('/backup/import', auth, backupUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '未上传备份文件' });
  const tmp = path.join(process.env.BACKUP_DIR || '/app/backups', `restore-${Date.now()}.tar.gz`);
  fs.writeFileSync(tmp, req.file.buffer);
  try {
    // 解压到 /，覆盖 config/ media/ record/ zlm-config.ini
    const { exec } = await import('child_process');
    const { promisify } = await import('util');
    const execAsync = promisify(exec);
    await execAsync(`tar -xzf ${tmp} -C /`, { timeout: 120000 });
    fs.unlinkSync(tmp);
    res.json({ ok: true, msg: '恢复完成，建议重启 web 服务使配置生效' });
  } catch (e) {
    fs.existsSync(tmp) && fs.unlinkSync(tmp);
    res.status(500).json({ error: '恢复失败: ' + e.message });
  }
});

// 审计日志查看
router.get('/audit', auth, (req, res) => {
  const { limit, offset, user, method, path, ip, from, to } = req.query;
  res.json(listAudit({
    limit: Math.min(parseInt(limit) || 100, 1000),
    offset: parseInt(offset) || 0,
    user, method, path, ip,
    from: from ? Date.parse(from) : undefined,
    to: to ? Date.parse(to) : undefined,
  }));
});
router.post('/audit/clear', auth, (req, res) => {
  const n = clearAudit({ before: req.body?.before ? Date.parse(req.body.before) : undefined });
  res.json({ ok: true, deleted: n });
});

export default router;
export { auth };
