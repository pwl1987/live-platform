// ZLM 回调路由（免登录，由 hook 内部校验 ZLM secret）
import { Router } from 'express';
import * as hook from '../lib/hook-handler.js';

const router = Router();
// 注意：不使用 auth 中间件——ZLM 回调无会话，依赖 hook 处理器内部校验 ZLM secret
router.post('/hook/on_publish', hook.handleOnPublish);
router.post('/hook/on_play', hook.handleOnPlay);
router.post('/hook/on_stream_changed', hook.handleOnStreamChanged);
router.post('/hook/on_stream_not_found', hook.handleOnStreamNotFound);
router.post('/hook/on_stream_none_reader', hook.handleOnStreamNoneReader);
router.post('/hook/on_record_mp4', hook.handleOnRecordMp4);
router.post('/hook/on_server_started', hook.handleOnServerStarted);
router.post('/hook/on_server_keepalive', hook.handleOnServerKeepalive);
router.post('/hook/on_flow_report', hook.handleOnFlowReport);

export default router;
