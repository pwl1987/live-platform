// 全局设置路由（健康检查/仪表盘/容器/ token 配置/审计日志）
import { Router } from 'express';
import * as zlm from '../lib/zlm-client.js';
import * as monitor from '../lib/monitor.js';
import { listManagedContainers } from '../lib/docker-orchestrator.js';
import { auth as authMgr } from '../lib/auth-manager.js';
import { listAudit, clearAudit, logAudit } from '../lib/audit.js';
import { getTuning, getTuningDetail } from '../lib/tuning.js';
import { auth } from './_shared.js';

const router = Router();
router.use(auth);

router.get('/health', async (req, res) => res.json(await zlm.healthCheck()));
router.get('/dashboard', async (req, res) => { try { res.json(await monitor.getDashboard()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/ffmpeg-containers', async (req, res) => res.json(await listManagedContainers()));

// token 白名单配置
router.get('/auth', (req, res) => res.json(authMgr.getConfig()));
router.put('/auth', (req, res) => {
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

// 性能调优旋钮（Story 3-5，只读；写回留待 Epic 4 工程化）
router.get('/settings/tuning', (req, res) => {
  res.json({
    groups: getTuning(),
    schema: getTuningDetail().map(({ env, group, type, default: def, recommended, desc, min, max }) => ({
      env, group, type, default: def, recommended, desc, min, max,
    })),
  });
});

// 审计日志查看
router.get('/audit', (req, res) => {
  const { limit, offset, user, method, path, ip, from, to } = req.query;
  res.json(listAudit({
    limit: Math.min(parseInt(limit) || 100, 1000),
    offset: parseInt(offset) || 0,
    user, method, path, ip,
    from: from ? Date.parse(from) : undefined,
    to: to ? Date.parse(to) : undefined,
  }));
});
router.post('/audit/clear', (req, res) => {
  const n = clearAudit({ before: req.body?.before ? Date.parse(req.body.before) : undefined });
  res.json({ ok: true, deleted: n });
});

export default router;
