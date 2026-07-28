// 系统资源监控
// 1. 宿主机资源（CPU/内存/磁盘/网络）
// 2. ffmpeg 服务资源（经 ffmpeg-client.checkFfmpegService，绝不直连 docker.sock，AD-7 / NFR-SEC-01）
// 3. 流级统计（通过 ZLM getStatistic + getMediaList）
import os from 'os';
import fs from 'fs';
import * as zlm from './zlm-client.js';
import { checkFfmpegService } from './ffmpeg-client.js';
import { listActiveJobs } from './job-dispatch.js';
import { getStreamDetail } from './stream-info.js';
import { generateUrls } from './url-generator.js';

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

// ffmpeg 服务健康 + 活跃 job（替代原 docker-socket-proxy 容器级 stats，Story 2.1）
// 不直连 docker.sock；ffmpeg 服务不可用时 status=error（fail-fast 由 checkFfmpegService 返回）。
export async function getContainersStats() {
  const ffmpeg = await checkFfmpegService();
  const services = [{
    name: 'ffmpeg-service',
    status: ffmpeg.ok ? 'running' : 'error',
    type: 'service',
    error: ffmpeg.ok ? '' : (ffmpeg.error || 'unreachable'),
  }];
  const jobs = listActiveJobs().map((j) => ({
    name: j.id,
    status: j.status || 'running',
    type: j.type || 'unknown',
    error: '',
  }));
  return [...services, ...jobs];
}

// 流级统计（ZLM）
export async function getStreamStats() {
  try {
    const [media, stat] = await Promise.all([
      zlm.getMediaList(),
      zlm.getStatistic(),
    ]);
    const raw = media.data || [];

    // 按 app/stream 去重，逐路调 getStreamDetail 拿编码/帧率/在线协议（getMediaList 每条是单 schema 副本）
    const keys = new Set();
    const detailCache = new Map();
    await Promise.all(raw.map(async (s) => {
      const k = `${s.app || 'live'}/${s.stream}`;
      if (keys.has(k)) return;
      keys.add(k);
      try {
        detailCache.set(k, await getStreamDetail(s.app || 'live', s.stream));
      } catch {
        detailCache.set(k, {});
      }
    }));

    const streams = raw.map((s) => {
      const k = `${s.app || 'live'}/${s.stream}`;
      const d = detailCache.get(k) || {};
      let pull = {};
      try { pull = generateUrls(s.app || 'live', s.stream).play; } catch { pull = {}; }
      return {
        app: s.app,
        stream: s.stream,
        schema: s.schema,
        readerCount: s.readerCount,
        totalReaderCount: s.totalReaderCount,
        originType: s.originType,
        bytesSpeed: s.bytesSpeed,  // 码率 bytes/s（总）
        // 逐流 enrich：编码/帧率/分辨率/在线协议/拉流地址
        online: d.online ?? null,
        schemas: d.schemas ?? null,
        videoCodec: d.videoCodec ?? null,
        audioCodec: d.audioCodec ?? null,
        fps: d.fps ?? null,
        width: d.width ?? null,
        height: d.height ?? null,
        audioSampleRate: d.audioSampleRate ?? null,
        audioChannels: d.audioChannels ?? null,
        videoBitrate: d.videoBitrate ?? null,
        audioBitrate: d.audioBitrate ?? null,
        pull,
      };
    });
    return {
      totalStreams: streams.length,
      streams,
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
