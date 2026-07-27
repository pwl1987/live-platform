// 健康检查端点（Epic 2 / 2-4）：K8s liveness + readiness
// /healthz：存活探针，不依赖任何外部服务（进程在跑即 200）
// /health ：就绪探针，反映 ZLM 与 docker socket 可达性；任一不可达返回 503
// /zlm/reload-secret：主动热加载 ZLM secret（FR-16 / 5-3），需登录鉴权
import { Router } from 'express';
import { getServerConfig, reloadSecret } from '../lib/zlm-client.js';
import { checkFfmpegService } from '../lib/ffmpeg-client.js';
import { auth } from './_shared.js';

const router = Router();

// ZLM secret 热加载（被动由 401 触发，主动供运维在轮换 secret 后立即生效）
router.post('/zlm/reload-secret', auth, async (_req, res) => {
  const result = await reloadSecret();
  res.json({ ok: true, ...result });
});

// 存活探针：仅表明进程未崩溃
router.get('/healthz', (_req, res) => {
  res.status(200).json({ status: 'ok', ts: Date.now() });
});

// 就绪探针：综合外部依赖可达性
router.get('/health', async (_req, res) => {
  const checks = {};

  // ZLM 可达性（轻量接口）
  try {
    await getServerConfig();
    checks.zlm = { ok: true };
  } catch (e) {
    checks.zlm = { ok: false, error: String(e.message || e) };
  }

  // ffmpeg 服务可达性（替代 docker socket，FR-4.4 / AC-8）
  const ffmpeg = await checkFfmpegService();
  checks.docker = ffmpeg.ok ? { ok: true } : { ok: false, error: ffmpeg.error };

  const allOk = Object.values(checks).every((c) => c.ok);
  res.status(allOk ? 200 : 503).json({
    status: allOk ? 'ok' : 'degraded',
    checks,
    ts: Date.now(),
  });
});

export default router;
