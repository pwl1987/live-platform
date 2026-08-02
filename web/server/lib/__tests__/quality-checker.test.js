// Epic 5 深化回归单测：quality-checker 纯函数 + 历史落盘（不触达 docker/ZLM）
// 通过 before 钩子先设置隔离 CONFIG_PATH 再动态导入，确保使用临时目录。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setDeps, __resetDeps } from '../job-dispatch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-qc-ut-'));
process.env.CONFIG_PATH = dir;
// AI-4: 同时隔离 HOST_CONFIG_PATH，避免回传卷写入真实 /home/ubuntu/... 造成 EACCES 环境假红
process.env.HOST_CONFIG_PATH = dir;
// Story 2.1: 质检输出落点改为 HOST_RECORD_PATH/quality（ffmpeg 服务 /record 可写、/config 只读，R1）
process.env.HOST_RECORD_PATH = dir;
fs.mkdirSync(path.join(dir, 'runtime', 'quality'), { recursive: true });
fs.mkdirSync(path.join(dir, 'quality'), { recursive: true });

let buildReport, parseRate, getProbeUrl, appendHistory, getHistory, runQualityCheck, getReport, getQualityBundle, runQualityBatch;
before(async () => {
  const m = await import('../quality-checker.js');
  buildReport = m.buildReport;
  parseRate = m.parseRate;
  getProbeUrl = m.getProbeUrl;
  appendHistory = m.appendHistory;
  getHistory = m.getHistory;
  runQualityCheck = m.runQualityCheck;
  getReport = m.getReport;
  getQualityBundle = m.getQualityBundle;
  runQualityBatch = m.runQualityBatch;
});

const room = { id: 'r1', name: '房间1', stream: 's1', app: 'live' };
const PASS_RAW = {
  format: { format_name: 'flv', duration: '120', bit_rate: '2000000', nb_streams: 2 },
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1', avg_frame_rate: '30/1', bit_rate: '1800000', pix_fmt: 'yuv420p', profile: 'High', level: 40 },
    { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, bit_rate: '128000' },
  ],
};
const WARN_RAW = {
  format: { format_name: 'flv', duration: '60', bit_rate: '800000', nb_streams: 2 },
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 640, height: 360, r_frame_rate: '25/1', avg_frame_rate: '25/1', bit_rate: '400000', pix_fmt: 'yuv420p' },
    { codec_type: 'audio', codec_name: 'aac', sample_rate: '44100', channels: 2, bit_rate: '96000' },
  ],
};
const FAIL_RAW = { error: { string: 'Connection refused' } };

test('E5: buildReport 全通过场景 → overall=pass, score=100', () => {
  const r = buildReport(room, 'rtmp://zlm:1935/live/s1', PASS_RAW, 'ok');
  assert.equal(r.overall, 'pass');
  assert.equal(r.score, 100);
  assert.equal(r.checks.length, 5);
  assert.ok(r.checks.every((c) => c.status === 'pass'));
});

test('E5: buildReport 低分辨率告警 → overall=warn, score=85', () => {
  const r = buildReport(room, 'x', WARN_RAW, 'ok');
  const video = r.checks.find((c) => c.key === 'video');
  assert.equal(video.status, 'warn');
  assert.equal(r.overall, 'warn');
  assert.equal(r.score, 85);
});

test('E5: buildReport 无流失败 → overall=fail, score=0', () => {
  const r = buildReport(room, 'x', FAIL_RAW, 'ok');
  assert.equal(r.checks.find((c) => c.key === 'stream').status, 'fail');
  assert.equal(r.overall, 'fail');
  assert.equal(r.score, 0);
});

test('E5: parseRate 分数帧率解析', () => {
  assert.ok(Math.abs(parseRate('30000/1001') - 29.97) < 0.02);
  assert.equal(parseRate('25/1'), 25);
  assert.equal(parseRate('30'), 30);
});

