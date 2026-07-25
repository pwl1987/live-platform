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
import { checkLoginLock, recordLoginFail, clearLoginFail, rateLimit } from '../lib/rate-limit.js';
import { listAudit, clearAudit, logAudit } from '../lib/audit.js';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { makeFileFilter, isGzip, getUploadConfig, BACKUP_ALLOWED_EXT } from '../lib/upload-validation.js';
import { restoreBackupFromFile, backupSignatureRequired, hasBackupPublicKey, verifyBackupSignature } from '../lib/backup-restore.js';
import { processMediaUpload } from './media-upload.js';
import { diskUsageRatio } from '../lib/upload-hygiene.js';
import { errorEnvelope } from '../lib/error-envelope.js';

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
router.put('/auth', auth, (req, res) => {
  try {
    const cfg = authMgr.update(req.body);
    logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'token-config' }, status: 200, duration: 0, ua: req.headers['user-agent'] });
    res.json(cfg);
  } catch (e) {
    if (e && e.code === 'WEAK_TOKEN') {
      logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'token-config', result: 'deny', reason: 'WEAK_TOKEN', bad: e.bad }, status: 400, duration: 0, ua: req.headers['user-agent'] });
      return res.status(400).json({ error: e.message, bad: e.bad });
    }
    res.status(400).json({ error: e.message });
  }
});
router.get('/urls', auth, (req, res) => res.json(generateUrls(req.query.app || 'live', req.query.stream || 'live', { token: req.query.token })));

// ===== 素材库（含角标图片）=====
const MEDIA_DIR = process.env.MEDIA_PATH || '/app/media';
const uploadCfg = getUploadConfig();

// 安全删除临时文件（多次重试兜底，防进程崩溃残留垃圾文件）
// 直接 unlink 并吞掉 ENOENT，避免 existsSync 先查后删的 TOCTOU 竞态
function safeUnlink(p) {
  if (!p) return;
  for (let i = 0; i < 3; i++) {
    try { fs.unlinkSync(p); return; } catch (e) { if (e.code === 'ENOENT') return; }
  }
}

// 上传审计（结构化，便于溯源攻击；不打印二进制内容）
function auditUpload(req, info) {
  logAudit({
    user: req.session?.user?.username || req.session?.user?.role,
    role: req.session?.user?.role,
    ip: req.ip,
    method: req.method,
    path: (req.baseUrl || '') + (req.path || ''),
    body: { sec: 'upload', result: info.result, originalname: info.originalname, size: info.size, reason: info.reason || null, sub: info.sub || null, stored: info.stored || null },
    status: info.result === 'accept' ? 200 : (info.status || 400),
    duration: 0,
    ua: req.headers['user-agent'],
  });
}

// 上传拒绝文案（脱敏，不返回服务器本地路径/磁盘路径）
function uploadDenyMessage(result) {
  switch (result.reason) {
    case 'TOO_LARGE': return '文件超过大小上限';
    case 'TOTAL_TOO_LARGE': return '超过单请求总容量上限';
    case 'DISK_FULL': return '存储水位过高，暂时拒绝上传';
    case 'EMPTY_FILE': return '文件内容为空';
    case 'EXECUTABLE': return '文件被拒绝：检测到可执行签名';
    case 'TYPE_MISMATCH': return '文件被拒绝：内容类型与后缀不符';
    default: return '文件校验失败';
  }
}

