import path from 'node:path';

// 6-4 HOST_* 路径去硬编码 + AI-3 容器内路径集中：集中解析两类路径。
//
// 1) 宿主机绝对路径（HOST_*）：docker-orchestrator 经 docker.sock 动态创建 ffmpeg 容器时，
//    bind mount 的源必须是宿主机绝对路径（容器内路径无法跨容器挂载，见 CODEBUDDY.md 约定）。
// 2) 容器内应用配置路径（CONFIG_*）：容器内进程读写的应用配置根，由 docker-compose 注入
//    CONFIG_PATH=/app/config；quality-checker 等模块原先在本地以
//    `process.env.CONFIG_PATH || '/app/config'` 硬编码，现同样收敛到此单一真相源。
//
// 此前这些路径散落在 docker-orchestrator.js / quality-checker.js 中以
// `process.env.HOST_X || '/home/ubuntu/live-platform/...'` 形式硬编码回退（共 6+ 处）。
// 现统一在此解析，单一真相源、可被环境变量整体或逐项覆盖。
//
// 解析优先级（每个变量独立）：
//   HOST_MEDIA_PATH  >  HOST_ROOT/media
//   HOST_RECORD_PATH >  HOST_ROOT/data/record
//   HOST_CONFIG_PATH >  HOST_ROOT/config
// HOST_ROOT 默认回退到开发机约定根，仅作本地无编排兜底；生产部署务必通过 .env 注入 HOST_ROOT
// 或各 HOST_*，不应依赖此隐含默认。
const HOST_ROOT = process.env.HOST_ROOT || '/home/ubuntu/live-platform';

export const HOST_MEDIA_PATH = process.env.HOST_MEDIA_PATH || path.join(HOST_ROOT, 'media');
export const HOST_RECORD_PATH = process.env.HOST_RECORD_PATH || path.join(HOST_ROOT, 'data', 'record');
export const HOST_CONFIG_PATH = process.env.HOST_CONFIG_PATH || path.join(HOST_ROOT, 'config');

// 容器内应用配置根（由 docker-compose 注入 CONFIG_PATH=/app/config）。
// 与 HOST_*（宿主机 bind-mount 源）严格区分：容器内进程用 CONFIG_*，编排写宿主卷用 HOST_*。
export const CONFIG_PATH = process.env.CONFIG_PATH || '/app/config';
// 质检报告/历史的容器内落盘目录（原 quality-checker.js 本地 QUALITY_DIR 已收敛至此）。
export const CONFIG_QUALITY_DIR = path.join(CONFIG_PATH, 'runtime', 'quality');
