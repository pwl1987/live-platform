#!/usr/bin/env node
// 上传安全配置自检 / 上传目录扫描（运维工具）
//   node bin/upload-check.js            # 打印当前白名单/大小限制/解压安全开关
//   node bin/upload-check.js --scan     # 扫描上传目录恶意文件与残留临时文件
import path from 'path';
import fs from 'fs';
import { getUploadConfig, DANGEROUS_EXT, BACKUP_ALLOWED_EXT } from '../lib/upload-validation.js';
import { ALLOWED_RESTORE_ROOTS } from '../lib/backup-restore.js';
import { cleanupStaleTemp } from '../lib/upload-hygiene.js';

function fmtBytes(n) { return `${(n / 1024 / 1024).toFixed(1)}MB`; }

console.log('=== 上传安全配置 ===');
const cfg = getUploadConfig();
console.log(`素材允许后缀 : ${[...cfg.mediaExt].join(', ')}`);
console.log(`备份允许后缀 : ${[...BACKUP_ALLOWED_EXT].join(', ')}`);
console.log(`高危黑名单   : ${[...DANGEROUS_EXT].join(', ')}`);
console.log(`图片单文件上限: ${fmtBytes(cfg.imageMax)}`);
console.log(`视频单文件上限: ${fmtBytes(cfg.videoMax)}`);
console.log(`单请求总容量 : ${fmtBytes(cfg.totalMax)}`);
console.log(`磁盘水位阈值 : ${(cfg.diskWatermark * 100).toFixed(0)}%`);
console.log(`SVG 放行     : ${cfg.allowSvg ? '是(调试)' : '否'}`);
console.log(`备份unsafe tar: ${cfg.unsafeTar ? '是(dev)' : '否(生产加固)'}`);
console.log(`Body JSON上限 : ${process.env.BODY_LIMIT_JSON || process.env.BODY_LIMIT || '1mb'}`);
console.log(`Body URL上限  : ${process.env.BODY_LIMIT_URLENCODED || process.env.BODY_LIMIT || '1mb'}`);
console.log(`Header 上限   : ${process.env.MAX_HEADER_SIZE || '16384'}B`);
console.log(`备份恢复根目录 : ${ALLOWED_RESTORE_ROOTS.join(', ')}`);

if (process.argv.includes('--scan')) {
  const mediaDir = process.env.MEDIA_PATH || '/app/media';
  const backupDir = process.env.BACKUP_DIR || '/app/backups';
  console.log('\n=== 上传目录扫描 ===');
  for (const dir of [mediaDir, backupDir]) {
    if (!fs.existsSync(dir)) { console.log(`[跳过] ${dir} 不存在`); continue; }
    let hits = 0;
    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      let st; try { st = fs.statSync(fp); } catch { continue; }
      if (!st.isFile()) continue;
      const ext = path.extname(f).toLowerCase().replace(/^\./, '');
      if (DANGEROUS_EXT.has(ext)) { console.log(`[恶意] ${fp} (高危后缀 .${ext})`); hits++; }
      if (f.includes('.restore-') || f.endsWith('.tmp') || f.endsWith('.part')) { console.log(`[残留临时] ${fp}`); hits++; }
    }
    console.log(`目录 ${dir}: 命中 ${hits} 项`);
  }
  const cleaned = cleanupStaleTemp(backupDir) + cleanupStaleTemp(mediaDir);
  if (cleaned) console.log(`已清理 ${cleaned} 个残留临时文件`);
}
