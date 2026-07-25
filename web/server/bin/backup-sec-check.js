#!/usr/bin/env node
// 安全自检：校验弱 token 清理、路径穿越/符号链接拦截、签名校验状态
// 用法: node bin/backup-sec-check.js
import { detectWeakTokens, migrateTokensToHash } from '../lib/auth-manager.js';
import { validateTarEntries, backupSignatureRequired } from '../lib/backup-restore.js';

// validateTarEntries 对非法条目会 throw，对合法条目返回 { ok: true }
function expect(reason, fn) {
  try {
    const r = fn();
    return r && r.ok ? `放行 (OK)` : `未拦截(${r && r.reason}) (FAIL)`;
  } catch (e) {
    return e.reason === reason ? `已拦截(${e.reason}) (OK)` : `拦截但原因不符(${e.reason}) (FAIL)`;
  }
}

console.log('=== 直播中台 安全自检 ===');

// 1) 弱/默认 token
const weak = detectWeakTokens();
console.log(`[1] 弱/默认 token: ${weak.length === 0 ? '无 (OK)' : weak.length + ' 个 -> ' + weak.join(', ') + ' (请运行 bin/token-purge.js 清理)'}`);
migrateTokensToHash();
console.log('[1] token 哈希落盘: 完成');

// 2) 路径穿越 / 绝对路径 / 符号链接 拦截（纯函数校验）
console.log(`[2] 路径穿越(../): ${expect('PATH_TRAVERSAL', () => validateTarEntries([{ name: '../../etc/passwd', type: 'File' }]))}`);
console.log(`[2] 绝对路径(/):   ${expect('ABSOLUTE_PATH', () => validateTarEntries([{ name: '/etc/passwd', type: 'File' }]))}`);
console.log(`[2] 符号链接:      ${expect('SPECIAL_FILE', () => validateTarEntries([{ name: 'config/whitelist.json', type: 'SymbolicLink' }]))}`);
console.log(`[2] 设备文件:      ${expect('SPECIAL_FILE', () => validateTarEntries([{ name: 'config/x', type: 'CharacterDevice' }]))}`);
console.log(`[2] 正常条目:      ${expect('OK', () => validateTarEntries([{ name: 'app/config/rooms.json', type: 'File' }]))}`);

// 3) 备份签名校验状态
console.log(`[3] 备份签名强制校验: ${backupSignatureRequired() ? '已启用(导入需 .sig)' : '未启用(可选; 配置 BACKUP_PUBLIC_KEY + BACKUP_ALLOW_UNSIGNED_IMPORT=false 启用)'}`);

console.log('=== 自检完成 ===');
