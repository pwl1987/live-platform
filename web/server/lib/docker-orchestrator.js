// Docker 容器编排器 - 经 docker-socket-proxy 动态创建/停止/删除 ffmpeg 容器
// 用于：假直播、插播、转码（ZLM 原生不支持的编排场景）
import axios from 'axios';

const PROXY_URL = process.env.DOCKER_PROXY_URL;
// 仅在使用 docker API 前校验（不在模块加载期抛错，便于纯函数单测）
const docker = PROXY_URL ? axios.create({ baseURL: PROXY_URL, timeout: 15000 }) : null;
const PROJECT_IMAGE = process.env.FFMPEG_IMAGE || 'live-platform-ffmpeg:latest';
// compose 项目网络名（docker compose 默认 <目录名>_default）
const NETWORK = process.env.DOCKER_NETWORK || 'live-platform_default';
const PREFIX = 'lp-';

// ===== 2-1 容器资源限额 + 安全收敛默认值（经环境变量可配）=====
const FFMPEG_CPU_LIMIT = parseFloat(process.env.FFMPEG_CPU_LIMIT) || 2;   // 核数（默认 2）
const FFMPEG_MEM_LIMIT = process.env.FFMPEG_MEM_LIMIT || '512m';          // Docker 内存上限（默认 512m）

// 调试用：记录 Docker API 错误详情
function logDockerErr(prefix, e) {
  const detail = e.response?.data ? String(e.response.data) : e.message;
  console.error(`[docker] ${prefix} 失败: ${detail}`);
}

// 解析 Docker 内存限额 "512m" / "1g" / "256mb" 为字节；非法/缺省回退 fallbackBytes
function parseMemoryLimit(str, fallbackBytes) {
  if (!str) return fallbackBytes;
  const m = String(str).trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(b|k|kb|m|mb|g|gb)?$/);
  if (!m) return fallbackBytes;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return fallbackBytes;
  const unit = m[2] || 'b';
  const mul = { b: 1, k: 1024, kb: 1024, m: 1024 ** 2, mb: 1024 ** 2, g: 1024 ** 3, gb: 1024 ** 3 }[unit];
  return Math.floor(n * mul);
}

// 构建 ffmpeg 容器创建 spec（纯函数，便于单测，不触达 docker.sock）
// 安全收敛（NFR-RES-01，闭合宏观 S3 缺口）：
//   CapDrop ALL + 只读根 + /tmp tmpfs（无执行/无 suid）+ 资源限额；-threads 跟随 CPU 限额注入
function buildContainerSpec({ cmd, mounts = [], env = [], cpuLimit = FFMPEG_CPU_LIMIT, memLimit = FFMPEG_MEM_LIMIT }) {
  const allMounts = [
    // 素材库（只读）- 用宿主机绝对路径挂载（docker-orchestrator 创建容器需要宿主机路径）
    { Type: 'bind', Source: process.env.HOST_MEDIA_PATH || '/home/ubuntu/live-platform/media', Target: '/media', ReadOnly: true },
    // 录制目录（可写）
    { Type: 'bind', Source: process.env.HOST_RECORD_PATH || '/home/ubuntu/live-platform/data/record', Target: '/record' },
    // 配置目录（播放列表 list.txt）- 宿主机路径
    { Type: 'bind', Source: process.env.HOST_CONFIG_PATH || '/home/ubuntu/live-platform/config', Target: '/config', ReadOnly: true },
    ...mounts.map((m) => ({ Type: 'bind', Source: m.source, Target: m.target, ReadOnly: !!m.readOnly })),
  ];

  // 镜像 ENTRYPOINT 为 ffmpeg，cmd 为参数数组（不含 'ffmpeg'）。
  // 若调用方未显式指定 -threads，则注入 -threads 跟随 CPU 限额，避免单容器吃满宿主 CPU。
  const ffmpegCmd = [...cmd];
  if (!ffmpegCmd.includes('-threads')) {
    ffmpegCmd.unshift('-threads', String(Math.max(1, Math.round(cpuLimit))));
  }

  const body = {
    Image: PROJECT_IMAGE,
    Cmd: ffmpegCmd,
    HostConfig: {
      RestartPolicy: { Name: 'unless-stopped' },
      Binds: allMounts.map((m) => `${m.Source}:${m.Target}${m.ReadOnly ? ':ro' : ''}`),
      NetworkMode: NETWORK, // 加入 compose 网络，可访问 zlm
      // ===== 2-1 容器资源限额 + 安全收敛（NFR-RES-01，宏观 S3 缺口闭合）=====
      CapDrop: ['ALL'],                                    // 丢弃全部 Linux capabilities
      ReadonlyRootfs: true,                                // 根文件系统只读，降低提权面
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=64m' },      // 仅 /tmp 可写（无执行/无 suid）
      Memory: parseMemoryLimit(memLimit, 512 * 1024 * 1024),
      NanoCpus: Math.round(cpuLimit * 1e9),                // Docker API 纳核单位
    },
    Env: env,
  };
  return body;
}

