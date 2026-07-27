// Job 派发层（Story 2.3 / AD-14 lib 层）：把六功能的 ffmpeg 执行统一收敛到此处，
// 按 FFMPEG_JOB_SUBMIT 开关在「ffmpeg 服务 socket」与「docker-orchestrator」之间选路。
// 开关仅在当前模块判定，manager 不直接读开关（满足 M3 回滚预案与去 docker 迁移安全）。
//
// 默认走 ffmpeg 服务（FFMPEG_JOB_SUBMIT !== 'false'）；置 'false' 回退 docker-orchestrator
// （2.1 移除 docker.sock 前的兼容路径，保留可回滚性）。
import { submitJob, cancelJob, queryJob } from './ffmpeg-client.js';
import { createAndStart, inspectContainer, removeContainer } from './docker-orchestrator.js';
import { HOST_MEDIA_PATH, HOST_RECORD_PATH, HOST_CONFIG_PATH } from './host-paths.js';

// 测试接缝：允许注入桩替换底层依赖（避免单测触达真实 docker / socket）
let _submitJob = submitJob;
let _cancelJob = cancelJob;
let _queryJob = queryJob;
let _createAndStart = createAndStart;
let _inspectContainer = inspectContainer;
let _removeContainer = removeContainer;

export function __setDeps(deps = {}) {
  if (deps.submitJob !== undefined) _submitJob = deps.submitJob;
  if (deps.cancelJob !== undefined) _cancelJob = deps.cancelJob;
  if (deps.queryJob !== undefined) _queryJob = deps.queryJob;
  if (deps.createAndStart !== undefined) _createAndStart = deps.createAndStart;
  if (deps.inspectContainer !== undefined) _inspectContainer = deps.inspectContainer;
  if (deps.removeContainer !== undefined) _removeContainer = deps.removeContainer;
  if (deps.dispatchJob !== undefined) dispatchJob = deps.dispatchJob;
  if (deps.queryJobStatus !== undefined) queryJobStatus = deps.queryJobStatus;
  if (deps.cancelJobDispatch !== undefined) cancelJobDispatch = deps.cancelJobDispatch;
}

export function __resetDeps() {
  _submitJob = submitJob;
  _cancelJob = cancelJob;
  _queryJob = queryJob;
  _createAndStart = createAndStart;
  _inspectContainer = inspectContainer;
  _removeContainer = removeContainer;
  dispatchJob = _defaultApi.dispatchJob;
  queryJobStatus = _defaultApi.queryJobStatus;
  cancelJobDispatch = _defaultApi.cancelJobDispatch;
}

// FFMPEG_JOB_SUBMIT 默认开启（'false' 才回退 docker）
export const useJobSubmit = () => process.env.FFMPEG_JOB_SUBMIT !== 'false';

// docker 风格 env 数组（['K=v']）转 ffmpeg-client 所需的 env 对象
function envArrayToObj(arr) {
  const obj = {};
  for (const e of arr || []) {
    const i = String(e).indexOf('=');
    if (i > 0) obj[e.slice(0, i)] = e.slice(i + 1);
  }
  return obj;
}

// docker 回退路径必须挂载的标准路径，与 ffmpeg 服务容器（docker-compose 静态绑定：
// ./media:/media:ro、./data/record:/record、./config:/config:ro）严格对齐。
// 由 job-dispatch 显式拥有，避免回退依赖 docker-orchestrator 内部默认 mounts（R5 健壮性）。
const DEFAULT_FALLBACK_MOUNTS = [
  { source: HOST_MEDIA_PATH, target: '/media', readOnly: true },
  { source: HOST_RECORD_PATH, target: '/record' },
  { source: HOST_CONFIG_PATH, target: '/config', readOnly: true },
];

// 合并默认挂载与调用方自定义挂载：按 target 去重，调用方覆盖默认，确保标准挂载永不被丢弃。
function mergeMounts(custom = []) {
  const byTarget = new Map();
  for (const m of DEFAULT_FALLBACK_MOUNTS) byTarget.set(m.target, m);
  for (const m of custom || []) byTarget.set(m.target, m);
  return [...byTarget.values()];
}

// 派发一个 ffmpeg job。
// @param {object} opts { type, name, cmd, env?, mounts?, timeoutMs?, cpuLimit?, memLimit? }
//   - type: 功能类型（fake-live/insert/transcode/overlay/delay/switch），注入 LP_JOB_TYPE
//   - name: 唯一 job 标识（同时作为 ffmpeg 服务的 jobId 与 docker 回退的容器名基）
//   - cmd: ffmpeg 参数数组（两路一致）
//   - env: docker 风格数组（['K=v']），两路统一注入 LP_JOB_TYPE
//   - cpuLimit/memLimit: per-job 资源配额（内核数 / '512m'）；缺省用 FFMPEG_CPU_LIMIT/MEM_LIMIT
// @returns {Promise<{id, status?, ...}>} id 恒为 name（统一 key）
// 以 let 绑定导出：允许单测经 __setDeps 注入桩（覆盖整个 dispatchJob，便于 manager 层隔离）。
export let dispatchJob = async ({ type, name, cmd, env = [], mounts = [], timeoutMs, cpuLimit, memLimit } = {}) => {
  const jobId = name;
  // per-job 配额默认（FR-8.3）：未显式传入时回落全局限制，保证两路行为一致。
  const cpu = cpuLimit ?? Number(process.env.FFMPEG_CPU_LIMIT || 1);
  const mem = memLimit ?? (process.env.FFMPEG_MEM_LIMIT || '512m');
  if (useJobSubmit()) {
    const envObj = envArrayToObj(env);
    envObj.LP_JOB_TYPE = type || 'unknown';
    const res = await _submitJob({ id: jobId, type, cmd, env: envObj, timeoutMs, cpuLimit: cpu, memLimit: mem });
    return {
      id: jobId,
      containerId: res.id ?? jobId,
      containerName: jobId,
      status: res.status,
      events: res.events,
      exitCode: res.exitCode,
      signal: res.signal,
      stdout: res.stdout,
      stderr: res.stderr,
      error: res.error,
    };
  }
  // 回退：原样透传 docker 参数，仅追加 LP_JOB_TYPE；标准挂载由本层显式拥有（R5 健壮性）。
  const res = await _createAndStart({
    name: jobId,
    cmd,
    env: [...env, `LP_JOB_TYPE=${type || 'unknown'}`],
    mounts: mergeMounts(mounts),
    skipDefaultMounts: true,
    cpuLimit: cpu,
    memLimit: mem,
  });
  return { id: jobId, containerId: res.id, containerName: res.name };
};

// 查询某 job 状态（替代 manager 旧 inspectContainer）
export let queryJobStatus = async (key) => {
  if (useJobSubmit()) return _queryJob({ id: key });
  return _inspectContainer(key);
};

// 取消/停止某 job（替代 manager 旧 removeContainer）
export let cancelJobDispatch = async (key) => {
  if (useJobSubmit()) return _cancelJob({ id: key });
  return _removeContainer(key);
};

// 保存默认实现引用，供 __resetDeps 还原（注入桩后复位）
const _defaultApi = { dispatchJob, queryJobStatus, cancelJobDispatch };
