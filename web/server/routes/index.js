// API 路由聚合（AD-6：拆为 7 个按资源的 Router，依赖方向无环 routes → *-manager → lib）
import { Router } from 'express';
import authRouter from './auth.js';
import roomsRouter from './rooms.js';
import mediaRouter from './media.js';
import hookRouter from './hook.js';
import streamsRouter from './streams.js';
import backupRouter from './backup.js';
import settingsRouter from './settings.js';
import healthRouter from './health.js';
import reconcileRouter from './reconcile.js';
import { auth } from './_shared.js';

const router = Router();
router.use(healthRouter);
router.use(authRouter);
router.use(roomsRouter);
router.use(mediaRouter);
router.use(hookRouter);
router.use(streamsRouter);
router.use(backupRouter);
router.use(settingsRouter);
router.use(reconcileRouter);

export default router;
export { auth };
