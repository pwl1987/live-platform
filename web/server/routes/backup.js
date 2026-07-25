// 备份路由（导出/导入/列表/运行）
import { Router } from 'express';
import path from 'path';
import fs from 'fs';
import { runBackup, listBackups } from '../lib/backup.js';
import { restoreBackupFromFile, backupSignatureRequired, hasBackupPublicKey, verifyBackupSignature } from '../lib/backup-restore.js';
import { isGzip } from '../lib/upload-validation.js';
import { diskUsageRatio } from '../lib/upload-hygiene.js';
import { errorEnvelope } from '../lib/error-envelope.js';
import { rateLimit } from '../lib/rate-limit.js';
import { logAudit } from '../lib/audit.js';
import { auth, safeUnlink, backupUpload, uploadCfg } from './_shared.js';

const router = Router();
router.use(auth);

router.get('/backup/list', (req, res) => res.json({ backups: listBackups() }));
router.post('/backup/run', async (req, res) => {
  try {
    const r = await runBackup();
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 下载最新备份（或指定文件名）
router.get('/backup/export', async (req, res) => {
  const list = listBackups();
  const name = req.query.name || (list[0] && list[0].name);
  if (!name) return res.status(404).json({ error: '没有可用的备份' });
  const fp = path.join(process.env.BACKUP_DIR || '/app/backups', name);
  if (!fs.existsSync(fp)) return res.status(404).json({ error: '备份文件不存在' });
  res.download(fp, name);
});

// 上传恢复（multipart，字段 file=备份包，可选 signature=RSA 分离签名）：磁盘存储（避免 5GB 备份占满内存导致 OOM）
router.post('/backup/import', backupUpload.fields([{ name: 'file', maxCount: 1 }, { name: 'signature', maxCount: 1 }]), async (req, res) => {
  const f = req.files?.file?.[0];
  if (!f) return res.status(400).json({ error: '未上传备份文件' });

  // 1) 限流：防止高频上传超大 tar 打满 CPU/磁盘 IO（DoS）
  const rl = rateLimit('backup-import', parseInt(process.env.BACKUP_IMPORT_MAX || '5', 10), 60 * 60 * 1000);
  if (!rl.allowed) {
    safeUnlink(f.path);
    return res.status(429).json(errorEnvelope(429, `备份导入过于频繁，请 ${rl.retryAfter}s 后再试`, req));
  }

  // 2) 磁盘水位守卫：水位过高直接关闭导入，防止磁盘占满拖垮全服务（故障隔离）
  const watermark = parseFloat(process.env.BACKUP_IMPORT_WATERMARK || '0.85');
  try {
    const ratio = diskUsageRatio(fs.statfsSync(process.env.BACKUP_DIR || '/app/backups'));
    if (ratio >= watermark) {
      safeUnlink(f.path);
      logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'deny', reason: 'DISK_FULL' }, status: 507, duration: 0, ua: req.headers['user-agent'] });
      return res.status(507).json(errorEnvelope(507, '存储水位过高，暂时拒绝备份导入', req));
    }
  } catch {
    // 故障隔离（最大安全 posture）：水位统计失败按 fail-closed 处理，拒绝导入而非放行
    safeUnlink(f.path);
    logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'deny', reason: 'DISK_STAT_FAIL' }, status: 507, duration: 0, ua: req.headers['user-agent'] });
    return res.status(507).json(errorEnvelope(507, '存储水位检测失败，暂时拒绝备份导入', req));
  }

  // 3) gzip 魔术字节校验（tar 解压前置条件，防伪装落地恶意压缩包）；只读前 512 字节，避免大备份占内存
  let head;
  try {
    const fd = fs.openSync(f.path, 'r');
    head = Buffer.alloc(512);
    fs.readSync(fd, head, 0, 512, 0);
    fs.closeSync(fd);
  } catch (e) {
    safeUnlink(f.path);
    return res.status(400).json(errorEnvelope(400, '无法读取上传文件', req));
  }
  if (!isGzip(head)) {
    safeUnlink(f.path);
    return res.status(400).json(errorEnvelope(400, '备份文件校验失败: 非 gzip 压缩包', req));
  }

  // 4) RSA 分离签名校验（1-7 方案1：生产默认强制，显式 dev 才退出）
  const sigFile = req.files?.signature?.[0];
  if (backupSignatureRequired()) {
    if (!hasBackupPublicKey()) {
      // 生产强制但服务端未配置公钥：无法校验即拒绝，杜绝无签名备份落地
      safeUnlink(f.path);
      safeUnlink(sigFile?.path);
      logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'deny', reason: 'SIGNATURE_NO_KEY' }, status: 400, duration: 0, ua: req.headers['user-agent'] });
      return res.status(400).json(errorEnvelope(400, '备份包校验失败: 生产环境强制签名校验，但未配置 BACKUP_PUBLIC_KEY（请先用 bin/backup-sign.js --gen-keys 生成密钥对并挂载公钥）', req));
    }
    if (!sigFile) {
      safeUnlink(f.path);
      return res.status(400).json(errorEnvelope(400, '备份包校验失败: 缺少签名（生产环境禁止无签名导入）', req));
    }
    let sigOk;
    try {
      sigOk = verifyBackupSignature(f.path, sigFile.path);
    } catch {
      sigOk = false;
    }
    safeUnlink(sigFile?.path);
    if (!sigOk) {
      safeUnlink(f.path);
      logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'deny', reason: 'SIGNATURE_INVALID' }, status: 400, duration: 0, ua: req.headers['user-agent'] });
      return res.status(400).json(errorEnvelope(400, '备份包校验失败: 签名无效或被篡改', req));
    }
  } else if (sigFile) {
    safeUnlink(sigFile.path); // 未启用强制校验时忽略附带签名
  }

  // 5) 安全解压：先 inspect 条目做路径穿越/符号链接/越权校验，通过才解压
  const result = await restoreBackupFromFile(f.path, { unsafe: uploadCfg.unsafeTar });
  safeUnlink(f.path);
  if (!result.ok) {
    logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'deny', reason: result.reason, entry: result.entry || null }, status: 400, duration: 0, ua: req.headers['user-agent'] });
    const msg =
      result.reason === 'OUT_OF_SCOPE' || result.reason === 'PATH_TRAVERSAL' || result.reason === 'ABSOLUTE_PATH'
        ? '备份包校验失败: 含越权或路径穿越条目'
        : result.reason === 'SPECIAL_FILE'
          ? '备份包校验失败: 含符号链接/设备文件等特殊条目'
          : result.reason === 'SIZE_LIMIT' || result.reason === 'ENTRY_LIMIT'
            ? '备份包校验失败: 超出解压容量/文件数上限（疑似 tar 炸弹）'
            : result.reason === 'EXTRACT_TIMEOUT'
              ? '备份包解压超时（疑似畸形 tar）'
              : result.reason === 'DANGEROUS_CONTENT'
                ? `备份包校验失败: 含可疑可执行文件(${result.ext || ''})`
                : result.reason === 'KEYFILE_PROTECTED'
                  ? `备份包校验失败: 试图覆盖密钥文件(${result.entry || ''})`
                  : '备份恢复失败';
    return res.status(400).json(errorEnvelope(400, msg, req));
  }
  logAudit({ user: req.session?.user?.role, role: req.session?.user?.role, ip: req.ip, method: req.method, path: req.originalUrl, body: { sec: 'backup-import', result: 'accept', entries: result.entries?.length || 0 }, status: 200, duration: 0, ua: req.headers['user-agent'] });
  res.json({ ok: true, msg: '恢复完成，建议重启 web 服务使配置生效' });
});

export default router;
