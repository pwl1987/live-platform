// reaper：服务崩溃重启后，扫描 /proc 重新 adopt 带 LP_JOB_ID 标记的 ffmpeg 子进程（Story AC3，衔接 Epic 4 adopt）。
// 扫描逻辑抽为纯函数（传入 procRoot / readFile），便于单测用伪 /proc 验证，且不在模块加载期触碰真实文件系统。
import fs from 'node:fs';
import path from 'node:path';

const MARKER = 'LP_JOB_MARKER=live-platform';
const ID_PREFIX = 'LP_JOB_ID=';

// 从 /proc/<pid>/environ 的 null 分隔内容中解析出本服务 jobId（无标记返回 null）。
export function parseJobId(envStr) {
  if (!envStr || !envStr.includes(MARKER)) return null;
  const parts = envStr.split('\0');
  for (const p of parts) {
    if (p.startsWith(ID_PREFIX)) return p.slice(ID_PREFIX.length);
  }
  return null;
}

// 读取 /proc 下所有 pid 的 environ 内容，返回 { [pid]: envStr }。
// readFile 可注入（单测用），默认 fs.readFileSync。
export function listProcEnvs(procRoot = '/proc', readFile = (p) => fs.readFileSync(p)) {
  const map = {};
  let pids;
  try {
    pids = fs.readdirSync(procRoot).filter((n) => /^\d+$/.test(n));
  } catch {
    return map;
  }
  for (const pid of pids) {
    try {
      const env = readFile(path.join(procRoot, pid, 'environ')).toString('utf8');
      map[pid] = env;
    } catch {
      /* 无权限或进程已退出 */
    }
  }
  return map;
}

// 发现当前在跑的 job（带 LP_JOB_MARKER）。返回 [{ pid, jobId }]。
export function discoverRunningJobs(procRoot = '/proc', readFile) {
  const envs = listProcEnvs(procRoot, readFile);
  const out = [];
  for (const [pid, env] of Object.entries(envs)) {
    const jobId = parseJobId(env);
    if (jobId) out.push({ pid: Number(pid), jobId });
  }
  return out;
}
