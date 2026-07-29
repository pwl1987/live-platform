// 房间路由（四状态机 + 角标库 + EPG + 延时 + 音频 + 紧急切播）
import { Router } from 'express';
import { rooms } from '../lib/room-manager.js';
import { overlays } from '../lib/overlay-manager.js';
import { startDelay, stopDelay, adjustDelay } from '../lib/delay-manager.js';
import { startAudioNormalize, stopAudioNormalize, startAudioMonitor, stopAudioMonitor, getAudioMonitorStatus } from '../lib/audio-manager.js';
import { epg } from '../lib/epg-manager.js';
import { scheduleRoom, unscheduleAll } from '../lib/scheduler.js';
import { runQualityCheck, getQualityBundle, runQualityBatch } from '../lib/quality-checker.js';
import { getStreamDetail } from '../lib/stream-info.js';
import { auth } from './_shared.js';

const router = Router();
router.use(auth);

// ===== 房间（四状态机）=====
router.get('/rooms', (req, res) => {
  const { page, limit } = req.query;
  if (page != null || limit != null) return res.json(rooms.list({ page, limit }));
  res.json(rooms.list());
});
router.post('/rooms', (req, res) => { try { res.json(rooms.add(req.body)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.get('/rooms/:id', (req, res) => { const r = rooms.get(req.params.id); if (!r) return res.status(404).json({ error: '房间不存在' }); res.json(r); });
router.put('/rooms/:id', (req, res) => {
  try {
    const r = rooms.update(req.params.id, req.body);
    if (!r) return res.status(404).json({ error: '房间不存在' });
    if (req.body.schedule) scheduleRoom(r);
    res.json(r);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.delete('/rooms/:id', async (req, res) => { try { unscheduleAll(req.params.id); res.json({ ok: await rooms.remove(req.params.id) }); } catch (e) { res.status(400).json({ error: e.message }); } });

// 状态转换（必须在 :feature 通配路由之前定义）
router.post('/rooms/:id/ready', async (req, res) => { try { res.json(await rooms.ready(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/rooms/:id/start', async (req, res) => { try { res.json(await rooms.start(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/rooms/:id/stop', async (req, res) => { try { res.json(await rooms.stop(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/rooms/:id/reset', async (req, res) => { try { res.json(await rooms.reset(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
// 状态回退（逐步）：live→ready（停播保留配置与垫片）/ ready→pending（清垫片回到未开始）
router.post('/rooms/:id/rollback-ready', async (req, res) => { try { res.json(await rooms.rollbackToReady(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/rooms/:id/rollback-pending', async (req, res) => { try { res.json(await rooms.rollbackToPending(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });

// 预直播/直播信号锁定（auto/filler/src）：手动覆盖 PGM 自动切源（选主源仍属 ready 预直播）
router.post('/rooms/:id/pgm-lock', async (req, res) => {
  try {
    const lock = req.body && req.body.lock;
    res.json(await rooms.setPgmLock(req.params.id, lock));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 内容源推流检测（FR：推流模式一键检测）：检查 ZLM 是否正在接收本房间流名的推流
// 返回 online + 逐轨编码/帧率/码率；未在线给出排查提示（不抛错，前端自行展示状态）。
router.post('/rooms/:id/source/check', async (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return res.status(404).json({ error: '房间不存在' });
  try {
    // PGM 模式下内容源推流到 live/<stream>_src，需检测该流名而非对外 PGM 输出 live/<stream>
    const stream = room.filler ? `${room.stream}_src` : room.stream;
    const d = await getStreamDetail(room.app || 'live', stream);
    if (d.online) {
      return res.json({ online: true, ...d });
    }
    return res.json({ online: false, message: '未检测到推流，请确认推流地址、流名与网络连通', ...d });
  } catch (e) {
    return res.status(500).json({ online: false, error: e.message });
  }
});

// 统一开关：房间首页一键开启/关闭某功能（runtime 型做真实 start/stop，配置型置 enabled 标记）
router.post('/rooms/:id/features/:feature', async (req, res) => {
  const valid = ['filler', 'source', 'forwards', 'transcode', 'record', 'delay', 'audio', 'switcher', 'insert', 'epg', 'overlays'];
  if (!valid.includes(req.params.feature)) return res.status(400).json({ error: '无效功能' });
  const enabled = req.body && req.body.enabled !== false;
  try {
    const updated = await rooms.toggleFeature(req.params.id, req.params.feature, enabled);
    res.json(updated);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// 一键信号质检（Story 5-1 / FR-F-11）：在 ffmpeg 容器内跑 ffprobe 并生成结构化报告
router.get('/rooms/:id/quality', (req, res) => {
  const r = rooms.get(req.params.id);
  if (!r) return res.status(404).json({ error: '房间不存在' });
  const bundle = getQualityBundle(req.params.id);
  if (!bundle.report) return res.json({ roomId: req.params.id, overall: 'none', history: bundle.history });
  res.json(bundle);
});
router.get('/rooms/:id/quality/history', (req, res) => {
  const r = rooms.get(req.params.id);
  if (!r) return res.status(404).json({ error: '房间不存在' });
  res.json(getQualityBundle(req.params.id).history);
});
// SSE 实时进度：打开连接即触发质检，逐步推送 stage/done
router.get('/rooms/:id/quality/stream', async (req, res) => {
  const r = rooms.get(req.params.id);
  if (!r) return res.status(404).json({ error: '房间不存在' });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  const send = (event, data) => {
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* 连接已断 */ }
  };
  let closed = false;
  req.on('close', () => { closed = true; });
  try {
    const report = await runQualityCheck(r, (ev) => {
      if (!closed) send('progress', ev);
    });
    if (!closed) send('done', { type: 'done', report, history: getQualityBundle(r.id).history });
  } catch (e) {
    if (!closed) send('error', { type: 'error', message: e.message });
  } finally {
    if (!closed) { try { res.end(); } catch { /* noop */ } }
  }
});
// 批量巡检：body { ids?: string[] }；缺省对全部 live 房间巡检
router.post('/rooms/quality/batch', async (req, res) => {
  try {
    const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
    let list;
    if (ids) {
      list = ids.map((id) => rooms.get(id)).filter(Boolean);
      const missing = ids.filter((id) => !rooms.get(id));
      if (missing.length) return res.status(404).json({ error: `房间不存在：${missing.join(', ')}` });
    } else {
      list = rooms.list().filter((r) => r.status === 'live');
    }
    if (!list.length) return res.status(400).json({ error: '没有可巡检的房间（需指定 ids 或存在 live 房间）' });
    const result = await runQualityBatch(list, { concurrency: 4 });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
router.post('/rooms/:id/quality/run', async (req, res) => {
  try {
    const r = rooms.get(req.params.id);
    if (!r) return res.status(404).json({ error: '房间不存在' });
    const report = await runQualityCheck(r);
    res.json(report);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 房间功能配置（通配，放最后）
router.post('/rooms/:id/:feature', async (req, res) => {
  const valid = ['source', 'filler', 'epg', 'forwards', 'record', 'insert', 'transcode', 'overlays', 'schedule'];
  if (!valid.includes(req.params.feature)) return res.status(400).json({ error: '无效功能' });
  try {
    const updated = rooms.setFeature(req.params.id, req.params.feature, req.body);
    // 设置 filler 后按房间状态维护 filler job 生命周期：
    // ready 房间立即派发垫片，确保预览即有流（fix: 事后设 filler 不推流 / 清除 filler 停 job）
    if (req.params.feature === 'filler') {
      return res.json(await rooms.refreshFiller(req.params.id));
    }
    res.json(updated);
  }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ===== 角标库 =====
router.get('/overlays', (req, res) => {
  const { page, limit } = req.query;
  if (page != null || limit != null) return res.json(overlays.list({ page, limit }));
  res.json(overlays.list());
});
router.post('/overlays', (req, res) => { try { res.json(overlays.add(req.body)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.put('/overlays/:id', (req, res) => { const r = overlays.update(req.params.id, req.body); if (!r) return res.status(404).json({ error: '角标不存在' }); res.json(r); });
router.delete('/overlays/:id', (req, res) => res.json({ ok: overlays.remove(req.params.id) }));

// ===== EPG =====
router.get('/epg/:roomId', (req, res) => res.json(epg.get(req.params.roomId) || { programs: [], loop: 'daily' }));
router.post('/epg/:roomId', (req, res) => { try { res.json(epg.set(req.params.roomId, req.body)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.get('/epg/:roomId/current', (req, res) => res.json({ program: epg.getCurrentProgram(req.params.roomId) }));

// ===== 直播延时播出 =====
router.post('/rooms/:id/delay/start', async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    if (!room) throw new Error('房间不存在');
    const { delaySec = 30 } = req.body || {};
    const result = await startDelay(room.stream, delaySec);
    rooms.update(req.params.id, { delay: { active: true, ...result } });
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/rooms/:id/delay/stop', async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    await stopDelay(room.stream);
    rooms.update(req.params.id, { delay: null });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.put('/rooms/:id/delay/adjust', async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    const { delaySec } = req.body || {};
    const result = await adjustDelay(room.stream, delaySec);
    rooms.update(req.params.id, { delay: { active: true, ...result } });
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ===== 音频归一化 =====
router.post('/rooms/:id/audio/start', async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    const result = await startAudioNormalize(room.stream, req.body || { mode: 'loudnorm' });
    rooms.update(req.params.id, { audio: { active: true, ...result, config: req.body } });
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/rooms/:id/audio/stop', async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    await stopAudioNormalize(room.stream);
    rooms.update(req.params.id, { audio: null });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 音量监控（SSE 推送响度数据）
router.get('/rooms/:id/audio/monitor', (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return res.status(404).json({ error: '房间不存在' });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(':ok\n\n');
  res.write('event: connected\ndata: {"type":"connected","stream":"' + room.stream + '"}\n\n');
  startAudioMonitor(
    room.stream,
    (level) => {
      try { res.write(`event: level\ndata: ${JSON.stringify({ type: 'level', ...level })}\n\n`); }
      catch { /* 连接已关闭 */ }
    },
    (status) => {
      try { res.write(`event: status\ndata: ${JSON.stringify({ type: 'status', ...status })}\n\n`); }
      catch { /* 连接已关闭 */ }
    },
  );
  req.on('close', () => { stopAudioMonitor(room.stream); });
});
router.get('/rooms/:id/audio/monitor/status', (req, res) => {
  const room = rooms.get(req.params.id);
  if (!room) return res.status(404).json({ error: '房间不存在' });
  res.json(getAudioMonitorStatus(room.stream));
});

// ===== 紧急切播（内建进房间状态机，FR-10 / AD-13）=====
router.post('/rooms/:id/switcher/start', async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    if (!room) return res.status(404).json({ error: '房间不存在' });
    const { mainUrl, backupUrl, slateText, autoFailover } = req.body || {};
    const result = await rooms.startSwitcher(req.params.id, {
      mainUrl: mainUrl || `rtmp://zlm:1935/live/${room.filler ? `${room.stream}_src` : room.stream}`,
      backupUrl, slateText, autoFailover: autoFailover !== false,
    });
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/rooms/:id/switcher/stop', async (req, res) => {
  try {
    await rooms.stopSwitcher(req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/rooms/:id/switcher/cut', async (req, res) => {
  try {
    const { target } = req.body || {};
    const state = await rooms.switchTo(req.params.id, target);
    res.json(state);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.get('/rooms/:id/switcher/state', (req, res) => {
  res.json(rooms.getSwitcherState(req.params.id) || { current: null });
});

export default router;
