#!/usr/bin/env node
// 生成 RSA 密钥对并对备份包签名（防篡改）
// 用法:
//   node bin/backup-sign.js --gen-keys           # 生成密钥对
//   node bin/backup-sign.js backups/backup-x.tar.gz   # 对已有备份签名
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { signBackupFile } from '../lib/backup-restore.js';

const args = process.argv.slice(2);
const genKeys = args.includes('--gen-keys');
const file = args.find((a) => !a.startsWith('--'));
const KEY_DIR = process.env.CONFIG_PATH || '/app/config';
const PRIV = process.env.BACKUP_PRIVATE_KEY || path.join(KEY_DIR, 'backup-private.pem');
const PUB = process.env.BACKUP_PUBLIC_KEY || path.join(KEY_DIR, 'backup-public.pem');

if (genKeys || !fs.existsSync(PRIV) || !fs.existsSync(PUB)) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  fs.writeFileSync(PRIV, privateKey, { mode: 0o600 });
  fs.writeFileSync(PUB, publicKey, { mode: 0o644 });
  console.log(`[OK] 已生成 RSA 密钥对:\n  私钥: ${PRIV} (权限 600)\n  公钥: ${PUB} (权限 644)`);
  console.log('提示: BACKUP_PRIVATE_KEY 指向私钥用于自动签名; BACKUP_PUBLIC_KEY 指向公钥并在生产设 BACKUP_ALLOW_UNSIGNED_IMPORT=false 强制校验');
}

if (!file) {
  if (!genKeys) console.log('用法: node bin/backup-sign.js <backup.tar.gz> [--gen-keys]');
  process.exit(genKeys ? 0 : 1);
}
const pem = fs.readFileSync(PRIV, 'utf-8');
const sig = signBackupFile(file, pem);
fs.writeFileSync(`${file}.sig`, sig);
console.log(`[OK] 已对 ${file} 生成签名: ${file}.sig`);
console.log('导入时通过 multipart 字段 signature 一并上传该 .sig 文件');
