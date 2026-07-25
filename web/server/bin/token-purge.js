#!/usr/bin/env node
// 清理默认/弱 token，并将遗留明文 token 统一哈希落盘
// 用法: node bin/token-purge.js
import { detectWeakTokens, purgeWeakTokens, migrateTokensToHash } from '../lib/auth-manager.js';

const weak = detectWeakTokens();
if (weak.length === 0) {
  console.log('[OK] 未发现默认/弱 token');
} else {
  console.log(`[SEC-TOKEN] 发现 ${weak.length} 个弱 token: ${weak.join(', ')}`);
  const purged = purgeWeakTokens();
  console.log(`[SEC-TOKEN] 已清理: ${purged.join(', ')}`);
}
migrateTokensToHash();
console.log('[SEC-TOKEN] 明文 token 已统一哈希落盘（落盘不再保存明文）');
