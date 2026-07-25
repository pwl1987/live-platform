// Story 3-1 转码命令构建单测（纯函数，不触达 docker.sock / ffmpeg / config）。
// 通过动态导入前设置隔离 CONFIG_PATH，避免模块顶层 createCrudStore 写入真实 config/，
// 保证门禁只因真实逻辑 bug 才失败（不依赖运行环境文件系统可写性）。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-tc-ut-'));
process.env.CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let buildTranscodeArgs, detectHwAccel;
before(async () => {
  const m = await import('../transcode-manager.js');
  buildTranscodeArgs = m.buildTranscodeArgs;
  detectHwAccel = m.detectHwAccel;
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
