// Story 3-1 转码命令构建单测（纯函数，不触达 docker.sock / ffmpeg / config）。
// 通过动态导入前设置隔离 CONFIG_PATH，避免模块顶层 createCrudStore 写入真实 config/，
// 保证门禁只因真实逻辑 bug 才失败（不依赖运行环境文件系统可写性）。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setDeps, __resetDeps } from '../job-dispatch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-tc-ut-'));
process.env.CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let buildTranscodeArgs, detectHwAccel, setCapabilities;
before(async () => {
  const m = await import('../transcode-manager.js');
  buildTranscodeArgs = m.buildTranscodeArgs;
  detectHwAccel = m.detectHwAccel;
  setCapabilities = m.__setCapabilities;
});

const SRC = 'rtmp://zlm:1935/live/src';
const DST = 'rtmp://zlm:1935/live/src_transcode';

test('软件编码默认命令：preset/tune=zerolatency + VBV 码率 + 智能缩放', () => {
  const args = buildTranscodeArgs({ srcUrl: SRC, dstUrl: DST });
  assert.ok(args.includes('-preset'));
  assert.equal(args[args.indexOf('-tune') + 1], 'zerolatency');
  assert.equal(args[args.indexOf('-c:v') + 1], 'libx264');
  // VBV：默认 vbitrate 1000 → maxrate 1200 / bufsize 2000
  assert.equal(args[args.indexOf('-b:v') + 1], '1000k');
  assert.equal(args[args.indexOf('-maxrate') + 1], '1200k');
  assert.equal(args[args.indexOf('-bufsize') + 1], '2000k');
  // GOP = fps(25) * gopMult(2) = 50
  assert.equal(args[args.indexOf('-g') + 1], '50');
  // 智能缩放 filter + yuv420p
  assert.ok(args.some((a) => a.includes('force_original_aspect_ratio=decrease')));
  assert.ok(args.includes('-pix_fmt') && args.includes('yuv420p'));
  assert.equal(args[args.indexOf('-f') + 1], 'flv');
});

test('CRF 模式：注入 -crf 且不带 -b:v', () => {
  const args = buildTranscodeArgs({ srcUrl: SRC, dstUrl: DST, crf: 23 });
  assert.ok(args.includes('-crf'));
  assert.equal(args[args.indexOf('-crf') + 1], '23');
  assert.ok(!args.includes('-b:v'));
  assert.ok(!args.includes('-maxrate'));
});

test('nvenc：切换编码器 + cuda 解码 + ll tune', () => {
  const args = buildTranscodeArgs({ srcUrl: SRC, dstUrl: DST, hwEncoder: 'h264_nvenc' });
  assert.equal(args[args.indexOf('-c:v') + 1], 'h264_nvenc');
  assert.equal(args[args.indexOf('-hwaccel') + 1], 'cuda');
  assert.equal(args[args.indexOf('-tune') + 1], 'll');
  assert.ok(!args.includes('-tune') || args.indexOf('-tune') === args.lastIndexOf('-tune'));
});

test('vaapi：注入 vaapi 解码设备且不含 preset/tune', () => {
  const args = buildTranscodeArgs({ srcUrl: SRC, dstUrl: DST, hwEncoder: 'h264_vaapi' });
  assert.equal(args[args.indexOf('-c:v') + 1], 'h264_vaapi');
  assert.equal(args[args.indexOf('-hwaccel') + 1], 'vaapi');
  assert.ok(args.includes('-vaapi_device'));
  assert.ok(!args.includes('-preset'));
  assert.ok(!args.includes('-tune'));
});

test('threads>0 时注入 -threads，否则不注入', () => {
  const withT = buildTranscodeArgs({ srcUrl: SRC, dstUrl: DST, threads: 4 });
  assert.equal(withT[withT.indexOf('-threads') + 1], '4');
  const noT = buildTranscodeArgs({ srcUrl: SRC, dstUrl: DST, threads: 0 });
  assert.ok(!noT.includes('-threads'));
});

test('缺少 srcUrl / dstUrl 抛错', () => {
  assert.throws(() => buildTranscodeArgs({ srcUrl: SRC }), /dstUrl/);
  assert.throws(() => buildTranscodeArgs({ dstUrl: DST }), /srcUrl/);
});

test('detectHwAccel：显式值与回退语义', async () => {
  assert.equal(await detectHwAccel('none'), null);
  assert.equal(await detectHwAccel('nvenc'), 'h264_nvenc'); // 信任显式配置
  assert.equal(await detectHwAccel('vaapi'), 'h264_vaapi');
  // auto：best-effort 探测，返回 null 或受支持的硬件编码器（不抛错）
  const auto = await detectHwAccel('auto');
  assert.ok(auto === null || auto === 'h264_nvenc' || auto === 'h264_vaapi');
});

test('detectHwAccel：auto 优先服务侧能力探测（R3）', async () => {
  const saved = process.env.FFMPEG_JOB_SUBMIT;
  process.env.FFMPEG_JOB_SUBMIT = 'true'; // 服务路径优先问服务侧能力
  try {
    setCapabilities(() => ({ hwaccels: ['cuda'] }));
    assert.equal(await detectHwAccel('auto'), 'h264_nvenc');
    setCapabilities(() => ({ hwaccels: ['vaapi'] }));
    assert.equal(await detectHwAccel('auto'), 'h264_vaapi');
    setCapabilities(() => ({ hwaccels: [] }));
    assert.equal(await detectHwAccel('auto'), null);
  } finally {
    setCapabilities(null);
    process.env.FFMPEG_JOB_SUBMIT = saved;
  }
});

let lastDispatch;
before(() => {
  __setDeps({
    dispatchJob: async (o) => {
      lastDispatch = o;
      return { id: o.name, status: 'done', stdout: '', stderr: '' };
    },
  });
});
after(() => {
  __resetDeps();
  setCapabilities?.(null);
});

test('Story 2.3 startTranscode 改派到 ffmpeg 服务（type=transcode）', async () => {
  const { startTranscode } = await import('../transcode-manager.js');
  lastDispatch = null;
  const res = await startTranscode({ id: 'tc1', sourceStream: 'src', suffix: 't', params: { srcUrl: SRC, dstUrl: DST, vbitrate: 1000, fps: 25 } });
  assert.equal(res.containerId, 'transcode-tc1');
  assert.equal(lastDispatch.type, 'transcode');
  assert.equal(lastDispatch.name, 'transcode-tc1');
  // 转码 cmd 已构建（编码方式随硬件加速探测而变化，验证 -c:v 标志即可，不绑定具体编码器）
  assert.ok(lastDispatch.cmd.includes('-c:v'), '转码 cmd 应含视频编码参数');
});

test('Story 2.3 startTranscode 带 overlays → cmd 含角标 drawtext（T9 接线）', async () => {
  const { startTranscode } = await import('../transcode-manager.js');
  lastDispatch = null;
  await startTranscode({ id: 'tc2', sourceStream: 'src', params: { srcUrl: SRC, dstUrl: DST, vbitrate: 1000, fps: 25 }, overlays: [{ type: 'badge', config: { type: 'live', text: 'LIVE' } }] });
  assert.ok(
    lastDispatch.cmd.some((c) => c.includes('drawtext') && c.includes('LIVE')),
    '转码 cmd 应承载角标 drawtext 过滤器',
  );
});
