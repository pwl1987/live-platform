// Docker 容器编排器 - 经 docker-socket-proxy 动态创建/停止/删除 ffmpeg 容器
// 用于：假直播、插播、转码（ZLM 原生不支持的编排场景）
import axios from 'axios';
import fs from 'fs';

const PROXY_URL = process.env.DOCKER_PROXY_URL;
if (!PROXY_URL) {
  throw new Error('[docker] DOCKER_PROXY_URL 未配置：web 禁止直连 raw docker.sock（E-01）。请经 docker-socket-proxy 暴露受限 API。');
}
const docker = axios.create({ baseURL: PROXY_URL, timeout: 15000 });
const PROJECT_IMAGE = process.env.FFMPEG_IMAGE || 'live-platform-ffmpeg:latest';
// compose 项目网络名（docker compose 默认 <目录名>_default）
const NETWORK = process.env.DOCKER_NETWORK || 'live-platform_default';
const PREFIX = 'lp-';

// 调试用：记录 Docker API 错误详情
function logDockerErr(prefix, e) {
  const detail = e.response?.data ? String(e.response.data) : e.message;
  console.error(`[docker] ${prefix} 失败: ${detail}`);
}

// 创建并启动一个容器
// cmd: ffmpeg 完整命令参数数组
// mounts: [{source, target, readOnly}] 额外挂载
// name: 容器名
async function createAndStart({ name, cmd, mounts = [], env = [] }) {
  const containerName = PREFIX + name;
  // 先清理同名旧容器
  await removeContainer(containerName).catch(() => {});

  const allMounts = [
    // 素材库（只读）- 用宿主机绝对路径挂载（docker-orchestrator 创建容器需要宿主机路径）
    { Type: 'bind', Source: process.env.HOST_MEDIA_PATH || '/home/ubuntu/live-platform/media', Target: '/media', ReadOnly: true },
    // 录制目录（可写）
    { Type: 'bind', Source: process.env.HOST_RECORD_PATH || '/home/ubuntu/live-platform/data/record', Target: '/record' },
    // 配置目录（播放列表 list.txt）- 宿主机路径
    { Type: 'bind', Source: process.env.HOST_CONFIG_PATH || '/home/ubuntu/live-platform/config', Target: '/config', ReadOnly: true },
    ...mounts.map((m) => ({ Type: 'bind', Source: m.source, Target: m.target, ReadOnly: !!m.readOnly })),
  ];

  const body = {
    Image: PROJECT_IMAGE,
    Cmd: cmd,
    HostConfig: {
      RestartPolicy: { Name: 'unless-stopped' },
      Binds: allMounts.map((m) => `${m.Source}:${m.Target}${m.ReadOnly ? ':ro' : ''}`),
      NetworkMode: NETWORK, // 加入 compose 网络，可访问 zlm
    },
    Env: env,
  };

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
  } catch (e) { /* 可能已停止 */ }
  try {
    await docker.delete(`/containers/${fullName}?force=true&v=true`);
  } catch (e) { /* 可能已删除 */ }
  return true;
}

// 查询容器状态
async function inspectContainer(name) {
  const fullName = name.startsWith(PREFIX) ? name : PREFIX + name;
  try {
    const res = await docker.get(`/containers/${fullName}/json`);
    return { name: fullName, status: res.data.State.Status, running: res.data.State.Running, id: res.data.Id };
  } catch (e) {
    return { name: fullName, status: 'not_found', running: false };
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
  } catch (e) {
    return [];
  }
}

export { createAndStart, removeContainer, inspectContainer, listManagedContainers, PREFIX };
