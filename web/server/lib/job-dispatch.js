// Job 派发层（Story 2.3 / AD-14 lib 层）：把六功能 + transcode/audio/probe 的 ffmpeg 执行统一收敛到此处。
// Story 2.1：移除 docker.sock 直连编排，dispatchJob 恒走常驻 ffmpeg 服务（AD-7 / NFR-SEC-01），无回退开关。
import { submitJob, cancelJob, queryJob } from './ffmpeg-client.js';

// 测试接缝：允许注入桩替换底层依赖（避免单测触达真实 socket）
let _submitJob = submitJob;
let _cancelJob = cancelJob;
let _queryJob = queryJob;

export function __setDeps(deps = {}) {
  if (deps.submitJob !== undefined) _submitJob = deps.submitJob;
  if (deps.cancelJob !== undefined) _cancelJob = deps.cancelJob;
  if (deps.queryJob !== undefined) _queryJob = deps.queryJob;
  if (deps.dispatchJob !== undefined) dispatchJob = deps.dispatchJob;
  if (deps.queryJobStatus !== undefined) queryJobStatus = deps.queryJobStatus;
  if (deps.cancelJobDispatch !== undefined) cancelJobDispatch = deps.cancelJobDispatch;
}

export function __resetDeps() {
  activeJobs.clear();
  inflight.clear();
  _submitJob = submitJob;
  _cancelJob = cancelJob;
  _queryJob = queryJob;
  dispatchJob = _defaultApi.dispatchJob;
  queryJobStatus = _defaultApi.queryJobStatus;
  cancelJobDispatch = _defaultApi.cancelJobDispatch;
}

// docker 风格 env 数组（['K=v']）转 ffmpeg-client 所需的 env 对象
function envArrayToObj(arr) {
  const obj = {};
  for (const e of arr || []) {
    const i = String(e).indexOf('=');
    if (i > 0) obj[e.slice(0, i)] = e.slice(i + 1);
  }
  return obj;
}

// web 侧活跃 job 注册表（替代 docker listManagedContainers，供 settings/health 使用，FR-4.4）
const activeJobs = new Map();
// 派发在途表：同一 name 的并发派发只产生一个 ffmpeg 进程（去重），避免 restoreRooms/reconcile
// 在同一 tick 并发调用 startFiller 时各自 submit 导致双推流抢流名（fix: 双 filler 僵尸）。
const inflight = new Map();
export function listActiveJobs() {
  return [...activeJobs.entries()].map(([id, v]) => ({ id, ...v }));
}

// 派发一个 ffmpeg job。
// @param {object} opts { type, name, cmd, env?, timeoutMs?, cpuLimit?, memLimit? }
//   - type: 功能类型（fake-live/insert/transcode/overlay/delay/switch/audio/probe）
//   - name: 唯一 job 标识（同时作为 ffmpeg 服务的 jobId）
//   - cmd: ffmpeg 参数数组
//   - env: docker 风格数组（['K=v']），统一注入 LP_JOB_TYPE
//   - cpuLimit/memLimit: per-job 资源配额
// @returns {Promise<{id, status?, ...}>}
export let dispatchJob = ({ type, name, cmd, env = [], timeoutMs, cpuLimit, memLimit } = {}) => {
  const jobId = name;
  // 去重：同名 job 正在派发在途，直接复用已有 promise（并发派发只产生一个 ffmpeg 进程）
  if (inflight.has(jobId)) return inflight.get(jobId);
  const cpu = cpuLimit ?? Number(process.env.FFMPEG_CPU_LIMIT || 1);
  // 默认 2g 地址空间上限：libx264 等重编码在初始化时需 >512m 地址空间，过低会触发
  // “Error while opening encoder”使 ffmpeg 立即退出，导致 PGM/转码等重编码 job 永不发布
  // （PGM 无信号根因）。2g 与 lp-ffmpeg 容器 memory:2G 上限对齐，仅作 AS 软上限，不影响常驻占用。
  const mem = memLimit ?? (process.env.FFMPEG_MEM_LIMIT || '2g');
  const envObj = envArrayToObj(env);
  envObj.LP_JOB_TYPE = type || 'unknown';
  const promise = (async () => {
    let res;
    try {
      res = await _submitJob({ id: jobId, type, cmd, env: envObj, timeoutMs, cpuLimit: cpu, memLimit: mem });
    } catch (e) {
      // R3：派发失败僵尸态防御——确保不残留 active 态（activeJobs 不写入），
      //   并抛带 jobId/type 的 typed 错误，供调用方区分「dispatch 失败」与「功能逻辑失败」。
      const err = new Error(`派发 ffmpeg job 失败 [${type || 'unknown'}/${jobId}]: ${e.message}`);
      err.code = 'DISPATCH_FAILED';
      err.jobId = jobId;
      err.jobType = type;
      throw err;
    } finally {
      inflight.delete(jobId);
    }
    activeJobs.set(jobId, { type, status: res.status || 'running', name: jobId });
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
  })();
  inflight.set(jobId, promise);
  return promise;
};

// 查询某 job 状态（替代 manager 旧 inspectContainer）；返回状态字符串（与 playlist/insert/transcode 约定一致）
// R3：queryJob 缺整体超时兜底——用 Promise.race 保证 queryJobStatus 有界，超时/异常保守返回 'unknown'，
//   避免 ffmpeg 无响应时 promise 挂起、累积污染 dashboard / listActiveJobs。
export let queryJobStatus = async (key) => {
  let res;
  try {
    const timeoutMs = Number(process.env.FFMPEG_QUERY_TIMEOUT_MS || 5000);
    res = await Promise.race([
      _queryJob({ id: key }),
      new Promise((_, rej) => setTimeout(() => rej(new Error(`queryJobStatus 超时（>${timeoutMs}ms）: ${key}`)), timeoutMs)),
    ]);
  } catch {
    activeJobs.delete(key); // 清理可能残留的注册项，避免永久堆积
    return 'unknown';
  }
  // 终态（done/error/cancelled）自动出注册表，避免 /ffmpeg-containers 与 dashboard 永久堆积已完成 job
  if (activeJobs.has(key)) {
    activeJobs.get(key).status = res.status;
    if (res.status === 'done' || res.status === 'error' || res.status === 'cancelled') {
      activeJobs.delete(key);
    }
  }
  return res.status;
};

// 取消/停止某 job（替代 manager 旧 removeContainer）
export let cancelJobDispatch = async (key) => {
  try {
    const res = await _cancelJob({ id: key });
    return res;
  } finally {
    // 无论取消成功与否都从活跃表剔除，避免 _cancelJob 抛错导致残留
    activeJobs.delete(key);
  }
};

// 将外部已存在（如 web 重启前已在 ffmpeg 服务运行）的 job 注册进活跃表，
// 供后续 cancelJobDispatch / listActiveJobs / dashboard 使用（Story 4.1 / 衔接 4.3 宁 adopt 不 kill）。
// 注册后该 job 即视为「在跑」，后续停止走正常 cancelJobDispatch，不会重复派发。
export function adoptJob(id, type = 'unknown') {
  activeJobs.set(id, { type, status: 'running', name: id });
  return { id, type, status: 'running' };
}

// 保存默认实现引用，供 __resetDeps 还原（注入桩后复位）
const _defaultApi = { dispatchJob, queryJobStatus, cancelJobDispatch };
