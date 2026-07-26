// cron 表达式校验工具（Story 6-3 / 质量门禁）
// 背景：node-cron 3.x 的 cron.validate 已严格校验字段数（5/6 字段）与数值范围
// （如分钟 0-59、小时 0-23、日 1-31、月 1-12、星期 0-7）。但本仓库原先只在
// record-scheduler 校验房间录制 cron，房间 schedule/record 的 startCron/stopCron
// 在写入层无任何校验，无效表达式在 scheduler.js 运行期被静默忽略，用户无反馈。
// 这里统一封装：空值可选、给出中文友好错误，供各写入入口复用。
import cron from 'node-cron';

// 单个 cron 表达式是否合法（空值 / 空串视为「未设置」，合法可跳过）
export function isValidCron(expr) {
  if (expr == null) return true;
  const s = String(expr).trim();
  if (s === '') return true;
  return cron.validate(s);
}

// 不合法则抛出中文友好错误
export function assertCron(expr, fieldName = 'cron') {
  if (!isValidCron(expr)) {
    throw new Error(`${fieldName} cron 表达式无效：${expr}（应为 5 字段标准格式，如 "0 20 * * *"）`);
  }
}

// 校验含 startCron/stopCron 的配置对象（schedule / record）
export function assertCronConfig(config, label = '定时') {
  if (!config || typeof config !== 'object') return;
  if ('startCron' in config) assertCron(config.startCron, `${label}开始(startCron)`);
  if ('stopCron' in config) assertCron(config.stopCron, `${label}结束(stopCron)`);
}

// 校验一个可能本身为字符串 cron、或含 cron 字段的对象（适用于 schedule 字段，
// 前端 Rooms.tsx 曾以字符串形式提交 schedule）
export function assertCronSource(value, label) {
  if (value == null || value === '') return;
  if (typeof value === 'string') return assertCron(value, label);
  if (typeof value === 'object') return assertCronConfig(value, label);
}
