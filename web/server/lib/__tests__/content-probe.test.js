// Story 3.3 (FR-11)：content-probe 纯函数 + runChild 桩
// 6-1 隔离：before 设临时 CONFIG_PATH；runChild 经 __setRunChild 桩，零真实 ffmpeg 进程。
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let detectContentAnomaly, buildContentProbeArgs, parseDetectOutput, __setRunChild, __resetRunChild;
let tmp;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-cp-'));
  process.env.CONFIG_PATH = tmp;
  process.env.HOST_CONFIG_PATH = tmp;
  ({ detectContentAnomaly, buildContentProbeArgs, parseDetectOutput, __setRunChild, __resetRunChild } =
    await import('../content-probe.js'));
});

after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

afterEach(() => { __resetRunChild(); });

describe('buildContentProbeArgs（AD-11 参数数组，无 shell）', () => {
  test('构造 blackdetect/silencedetect/freezedetect 参数数组', () => {
    const args = buildContentProbeArgs('rtmp://z/x', { durationMs: 3000 });
    assert.equal(args[0], '-i');
    assert.equal(args[1], 'rtmp://z/x');
    assert.equal(args[2], '-t');
    assert.ok(args.includes('-vf'));
    assert.ok(args.some((a) => a.includes('blackdetect') && a.includes('freezedetect')));
    assert.ok(args.some((a) => a.includes('silencedetect')));
    assert.ok(args.includes('-f') && args.includes('null'));
  });
});

describe('parseDetectOutput', () => {
  test('解析 blackout/silence/freeze 并汇总 reasons', () => {
    const out = parseDetectOutput(
      '[blackdetect] black_start:1.0 black_duration:2.5\n' +
      '[silencedetect] silence_start:0.0 silence_duration:1.2\n' +
      '[freezedetect] freeze_start:0.0 freeze_duration:3.0'
    );
    assert.equal(out.blackout, true);
    assert.equal(out.silence, true);
    assert.equal(out.freeze, true);
    assert.ok(out.reasons.some((r) => r.startsWith('blackout')));
    assert.ok(out.reasons.some((r) => r.startsWith('silence')));
    assert.ok(out.reasons.some((r) => r.startsWith('freeze')));
    assert.equal(out.durations.black, 2.5);
    assert.equal(out.durations.silence, 1.2);
    assert.equal(out.durations.freeze, 3.0);
  });
  test('正常内容无异常', () => {
    const out = parseDetectOutput('');
    assert.equal(out.blackout, false);
    assert.equal(out.silence, false);
    assert.equal(out.freeze, false);
    assert.equal(out.reasons.length, 0);
  });
});

describe('detectContentAnomaly 经 ffmpeg-safe.runChild（AD-14）', () => {
  test('检测到黑场 → 返回 reasons 含 blackout，且调用 ffmpeg', async () => {
    let called = null;
    __setRunChild(async (cmd, args, opts) => { called = { cmd, args, opts }; return { stdout: '', stderr: '[blackdetect] black_start:0 black_duration:2.0' }; });
    const r = await detectContentAnomaly('rtmp://z/x', { durationMs: 1000 });
    assert.equal(called.cmd, 'ffmpeg');
    assert.ok(r.reasons.some((x) => x.startsWith('blackout')));
  });
  test('探测失败（runChild 抛错）向上抛出，由调用方保守处理（FR-11.5）', async () => {
    __setRunChild(async () => { throw new Error('ffmpeg died'); });
    await assert.rejects(() => detectContentAnomaly('rtmp://z/x', { durationMs: 1000 }));
  });
});