// 内存存储：先校验再落盘，恶意文件永不写入磁盘（消除磁盘投毒时间窗）
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: uploadCfg.videoMax }, // 单文件上限取视频上限；图片超限在处理器内细分 413
  fileFilter: makeFileFilter(uploadCfg.mediaExt, { allowCompoundExt: false }),
});
router.post('/media/upload', auth, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '未上传文件' });
  const result = await processMediaUpload({
    buffer: req.file.buffer,
    originalname: req.file.originalname,
    mimetype: req.file.mimetype,
    type: req.body.type,
    mediaDir: MEDIA_DIR,
    diskUsageFn: (dir) => diskUsageRatio(fs.statfsSync(dir)),
  });
  if (!result.ok) {
    auditUpload(req, { originalname: req.file.originalname, size: req.file.size, result: 'deny', reason: result.reason, status: result.status });
    return res.status(result.status).json(errorEnvelope(result.status, uploadDenyMessage(result), req));
  }
  auditUpload(req, { originalname: req.file.originalname, size: req.file.size, result: 'accept', sub: result.sub, stored: result.stored });
  res.json({ ok: true, file: result.stored, path: result.path, size: result.size });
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
// 上传恢复（multipart，字段 file=备份包，可选 signature=RSA 分离签名）：磁盘存储（避免 5GB 备份占满内存导致 OOM）
const backupUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = process.env.BACKUP_DIR || '/app/backups';
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      const isSig = file.fieldname === 'signature';
      cb(null, `.restore-${isSig ? 'sig-' : ''}${Date.now()}-${randomUUID()}.${isSig ? 'sig' : 'tar.gz'}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'signature') return cb(null, true); // 签名文件单独放行
    makeFileFilter(BACKUP_ALLOWED_EXT, { allowCompoundExt: true })(req, file, cb); // 仅允许 .tar.gz/.tgz/.gz
  },
});
router.post('/backup/import', auth, backupUpload.fields([{ name: 'file', maxCount: 1 }, { name: 'signature', maxCount: 1 }]), async (req, res) => {
  const f = req.files?.file?.[0];
  if (!f) return res.status(400).json({ error: '未上传备份文件' });

  // 1) 限流：防止高频上传超大 tar 打满 CPU/磁盘 IO（DoS）
  const rl = rateLimit('backup-import', parseInt(process.env.BACKUP_IMPORT_MAX || '5', 10), 60 * 60 * 1000);
  if (!rl.allowed) {
    safeUnlink(f.path);
    return res.status(429).json(errorEnvelope(429, `备份导入过于频繁，请 ${rl.retryAfter}s 后再试`, req));
  }

  // 2) 磁盘水位守卫：水位过高直接关闭导入，防止磁盘占满拖垮全服务（故障隔离）
  const watermark = parseFloat(process.env.BACKUP_IMPORT_WATERMARK || '0.85');
  try {
    const ratio = diskUsageRatio(fs.statfsSync(process.env.BACKUP_DIR || '/app/backups'));
    if (ratio >= watermark) {
      safeUnlink(f.path);
      logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'deny', reason: 'DISK_FULL' }, status: 507, duration: 0, ua: req.headers['user-agent'] });
      return res.status(507).json(errorEnvelope(507, '存储水位过高，暂时拒绝备份导入', req));
    }
  } catch {
    // 故障隔离（最大安全 posture）：水位统计失败按 fail-closed 处理，拒绝导入而非放行
    safeUnlink(f.path);
    logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'deny', reason: 'DISK_STAT_FAIL' }, status: 507, duration: 0, ua: req.headers['user-agent'] });
    return res.status(507).json(errorEnvelope(507, '存储水位检测失败，暂时拒绝备份导入', req));
  }

  // 3) gzip 魔术字节校验（tar 解压前置条件，防伪装落地恶意压缩包）；只读前 512 字节，避免大备份占内存
  let head;
  try {
    const fd = fs.openSync(f.path, 'r');
    head = Buffer.alloc(512);
    fs.readSync(fd, head, 0, 512, 0);
    fs.closeSync(fd);
  } catch (e) {
    safeUnlink(f.path);
    return res.status(400).json(errorEnvelope(400, '无法读取上传文件', req));
  }
  if (!isGzip(head)) {
    safeUnlink(f.path);
    return res.status(400).json(errorEnvelope(400, '备份文件校验失败: 非 gzip 压缩包', req));
  }

  // 4) RSA 分离签名校验（1-7 方案1：生产默认强制，显式 dev 才退出）
  const sigFile = req.files?.signature?.[0];
  if (backupSignatureRequired()) {
    if (!hasBackupPublicKey()) {
      // 生产强制但服务端未配置公钥：无法校验即拒绝，杜绝无签名备份落地
      safeUnlink(f.path);
      safeUnlink(sigFile?.path);
      logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'deny', reason: 'SIGNATURE_NO_KEY' }, status: 400, duration: 0, ua: req.headers['user-agent'] });
      return res.status(400).json(errorEnvelope(400, '备份包校验失败: 生产环境强制签名校验，但未配置 BACKUP_PUBLIC_KEY（请先用 bin/backup-sign.js --gen-keys 生成密钥对并挂载公钥）', req));
    }
    if (!sigFile) {
      safeUnlink(f.path);
      return res.status(400).json(errorEnvelope(400, '备份包校验失败: 缺少签名（生产环境禁止无签名导入）', req));
    }
    let sigOk = false;
    try {
      sigOk = verifyBackupSignature(f.path, sigFile.path);
    } catch {
      sigOk = false;
    }
    safeUnlink(sigFile?.path);
    if (!sigOk) {
      safeUnlink(f.path);
      logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'deny', reason: 'SIGNATURE_INVALID' }, status: 400, duration: 0, ua: req.headers['user-agent'] });
      return res.status(400).json(errorEnvelope(400, '备份包校验失败: 签名无效或被篡改', req));
    }
  } else if (sigFile) {
    safeUnlink(sigFile.path); // 未启用强制校验时忽略附带签名
  }

  // 5) 安全解压：先 inspect 条目做路径穿越/符号链接/越权校验，通过才解压（修复 R-20）
  const result = await restoreBackupFromFile(f.path, { unsafe: uploadCfg.unsafeTar });
  safeUnlink(f.path);
  if (!result.ok) {
    logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'deny', reason: result.reason, entry: result.entry || null }, status: 400, duration: 0, ua: req.headers['user-agent'] });
    const msg =
      result.reason === 'OUT_OF_SCOPE' || result.reason === 'PATH_TRAVERSAL' || result.reason === 'ABSOLUTE_PATH'
        ? '备份包校验失败: 含越权或路径穿越条目'
        : result.reason === 'SPECIAL_FILE'
          ? '备份包校验失败: 含符号链接/设备文件等特殊条目'
          : result.reason === 'SIZE_LIMIT' || result.reason === 'ENTRY_LIMIT'
            ? '备份包校验失败: 超出解压容量/文件数上限（疑似 tar 炸弹）'
            : result.reason === 'EXTRACT_TIMEOUT'
              ? '备份包解压超时（疑似畸形 tar）'
              : result.reason === 'DANGEROUS_CONTENT'
                ? `备份包校验失败: 含可疑可执行文件(${result.ext || ''})`
                : result.reason === 'KEYFILE_PROTECTED'
                  ? `备份包校验失败: 试图覆盖密钥文件(${result.entry || ''})`
                  : '备份恢复失败';
    return res.status(400).json(errorEnvelope(400, msg, req));
  }
  logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'accept', entries: result.entries?.length || 0 }, status: 200, duration: 0, ua: req.headers['user-agent'] });
  res.json({ ok: true, msg: '恢复完成，建议重启 web 服务使配置生效' });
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
