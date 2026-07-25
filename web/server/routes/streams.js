// 拉流/流列表/URL 生成路由
import { Router } from 'express';
import * as zlm from '../lib/zlm-client.js';
import { generateUrls } from '../lib/url-generator.js';
import { checkStream } from '../lib/stream-checker.js';
import { auth } from './_shared.js';

const router = Router();
router.use(auth);

router.get('/streams', async (req, res) => { try { res.json(await zlm.getMediaList()); } catch (e) { res.status(500).json({ error: e.message }); } });

// 拉流检测
router.post('/source/check', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: '请输入地址' });
  res.json(await checkStream(url));
});

router.get('/urls', (req, res) => res.json(generateUrls(req.query.app || 'live', req.query.stream || 'live', { token: req.query.token })));

export default router;