// 创建并启动一个容器
async function createAndStart({ name, cmd, mounts = [], env = [] }) {
  if (!PROXY_URL || !docker) {
    throw new Error('[docker] DOCKER_PROXY_URL 未配置：web 禁止直连 raw docker.sock（E-01）。请经 docker-socket-proxy 暴露受限 API。');
  }
  const containerName = PREFIX + name;
  // 先清理同名旧容器
  await removeContainer(containerName).catch(() => {});

  const body = buildContainerSpec({ name, cmd, mounts, env });

  // 创建
  let createRes;
  try {
    createRes = await docker.post(`/containers/create?name=${containerName}`, body);
  } catch (e) {
    logDockerErr('create', e);
    throw new Error(`创建容器失败: ${e.response?.data ? String(e.response.data).slice(0, 100) : e.message}`, { cause: e });
  }
  const id = createRes.data.Id;
  // 启动
  try {
    await docker.post(`/containers/${id}/start`);
  } catch (e) {
    logDockerErr('start', e);
    throw new Error(`启动容器失败: ${e.response?.data ? String(e.response.data).slice(0, 100) : e.message}`, { cause: e });
  }
  return { id, name: containerName };
}

// 停止并删除容器
async function removeContainer(name) {
  const fullName = name.startsWith(PREFIX) ? name : PREFIX + name;
  try {
    await docker.post(`/containers/${fullName}/stop?t=3`);
  } catch { /* 可能已停止 */ }
  try {
    await docker.delete(`/containers/${fullName}?force=true&v=true`);
  } catch { /* 可能已删除 */ }
  return true;
}

// 查询容器状态
async function inspectContainer(name) {
  const fullName = name.startsWith(PREFIX) ? name : PREFIX + name;
  try {
    const res = await docker.get(`/containers/${fullName}/json`);
    return { name: fullName, status: res.data.State.Status, running: res.data.State.Running, id: res.data.Id };
  } catch {
    return { name: fullName, status: 'not_found', running: false };
  }
}

// 探测 docker socket 可达性（供健康检查 readiness 使用）
async function pingDocker() {
  if (!docker) return { ok: false, error: 'DOCKER_PROXY_URL 未配置' };
  try {
    const res = await docker.get('/_ping');
    return { ok: res.status === 200, error: null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 列出所有 lp- 前缀的容器
async function listManagedContainers() {
  try {
    const res = await docker.get('/containers/json?all=true');
    return res.data
      .filter((c) => c.Names.some((n) => n.includes(PREFIX)))
      .map((c) => ({
        name: c.Names[0].replace('/', ''),
        status: c.State,
        image: c.Image,
        id: c.Id.slice(0, 12),
      }));
  } catch {
    return [];
  }
}

// 一次性执行（信号质检探针）：运行即退出，ffprobe 结果写入挂载的 /out 目录（宿主机可读）
// 不设置 unless-stopped，避免探针退出后被重启；输出落盘而非依赖 /wait 端点（docker-socket-proxy 未暴露）
function buildProbeSpec({ name, cmd }) {
  const qualityHost = `${process.env.HOST_CONFIG_PATH || '/home/ubuntu/live-platform/config'}/runtime/quality`;
  return {
    Image: PROJECT_IMAGE,
    Entrypoint: ['/bin/sh', '-c'],
    Cmd: [cmd],
    HostConfig: {
      RestartPolicy: { Name: 'no' },
      Binds: [
        `${process.env.HOST_MEDIA_PATH || '/home/ubuntu/live-platform/media'}:/media:ro`,
        `${process.env.HOST_RECORD_PATH || '/home/ubuntu/live-platform/data/record'}:/record`,
        `${process.env.HOST_CONFIG_PATH || '/home/ubuntu/live-platform/config'}:/config:ro`,
        `${qualityHost}:/out`,
      ],
      NetworkMode: NETWORK,
      CapDrop: ['ALL'],
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=64m' },
      Memory: parseMemoryLimit(FFMPEG_MEM_LIMIT, 512 * 1024 * 1024),
      NanoCpus: Math.round(FFMPEG_CPU_LIMIT * 1e9),
    },
    Env: [],
    name: PREFIX + name,
  };
}

async function runOnce({ name, cmd, timeoutMs = 30000 }) {
  if (!PROXY_URL || !docker) {
    throw new Error('[docker] DOCKER_PROXY_URL 未配置：web 禁止直连 raw docker.sock（E-01）。');
  }
  const containerName = PREFIX + name;
  await removeContainer(containerName).catch(() => {});

  const body = buildProbeSpec({ name, cmd });

  let id;
  try {
    const createRes = await docker.post(`/containers/create?name=${containerName}`, body);
    id = createRes.data.Id;
    await docker.post(`/containers/${id}/start`);
  } catch (e) {
    logDockerErr('runOnce create/start', e);
    throw new Error(`探针容器启动失败: ${e.response?.data ? String(e.response.data).slice(0, 160) : e.message}`, { cause: e });
  }

  // 轮询等待退出（依赖 docker-socket-proxy 暴露的 inspect 端点）
  const deadline = Date.now() + timeoutMs;
  let status = 'running';
  while (Date.now() < deadline) {
    try {
      const ins = await docker.get(`/containers/${containerName}/json`);
      status = ins.data.State.Status;
      if (status === 'exited' || status === 'dead') break;
    } catch {
      // 容器已被移除或尚未就绪，视为结束
      status = 'gone';
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  await removeContainer(containerName).catch(() => {});
  return { status, id };
}

export {
  createAndStart,
  removeContainer,
  inspectContainer,
  listManagedContainers,
  pingDocker,
  PREFIX,
  buildContainerSpec,
  runOnce,
  buildProbeSpec,
};
