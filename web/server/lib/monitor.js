// 系统资源监控
// 1. 宿主机资源（CPU/内存/磁盘/网络）
// 2. 容器级资源（通过 docker stats API）
// 3. 流级统计（通过 ZLM getStatistic + getMediaList）
import os from 'os';
import fs from 'fs';
import axios from 'axios';
import * as zlm from './zlm-client.js';

const PROXY_URL = process.env.DOCKER_PROXY_URL;
if (!PROXY_URL) {
  throw new Error('[monitor] DOCKER_PROXY_URL 未配置：web 禁止直连 raw docker.sock（E-01）。');
}

// 读取 /proc/stat 计算 CPU 使用率（需要上一次采样）
let lastCpu = null;
function getCpuUsage() {
  const stat = fs.readFileSync('/proc/stat', 'utf-8').split('\n')[0].split(/\s+/).slice(1).map(Number);
  const idle = stat[3];
  const total = stat.reduce((a, b) => a + b, 0);
  let usage = 0;
  if (lastCpu) {
    const dTotal = total - lastCpu.total;
    const dIdle = idle - lastCpu.idle;
    usage = dTotal > 0 ? (1 - dIdle / dTotal) * 100 : 0;
  }
  lastCpu = { total, idle };
  return Math.min(100, Math.max(0, usage));
}

// 宿主机资源快照
export function getHostStats() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  // 磁盘
  let disk = { total: 0, used: 0, available: 0 };
  try {
    const df = fs.readFileSync('/proc/mounts', 'utf-8');
    // 简单返回根分区，用 statvfs 不如直接 spawn df；这里用近似
  } catch {}
  return {
    hostname: os.hostname(),
    uptime: os.uptime(),
    platform: `${os.type()} ${os.release()}`,
    cpu: {
      cores: os.cpus().length,
      model: os.cpus()[0]?.model || 'unknown',
      usage: getCpuUsage(),
      loadAvg: os.loadavg(),
    },
    memory: {
      total: totalMem,
      used: usedMem,
      free: freeMem,
      usage: (usedMem / totalMem) * 100,
    },
  };
}

// 经 docker-socket-proxy 的 stats API 获取容器资源
// 不用流式，用 stream=false 一次性返回
async function getContainerStats(name) {
  try {
    const res = await axios.get(`${PROXY_URL}/containers/${name}/stats?stream=false`, { timeout: 5000 });
    const d = res.data;
    // 计算 CPU%
    const cpuDelta = d.cpu_stats.cpu_usage.total_usage - d.precpu_stats.cpu_usage.total_usage;
    const sysDelta = d.cpu_stats.system_cpu_usage - d.precpu_stats.system_cpu_usage;
    const ncpus = d.cpu_stats.online_cpus || os.cpus().length;
    const cpuPct = sysDelta > 0 ? (cpuDelta / sysDelta) * ncpus * 100 : 0;
    // 内存
    const mem = d.memory_stats.usage || 0;
    const memLimit = d.memory_stats.limit || 0;
    return {
      name: d.name,
      status: d.name ? 'running' : 'unknown',
      cpuPercent: cpuPct,
      memory: mem,
      memoryLimit: memLimit,
      memoryPercent: memLimit > 0 ? (mem / memLimit) * 100 : 0,
      networkRx: d.networks?.eth0?.rx_bytes || 0,
      networkTx: d.networks?.eth0?.tx_bytes || 0,
    };
  } catch (e) {
    return { name, status: 'error', error: e.message };
  }
}

// 获取我们关心的容器资源
export async function getContainersStats() {
  const names = ['zlm', 'live-web'];
  return Promise.all(names.map(getContainerStats));
}

// 流级统计（ZLM）
export async function getStreamStats() {
  try {
    const [media, stat] = await Promise.all([
      zlm.getMediaList(),
      zlm.getStatistic(),
    ]);
    const streams = media.data || [];
    return {
      totalStreams: streams.length,
      streams: streams.map((s) => ({
        app: s.app,
        stream: s.stream,
        schema: s.schema,
        readerCount: s.readerCount,
        totalReaderCount: s.totalReaderCount,
        originType: s.originType,
        bytesSpeed: s.bytesSpeed,  // 码率 bytes/s
      })),
      statistic: stat.data || {},
    };
  } catch (e) {
    return { totalStreams: 0, streams: [], statistic: {}, error: e.message };
  }
}

// 综合仪表盘数据
export async function getDashboard() {
  const [containers, streams] = await Promise.all([
    getContainersStats(),
    getStreamStats(),
  ]);
  return {
    host: getHostStats(),
    containers,
    streams,
    timestamp: Date.now(),
  };
}