test('E5: getProbeUrl 默认 1935 / 指定端口', () => {
  assert.equal(getProbeUrl(room), 'rtmp://zlm:1935/live/s1');
  const saved = process.env.ZLM_RTMP_PORT;
  process.env.ZLM_RTMP_PORT = '1939';
  assert.equal(getProbeUrl(room), 'rtmp://zlm:1939/live/s1');
  if (saved === undefined) delete process.env.ZLM_RTMP_PORT; else process.env.ZLM_RTMP_PORT = saved;
});

test('E5: appendHistory/getHistory 落盘与上限 50', () => {
  assert.deepEqual(getHistory('r1'), []);
  for (let i = 1; i <= 55; i += 1) appendHistory('r1', { checkedAt: `t${i}`, overall: 'pass', score: i });
  const h = getHistory('r1');
  assert.equal(h.length, 50, '历史应被裁剪到最近 50 条');
  assert.equal(h[h.length - 1].score, 55, '仅保留最近窗口');
});

// ===== AI-4: ffprobe 集成测试（端到端，依赖注入 runOnceImpl 替代真实 docker）=====
// 用独立 room id 避免与上方纯函数测试的历史数据相互污染。
const iroom = { id: 'r-int', name: '集成房', stream: 's-int', app: 'live' };

// 注入的 runOnce 模拟「ffmpeg 容器内 ffprobe 把 JSON 结果写入宿主回传卷」的行为
function makeRunOnce(mode) {
  let lastCmd = '';
  return {
    get lastCmd() { return lastCmd; },
    impl: async ({ name, cmd }) => {
      lastCmd = cmd;
      if (mode === 'throw') throw new Error('ffmpeg service unavailable');
      const hostDir = path.join(process.env.HOST_RECORD_PATH || dir, 'quality');
      fs.mkdirSync(hostDir, { recursive: true });
      fs.writeFileSync(path.join(hostDir, `${name}.json`), JSON.stringify(PASS_RAW));
      return { status: 'exited' };
    },
  };
}

test('E5-int: runQualityCheck 正常路径 → ffprobe 命令构造、输出解析、落盘、历史追加', async () => {
  const stub = makeRunOnce('ok');
  const report = await runQualityCheck(iroom, () => {}, { runOnceImpl: stub.impl });
  assert.equal(report.overall, 'pass', 'mock ffprobe 正常应输出 pass');
  assert.equal(report.execStatus, 'ok');
  assert.ok(stub.lastCmd.includes('ffprobe'), '构造的命令应包含 ffprobe');
  assert.ok(stub.lastCmd.includes(iroom.stream), '命令应包含探测流地址');
  const saved = getReport(iroom.id);
  assert.ok(saved && saved.overall === 'pass', '报告应落盘');
  assert.equal(getHistory(iroom.id).length, 1, '应追加一条历史');
});

test('E5-int: runQualityCheck runOnce 抛错 → execStatus=error 降级且仍落盘', async () => {
  const stub = makeRunOnce('throw');
  const report = await runQualityCheck(iroom, () => {}, { runOnceImpl: stub.impl });
  assert.equal(report.execStatus, 'error', 'ffmpeg 服务不可用时应为 error 降级');
  assert.ok(getReport(iroom.id), '降级路径仍应落盘报告');
});

