// 上传资源卫生（性能/资源维度）：磁盘水位监控 + 残留临时文件清理
// 纯函数 diskUsageRatio / isOverWatermark 可单测；cleanupStaleTemp 依赖 fs。
import fs from 'fs';
import path from 'path';

// 由 fs.statfsSync 结果计算已用比例 [0,1]
// 使用 bf_bavail（非特权进程实际可用块，不含 root 保留块），水位判断更贴近真实上传容量
export function diskUsageRatio(stats) {
  if (!stats || !stats.bf_blocks || !stats.bf_frsize) return 0;
  const total = stats.bf_blocks * stats.bf_frsize;
  const avail = (stats.bf_bavail || stats.bf_bfree) * stats.bf_frsize;
  if (total === 0) return 0;
  return (total - avail) / total;
}

export function isOverWatermark(ratio, threshold) {
  return typeof ratio === 'number' && ratio >= threshold;
}

// 清理目录内超过 maxAgeMs 的残留临时文件（如 .restore-*.tar.gz / *.tmp / *.part）
// 返回清理掉的文件数
export function cleanupStaleTemp(dir, { maxAgeMs = 10 * 60 * 1000, patterns = ['.tmp', '.part', '.restore-'] } = {}) {
  let removed = 0;
  if (!fs.existsSync(dir)) return removed;
  const now = Date.now();
  for (const name of fs.readdirSync(dir)) {
    if (!patterns.some((p) => name.includes(p))) continue;
    const fp = path.join(dir, name);
    try {
      const st = fs.statSync(fp);
      if (now - st.mtimeMs > maxAgeMs) {
        fs.unlinkSync(fp);
        removed++;
      }
    } catch { /* 并发删除/权限问题忽略 */ }
  }
  return removed;
}

// 启动周期性卫生任务：定时清理 backups / media 残留临时文件
// 返回定时器句柄（便于测试关闭）
export function scheduleUploadHygiene({ intervalMs = 10 * 60 * 1000 } = {}) {
  const dirs = [
    process.env.BACKUP_DIR || '/app/backups',
    process.env.MEDIA_PATH || '/app/media',
  ];
  const tick = () => {
    for (const d of dirs) {
      try { cleanupStaleTemp(d); } catch { /* ignore */ }
    }
  };
  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}
