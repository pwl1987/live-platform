// Story 3-1 转码命令构建单测（纯函数，不触达 docker.sock / ffmpeg / config）。
// 通过动态导入前设置隔离 CONFIG_PATH，避免模块顶层 createCrudStore 写入真实 config/，
// 保证门禁只因真实逻辑 bug 才失败（不依赖运行环境文件系统可写性）。
import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setDeps, __resetDeps } from '../job-dispatch.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-tc-ut-'));
process.env.CONFIG_PATH = dir;
process.env.STORE_DRIVER = 'json';

let buildTranscodeArgs, detectHwAccel, setCapabilities, transcodes;
before(async () => {
  const m = await import('../transcode-manager.js');
  buildTranscodeArgs = m.buildTranscodeArgs;
  detectHwAccel = m.detectHwAccel;
  setCapabilities = m.__setCapabilities;
  transcodes = m.transcodes;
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
  try {
    setCapabilities(() => ({ hwaccels: ['cuda'] }));
    assert.equal(await detectHwAccel('auto'), 'h264_nvenc');
    setCapabilities(() => ({ hwaccels: ['vaapi'] }));
    assert.equal(await detectHwAccel('auto'), 'h264_vaapi');
    setCapabilities(() => ({ hwaccels: [] }));
    assert.equal(await detectHwAccel('auto'), null);
  } finally {
    setCapabilities(null);
  }
});

let lastDispatch, lastCancel;
before(() => {
  __setDeps({
    dispatchJob: async (o) => {
      lastDispatch = o;
      return { id: o.name, status: 'done', stdout: '', stderr: '' };
    },
    cancelJobDispatch: async (id) => { lastCancel = id; },
    queryJobStatus: async (id) => ({ id, state: 'running' }),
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

beforeEach(() => {
  transcodes.list().forEach((t) => transcodes.remove(t.id));
  lastDispatch = null;
  lastCancel = null;
});

test('transcodes.add 正常写入任务', () => {
  const t = transcodes.add({ name: 'tcA', sourceStream: 'src' });
  assert.equal(t.active, false);
  assert.ok(t.id);
});

test('transcodes.add 缺少 sourceStream 抛错', () => {
  assert.throws(() => transcodes.add({ name: 'x' }), /必须指定源流名/);
});

test('transcodes.list/get/update 基础 CRUD', () => {
  const t = transcodes.add({ name: 'c', sourceStream: 'src' });
  assert.equal(transcodes.list().length, 1);
  assert.equal(transcodes.get(t.id).id, t.id);
  transcodes.update(t.id, { remark: 'r' });
  assert.equal(transcodes.get(t.id).remark, 'r');
});

test('transcodes.get 不存在返回 undefined', () => {
  assert.equal(transcodes.get('nope'), undefined);
});

test('transcodes.start 激活并派发 transcode job', async () => {
  const t = transcodes.add({ name: 's', sourceStream: 'src' });
  const r = await transcodes.start(t.id);
  assert.equal(r.active, true);
  assert.equal(lastDispatch.name, `transcode-${t.id}`);
});

test('transcodes.start 不存在抛错', async () => {
  await assert.rejects(() => transcodes.start('nope'), /转码任务不存在/);
});

test('transcodes.start 重复启动不重复派发', async () => {
  const t = transcodes.add({ name: 's2', sourceStream: 'src' });
  await transcodes.start(t.id);
  lastDispatch = null;
  await transcodes.start(t.id);
  assert.equal(lastDispatch, null, '已激活不应再次派发');
});

test('transcodes.stop 停止并取消 job', async () => {
  const t = transcodes.add({ name: 'st', sourceStream: 'src' });
  await transcodes.start(t.id);
  lastCancel = null;
  const r = await transcodes.stop(t.id);
  assert.equal(r.active, false);
  assert.equal(r.containerId, null);
  assert.equal(lastCancel, `transcode-${t.id}`);
});

test('transcodes.stop 未激活直接返回', async () => {
  const t = transcodes.add({ name: 'st2', sourceStream: 'src' });
  const r = await transcodes.stop(t.id);
  assert.equal(r.active, false);
  assert.equal(lastCancel, null);
});

test('transcodes.status 查询 job 状态', async () => {
  const t = transcodes.add({ name: 'q', sourceStream: 'src' });
  const st = await transcodes.status(t.id);
  assert.equal(st.state, 'running');
});

test('transcodes.remove 未激活直接删除', async () => {
  const t = transcodes.add({ name: 'rm', sourceStream: 'src' });
  lastCancel = null;
  const ok = await transcodes.remove(t.id);
  assert.equal(ok, true);
  assert.equal(transcodes.get(t.id), undefined);
  assert.equal(lastCancel, null, '未激活删除不应取消 job');
});

test('transcodes.remove 激活时取消 job 后删除', async () => {
  const t = transcodes.add({ name: 'rm2', sourceStream: 'src' });
  await transcodes.start(t.id);
  lastCancel = null;
  await transcodes.remove(t.id);
  assert.equal(lastCancel, `transcode-${t.id}`);
  assert.equal(transcodes.get(t.id), undefined);
});
