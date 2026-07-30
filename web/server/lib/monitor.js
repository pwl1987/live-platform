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

// 读取 /proc/stat 计算 CPU 使用率（需要上一次采样）；异步化 + 1s 缓存避免热路径同步 IO
let lastCpu = null;
let cpuCache = { at: 0, value: 0 };
async function getCpuUsage() {
  const now = Date.now();
  if (now - cpuCache.at < 1000 && lastCpu) return cpuCache.value;
  try {
    const stat = (await fs.promises.readFile('/proc/stat', 'utf-8'))
      .split('\n')[0]
      .split(/\s+/)
      .slice(1)
      .map(Number);
    const idle = stat[3];
    const total = stat.reduce((a, b) => a + b, 0);
    let usage = 0;
    if (lastCpu) {
      const dTotal = total - lastCpu.total;
      const dIdle = idle - lastCpu.idle;
      usage = dTotal > 0 ? (1 - dIdle / dTotal) * 100 : 0;
    }
    lastCpu = { total, idle };
    usage = Math.min(100, Math.max(0, usage));
    cpuCache = { at: now, value: usage };
    return usage;
  } catch {
    // 非 Linux 平台（如 macOS 开发机 / 非 Linux CI）无 /proc/stat，返回 0 而非抛出，
    // 避免向上冒泡导致 getHostStats → getDashboard 整体 500
    return 0;
  }
}

// 宿主机资源快照
export async function getHostStats() {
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
      usage: await getCpuUsage(),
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

    // 按 app/stream 分组：ZLM getMediaList 每条是单 schema 副本，按需协议(WebRTC/SRT)默认不在列表
    const byStream = new Map();
    for (const s of raw) {
      const k = `${s.app || 'live'}/${s.stream}`;
      if (!byStream.has(k)) byStream.set(k, []);
      byStream.get(k).push(s);
    }

    const streams = [];
    // 按需拉流协议：ZLM 默认不生成 schema 条目，但地址始终可用，这里派生出拉流地址行
    const DERIVED_SCHEMAS = ['srt', 'webrtc'];
    for (const [k, items] of byStream) {
      const sample = items[0];
      const app = sample.app || 'live';
      const stream = sample.stream;
      const d = detailCache.get(k) || {};
      let pull = {};
      try { pull = generateUrls(app, stream).play; } catch { pull = {}; }
      const baseBytesSpeed = sample.bytesSpeed ?? 0;  // 源流码率，派生行展示用
      const existing = new Set(items.map((s) => s.schema));

      for (const s of items) {
        streams.push({
          app, stream, schema: s.schema,
          readerCount: s.readerCount,
          totalReaderCount: s.totalReaderCount,
          originType: s.originType,
          bytesSpeed: s.bytesSpeed,  // 码率 bytes/s（该协议视图实时）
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
        });
      }
      // 注入 WebRTC / SRT 拉流地址行（derived=true，带宽统计时跳过以免重复计入）
      for (const sch of DERIVED_SCHEMAS) {
        if (existing.has(sch)) continue;
        streams.push({
          app, stream, schema: sch,
          readerCount: 0,
          totalReaderCount: 0,
          originType: sample.originType,
          bytesSpeed: baseBytesSpeed,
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
          derived: true,
        });
      }
    }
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
    host: await getHostStats(),
    containers,
    streams,
    timestamp: Date.now(),
  };
}
