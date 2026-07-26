// 素材库路由（含角标图片上传与列表）
import { Router } from 'express';
import path from 'path';
import fs from 'fs';
import { processMediaUpload } from '../lib/media-upload.js';
import { diskUsageRatio } from '../lib/upload-hygiene.js';
import { errorEnvelope } from '../lib/error-envelope.js';
import { scanMediaThreats } from '../lib/media-scan.js';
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

// 落盘素材威胁复核（B4 / deferred 1-6b）：扫描 MEDIA_DIR 存量文件，检测绕过上传卫生的
// 可执行/伪装恶意文件（如经备份恢复落入）。quarantine=1 时自动移入 .quarantine/。
router.get('/media/verify', async (req, res) => {
  const quarantine = req.query.quarantine === '1';
  const result = await scanMediaThreats(MEDIA_DIR, { quarantine });
  res.json({ ok: true, quarantined: quarantine, ...result });
});

export default router;
