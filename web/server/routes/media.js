// 素材库路由（含角标图片上传与列表）
import { Router } from 'express';
import path from 'path';
import fs from 'fs';
import { processMediaUpload } from './media-upload.js';
import { diskUsageRatio } from '../lib/upload-hygiene.js';
import { errorEnvelope } from '../lib/error-envelope.js';
import { auth, upload, MEDIA_DIR, uploadDenyMessage, auditUpload } from './_shared.js';

const router = Router();
router.use(auth);

router.post('/media/upload', upload.single('file'), async (req, res) => {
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

router.get('/media', (req, res) => {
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

export default router;
