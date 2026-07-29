// 拉流/流列表/URL 生成路由
import { Router } from 'express';
import * as zlm from '../lib/zlm-client.js';
import { generateUrls } from '../lib/url-generator.js';
import { checkStream } from '../lib/stream-checker.js';
import { getStreamDetail } from '../lib/stream-info.js';
import { auth } from './_shared.js';

const router = Router();
router.use(auth);

router.get('/streams', async (req, res) => { try { res.json(await zlm.getMediaList()); } catch (e) { res.status(500).json({ error: e.message }); } });

// 单流详情 + 拉流协议连通性检测：返回 online / 可用拉流协议(schemas) / 逐轨编码帧率。
// 预览里 RTMP/RTSP/SRT 无法在浏览器渲染，用本接口确认 ZLM 是否真的在提供该协议。
router.get('/streams/:app/:stream', async (req, res) => {
  try {
    const d = await getStreamDetail(req.params.app || 'live', req.params.stream);
    res.json(d);
  } catch (e) {
    res.status(500).json({ online: false, error: e.message });
  }
});

// 拉流检测
router.post('/source/check', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: '请输入地址' });
  res.json(await checkStream(url));
});

router.get('/urls', (req, res) => res.json(generateUrls(req.query.app || 'live', req.query.stream || 'live', { token: req.query.token, pgm: req.query.pgm === 'true' || req.query.pgm === '1' })));

export default router;
