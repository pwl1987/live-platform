// 房间路由（四状态机 + 角标库 + EPG + 延时 + 音频 + 紧急切播）
import { Router } from 'express';
import { rooms } from '../lib/room-manager.js';
import { overlays } from '../lib/overlay-manager.js';
import { startDelay, stopDelay, adjustDelay } from '../lib/delay-manager.js';
import { startAudioNormalize, stopAudioNormalize, startAudioMonitor, stopAudioMonitor, getAudioMonitorStatus } from '../lib/audio-manager.js';
import { startSwitcher, stopSwitcher, switchTo, getSwitcherState } from '../lib/switcher-manager.js';
import { epg } from '../lib/epg-manager.js';
import { scheduleRoom, unscheduleAll } from '../lib/scheduler.js';
import { runQualityCheck, getReport } from '../lib/quality-checker.js';
import { auth } from './_shared.js';

const router = Router();
router.use(auth);

// ===== 房间（四状态机）=====
router.get('/rooms', (req, res) => res.json(rooms.list()));
router.post('/rooms', (req, res) => { try { res.json(rooms.add(req.body)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.get('/rooms/:id', (req, res) => { const r = rooms.get(req.params.id); if (!r) return res.status(404).json({ error: '房间不存在' }); res.json(r); });
router.put('/rooms/:id', (req, res) => { const r = rooms.update(req.params.id, req.body); if (!r) return res.status(404).json({ error: '房间不存在' }); if (req.body.schedule) scheduleRoom(r); res.json(r); });
router.delete('/rooms/:id', async (req, res) => { try { unscheduleAll(req.params.id); res.json({ ok: await rooms.remove(req.params.id) }); } catch (e) { res.status(400).json({ error: e.message }); } });

// 状态转换（必须在 :feature 通配路由之前定义）
router.post('/rooms/:id/ready', async (req, res) => { try { res.json(await rooms.ready(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/rooms/:id/start', async (req, res) => { try { res.json(await rooms.start(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/rooms/:id/stop', async (req, res) => { try { res.json(await rooms.stop(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/rooms/:id/reset', async (req, res) => { try { res.json(await rooms.reset(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });

// 一键信号质检（Story 5-1 / FR-F-11）：在 ffmpeg 容器内跑 ffprobe 并生成结构化报告
router.get('/rooms/:id/quality', (req, res) => {
  const r = rooms.get(req.params.id);
  if (!r) return res.status(404).json({ error: '房间不存在' });
  const report = getReport(req.params.id);
  res.json(report || { roomId: req.params.id, overall: 'none' });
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
router.post('/rooms/:id/:feature', (req, res) => {
  const valid = ['source', 'filler', 'epg', 'forwards', 'record', 'insert', 'transcode', 'overlays', 'schedule'];
  if (!valid.includes(req.params.feature)) return res.status(400).json({ error: '无效功能' });
  try { res.json(rooms.setFeature(req.params.id, req.params.feature, req.body)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ===== 角标库 =====
router.get('/overlays', (req, res) => res.json(overlays.list()));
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

// ===== 紧急切播 =====
router.post('/rooms/:id/switcher/start', async (req, res) => {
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
router.post('/rooms/:id/switcher/stop', async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    await stopSwitcher(room.stream);
    rooms.update(req.params.id, { switcher: null });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/rooms/:id/switcher/cut', async (req, res) => {
  try {
    const room = rooms.get(req.params.id);
    const { target } = req.body || {};
    await switchTo(room.stream, target);
    res.json(getSwitcherState(room.stream));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.get('/rooms/:id/switcher/state', (req, res) => {
  const room = rooms.get(req.params.id);
  res.json(getSwitcherState(room.stream) || { current: null });
});

export default router;