// ===== 补充覆盖：buildReport 各告警分支 / getQualityBundle / parseRate 非字符串分支 =====
const VIDEO_ONLY = {
  format: { format_name: 'flv', duration: '120', bit_rate: '2000000', nb_streams: 1 },
  streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1', avg_frame_rate: '30/1', bit_rate: '1800000', pix_fmt: 'yuv420p' }],
};
const AUDIO_ONLY = {
  format: { format_name: 'flv', duration: '120', bit_rate: '2000000', nb_streams: 1 },
  streams: [{ codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, bit_rate: '128000' }],
};
const SHORT_DUR = {
  format: { format_name: 'flv', duration: '0.4', bit_rate: '2000000', nb_streams: 2 },
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1', avg_frame_rate: '30/1', bit_rate: '1800000', pix_fmt: 'yuv420p' },
    { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, bit_rate: '128000' },
  ],
};
const FRAME_MISMATCH = {
  format: { format_name: 'flv', duration: '120', bit_rate: '2000000', nb_streams: 2 },
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1', avg_frame_rate: '25/1', bit_rate: '1800000', pix_fmt: 'yuv420p' },
    { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, bit_rate: '128000' },
  ],
};
const NO_BITRATE = {
  format: { format_name: 'flv', duration: '120', nb_streams: 2 },
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1', avg_frame_rate: '30/1', bit_rate: '1800000', pix_fmt: 'yuv420p' },
    { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, bit_rate: '128000' },
  ],
};

test('E5: buildReport 纯视频（无音频）→ 音频告警', () => {
  const r = buildReport(room, 'x', VIDEO_ONLY, 'ok');
  assert.equal(r.checks.find((c) => c.key === 'audio').status, 'warn');
});

test('E5: buildReport 纯音频（无视频）→ 视频告警', () => {
  const r = buildReport(room, 'x', AUDIO_ONLY, 'ok');
  assert.equal(r.checks.find((c) => c.key === 'video').status, 'warn');
});

test('E5: buildReport 时长<1s → 探针告警', () => {
  const r = buildReport(room, 'x', SHORT_DUR, 'ok');
  assert.equal(r.checks.find((c) => c.key === 'probe').status, 'warn');
});

test('E5: buildReport 帧率不稳定 → 探针告警', () => {
  const r = buildReport(room, 'x', FRAME_MISMATCH, 'ok');
  assert.equal(r.checks.find((c) => c.key === 'probe').status, 'warn');
});

test('E5: buildReport 缺总码率 → 探针告警', () => {
  const r = buildReport(room, 'x', NO_BITRATE, 'ok');
  assert.equal(r.checks.find((c) => c.key === 'probe').status, 'warn');
});

test('E5: parseRate 非字符串/空输入回退 0', () => {
  assert.equal(parseRate(null), 0);
  assert.equal(parseRate(undefined), 0);
  assert.equal(parseRate(0), 0);
  assert.equal(parseRate(''), 0);
});

test('E5: getReport 缺失房间返回 null', () => {
  assert.equal(getReport('no-such-room'), null);
});

test('E5: getQualityBundle 返回 report + history', async () => {
  const stub = makeRunOnce('ok');
  await runQualityCheck(iroom, () => {}, { runOnceImpl: stub.impl });
  const bundle = getQualityBundle(iroom.id);
  assert.ok(bundle.report && bundle.report.overall === 'pass');
  assert.ok(Array.isArray(bundle.history));
});

// ===== 补充覆盖：runQualityBatch 并发巡检（注入 dispatchJob 桩，使内部默认 runOnceImpl 可单测）=====
test('E5-batch: runQualityBatch 并发巡检汇总', async () => {
  __setDeps({
    dispatchJob: async () => ({ id: 'mock', status: 'done' }),
    queryJobStatus: async () => 'done',
  });
  try {
    const rooms = [
      { id: 'b1', name: '批1', stream: 's1', app: 'live' },
      { id: 'b2', name: '批2', stream: 's2', app: 'live' },
      { id: 'b3', name: '批3', stream: 's3', app: 'live' },
    ];
    const events = [];
    const { total, results, summary } = await runQualityBatch(rooms, {
      concurrency: 2,
      onProgress: (e) => events.push(e),
    });
    assert.equal(total, 3);
    assert.equal(results.length, 3);
    assert.equal(summary.pass + summary.warn + summary.fail, 3);
    assert.ok(events.some((e) => e.stage === 'batch'));
  } finally {
    __resetDeps();
  }
});
