// 素材上传处理（可测试 seam）：内存校验 → 安全落盘
// 校验逻辑与 multer/路由解耦，复用至所有上传接口；route 仅做响应映射与审计。
import fs from 'fs';
import path from 'path';
import { getExt, safeStoredName, validateMagic, getUploadConfig } from './upload-validation.js';
import { diskUsageRatio, isOverWatermark } from './upload-hygiene.js';

// 服务端强制枚举落盘子目录，防止客户端 type 落入 overlays 等敏感静态目录
const VALID_SUB = new Set(['image', 'video', 'overlay', 'batch', 'misc']);

// buffer: 文件内容(Buffer)；返回 { ok, status, reason?, detected?, stored?, sub?, path?, size? }
// diskUsageFn 可注入（测试用），默认读取真实磁盘水位
export async function processMediaUpload({ buffer, originalname, mimetype, type, mediaDir, cfg = getUploadConfig(), diskUsageFn }) {
  const ext = getExt(originalname);
  const claimed = (typeof type === 'string' && VALID_SUB.has(type)) ? type : 'misc';
  const sub = claimed === 'overlay' ? 'overlays'
    : claimed === 'image' ? 'images'
    : claimed === 'batch' ? 'batch'
    : (mimetype && mimetype.startsWith('image') ? 'images' : 'videos');
  const isImage = sub === 'images' || sub === 'overlays';
  const sizeLimit = isImage ? cfg.imageMax : cfg.videoMax;

  // 分类型大小上限（图片 10MB / 视频 100MB），超限 413 提前返回（不等待传输）
  if (buffer.length > sizeLimit) return { ok: false, status: 413, reason: 'TOO_LARGE' };
  // totalMax 仅作批量场景软上限（单文件已被 sizeLimit 先拦）；非批量不触发
  if (claimed === 'batch' && buffer.length > cfg.totalMax) return { ok: false, status: 413, reason: 'TOTAL_TOO_LARGE' };

  // 磁盘水位：占用超阈值拒绝新上传，防磁盘打满导致服务不可用（507）
  if (diskUsageFn) {
    const ratio = diskUsageFn(mediaDir);
    if (isOverWatermark(ratio, cfg.diskWatermark)) return { ok: false, status: 507, reason: 'DISK_FULL' };
  }

  // 内存中魔术字节权威校验（防伪装后缀落地恶意内容）；校验失败 buffer 直接丢弃，不落盘
  const magic = await validateMagic(buffer, ext);
  if (!magic.ok) return { ok: false, status: 400, reason: magic.reason, detected: magic.detected };

  // 校验通过 → 落盘：随机 UUID 重命名（杜绝路径遍历/文件名XSS/覆盖）+ 目录 700 + 文件 600
  const dir = path.join(mediaDir, sub);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stored = safeStoredName(originalname);
  const dest = path.join(dir, stored);
  fs.writeFileSync(dest, buffer);
  fs.chmodSync(dest, 0o600);
  return { ok: true, status: 200, stored, sub, path: `/media/${sub}/${stored}`, size: buffer.length };
}
