// 落盘素材威胁复核（B4 / deferred 1-6b）：对 MEDIA_DIR 存量文件二次校验，
// 检测绕过上传卫生（如备份恢复落入）的可执行/伪装恶意文件。复用 upload-validation 的 validateMagic。
import fs from 'fs';
import path from 'path';
import { validateMagic, getExt, getUploadConfig } from './upload-validation.js';

// 仅扫描已知素材子目录，避免误扫 .quarantine 等运维目录
export const MEDIA_SUBDIRS = ['videos', 'images', 'overlays', 'batch', 'misc'];

// 头部读取长度：可执行签名（MZ/ELF/shebang/Mach-O）均在文件头，512B 足够识别
const MAGIC_READ = 512;

// 扫描 mediaDir 下存量文件，返回 { scanned, threats }
// quarantine=true 时将威胁文件移入 <mediaDir>/.quarantine/（防其被静态路由服务/播放）
export async function scanMediaThreats(mediaDir, { quarantine = false } = {}) {
  const cfg = getUploadConfig();
  const allowed = cfg.mediaExt;
  const threats = [];
  let scanned = 0;
  for (const sub of MEDIA_SUBDIRS) {
    const dir = path.join(mediaDir, sub);
    if (!fs.existsSync(dir)) continue;
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (name.startsWith('.')) continue; // 跳过 .quarantine / 隐藏文件
      const fp = path.join(dir, name);
      let st;
      try { st = fs.statSync(fp); } catch { continue; }
      if (!st.isFile()) continue;
      scanned++;
      const ext = getExt(name);
      // 1) 扩展名不在媒体白名单 → 异常落盘文件（如经备份恢复落入的脚本）
      if (!allowed.has(ext)) {
        threats.push({ sub, name, path: `/media/${sub}/${name}`, reason: 'EXT_NOT_ALLOWED', detected: ext || null });
        continue;
      }
      // 2) 魔术字节复核（可执行签名 / 内容-后缀不一致）
      let buf;
      try {
        const fd = fs.openSync(fp, 'r');
        const len = Math.min(MAGIC_READ, st.size);
        buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, 0);
        fs.closeSync(fd);
      } catch { continue; }
      const magic = await validateMagic(buf, ext);
      if (!magic.ok) {
        threats.push({ sub, name, path: `/media/${sub}/${name}`, reason: magic.reason, detected: magic.detected || null });
      }
    }
  }
  if (quarantine && threats.length) {
    const qdir = path.join(mediaDir, '.quarantine');
    fs.mkdirSync(qdir, { recursive: true, mode: 0o700 });
    for (const t of threats) {
      const src = path.join(mediaDir, t.sub, t.name);
      const dst = path.join(qdir, `${t.sub}__${t.name}`);
      try { fs.renameSync(src, dst); } catch { /* 并发/只读忽略 */ }
    }
  }
  return { scanned, threats };
}
