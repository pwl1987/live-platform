// 对账接口（Story 4.2 / FR-13 / AD-13）：触发实际态↔声明态对账 + 读取上一份 drift 报告。
// 经 AD-4 鉴权（auth 中间件），免登录不可调用。
import { Router } from 'express';
import { auth } from './_shared.js';
import { reconcile, getReconcileReport } from '../lib/room-manager.js';

const router = Router();

// POST /api/reconcile：立即触发一次对账（启动期 / 手动纠偏）
router.post('/', auth, async (_req, res) => {
  try {
    const report = await reconcile();
    res.json({ ok: true, report });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/reconcile：返回最近一次对账报告（UX-S0-02 真实态上屏），无报告则返回 null
router.get('/', auth, (_req, res) => {
  res.json({ ok: true, report: getReconcileReport() || null });
});

export default router;
