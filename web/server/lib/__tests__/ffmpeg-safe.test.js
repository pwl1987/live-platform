// Story 1-2 安全单测（P1）：固化 escapeFilterText / validateStreamUrl / validateRoomStreamName 的绕过用例
// 运行：node --test web/server/lib/__tests__/ffmpeg-safe.test.js
// 依赖：Node 24 内置 node:test / node:assert（无需额外依赖）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeFilterText,
  validateStreamUrl,
  validateRoomStreamName,
  validateCustomArgs,
  safeProbeStream,
  runChild,
} from '../ffmpeg-safe.js';

// 属性校验：转义后，每个 ' 或 : 必须紧邻前置反斜杠（即已被转义）
function assertEscaped(s) {
  for (let i = 0; i < s.length; i++) {
    if ((s[i] === "'" || s[i] === ':') && s[i - 1] !== '\\') {
      throw new Error(`存在未转义特殊字符 @${i}: ${JSON.stringify(s)}`);
    }
  }
}

// ---------- escapeFilterText：单次正则回调，覆盖嵌套边界 ----------
test('escapeFilterText 转义反斜杠/单引号/冒号（单字符）', () => {
  assert.equal(escapeFilterText("a'b:c\\d"), "a\\'b\\:c\\\\d");
  assert.equal(escapeFilterText("'"), "\\'");
  assert.equal(escapeFilterText(":"), "\\:");
  assert.equal(escapeFilterText("\\"), "\\\\");
});

test('escapeFilterText 覆盖评审建议组合字符', () => {
  // 重点组合：' " \ : ; ` 嵌套
  const payload = `'"\\:;\\\`rm -rf /`;
  const out = escapeFilterText(payload);
  // ' 与 : 必须全部转义；反斜杠自身被转义；双引号/分号/反引号虽非 ffmpeg 元字符但不破坏结构
  assertEscaped(out);
});

test('escapeFilterText 长度上限截断（默认 256）', () => {
  const long = 'x'.repeat(500);
  assert.equal(escapeFilterText(long).length, 256);
  assert.equal(escapeFilterText(long, 10).length, 10);
});

test('escapeFilterText 空值/非字符串安全', () => {
  assert.equal(escapeFilterText(null), '');
  assert.equal(escapeFilterText(undefined), '');
  assert.equal(escapeFilterText(123), '123');
});

// ---------- validateStreamUrl：协议白名单 + 元字符黑名单 + 本地文件协议 + 长度/控制字符 ----------
const REJECT_URLS = [
  '; rm -rf / #',
  'http://x/$(id)',
  'rtmp://h/`whoami`',
  'file:///etc/passwd',
  'pipe://ls',
  'pipe:cat /etc/passwd',          // FFmpeg pipe 协议读本地命令输出
  'concat:/etc/passwd|/etc/shadow', // FFmpeg concat 协议读本地文件列表
  'crypto://x',
  'tls://1.2.3.4:9000',
  'data:text/plain,hello',
  'http://h\nrm',                   // 换行
  'http://h\rrm',                   // 回车
  'http://h\x00x',                  // NUL 控制字符
  `'";rm -rf /`,                   // 引号嵌套
  'http://' + 'a'.repeat(3000),     // 超长（>2048）
];
for (const u of REJECT_URLS) {
  test(`validateStreamUrl 拒绝注入载荷: ${JSON.stringify(u)}`, () => {
    assert.throws(() => validateStreamUrl(u));
  });
}

const ACCEPT_URLS = [
  'rtmp://127.0.0.1:1935/live/stream',
  'rtsp://example.com/cam',
  'https://cdn.example.com/v.m3u8',
  'srt://1.2.3.4:9000',
  'udp://@239.0.0.1:1234',
];
for (const u of ACCEPT_URLS) {
  test(`validateStreamUrl 接受合法流地址: ${u}`, () => {
    assert.equal(validateStreamUrl(u), u);
  });
}

test('validateStreamUrl 空值拒绝', () => {
  assert.throws(() => validateStreamUrl(''));
  assert.throws(() => validateStreamUrl('   '));
  assert.throws(() => validateStreamUrl(null));
});

test('validateStreamUrl 拒绝时不泄露原始 URL/黑名单规则', () => {
  // 防信息探测：对外错误必须是通用文案，不暴露 payload 也不暴露规则细节
  for (const u of ['; rm -rf / #', 'concat:/etc/passwd', 'http://h\x00x']) {
    try { validateStreamUrl(u); assert.fail('应拒绝: ' + JSON.stringify(u)); }
    catch (e) {
      assert.equal(e.message, '无效的流媒体地址');
      assert.ok(!e.message.includes('rm -rf'));
      assert.ok(!e.message.includes('非法字符'));
    }
  }
});

// ---------- validateRoomStreamName：白名单（天然拦截 . / $ ; 等 docker 名称逃逸）----------
test('validateRoomStreamName 接受字母数字_-', () => {
  assert.equal(validateRoomStreamName('room_1-A'), 'room_1-A');
});
test('validateRoomStreamName 拒绝非法字符与超长', () => {
  assert.throws(() => validateRoomStreamName('room; rm'));
  assert.throws(() => validateRoomStreamName('../escape'));
  assert.throws(() => validateRoomStreamName('a.b/c')); // 含 . 与 / 应被拒
  assert.throws(() => validateRoomStreamName('a'.repeat(65)));
});

// ---------- validateCustomArgs（B2）：阻断转码自定义参数的本地文件读取面 ----------
// 拒绝：ffmpeg 危险元协议（file:/pipe:/concat: 等）+ 控制字符。
// 注意：参数值形态（slower/2000k/scale=640:-2）均为 ffmpeg 合法语法，且 execFile 数组
// 已天然隔离 shell 注入，故不建模"裸值=命令"伪威胁（红队铁律）。
const REJECT_ARGS = [
  '-i file:/etc/passwd',              // 探测本地文件
  'pipe:cat /etc/shadow',             // pipe 协议读命令输出
  'concat:/etc/passwd|/etc/shadow',   // concat 协议读本地文件列表
  'subfile:///etc/hostname',          // subfile 协议
  'crypto://x', 'tls://1.2.3.4', 'data:text/plain,hi', 'fd://3', 'tftp://h',
  'a\0b',                             // NUL 控制字符（单 token 内未被 \s 分解，应被拦）
];
for (const a of REJECT_ARGS) {
  test(`validateCustomArgs 拒绝危险/非法参数: ${JSON.stringify(a)}`, () => {
    assert.throws(() => validateCustomArgs(a));
  });
}

test('validateCustomArgs 接受合法编码/滤镜参数（含裸值形态）', () => {
  // 保留高级用户自由参数能力（纯编码参数不受影响）
  assert.deepEqual(
    validateCustomArgs('-preset slower -b:v 2000k -vf scale=640:-2'),
    ['-preset', 'slower', '-b:v', '2000k', '-vf', 'scale=640:-2'],
  );
});

test('validateCustomArgs 接受字面命令串（execFile 数组隔离，非伪威胁）', () => {
  // 'rm -rf /' 作为 ffmpeg 参数是字面量，底层 execFile 数组不会触发 shell 执行
  assert.deepEqual(validateCustomArgs('rm -rf /'), ['rm', '-rf', '/']);
});

test('validateCustomArgs 空值/空白返回空数组', () => {
  assert.deepEqual(validateCustomArgs(null), []);
  assert.deepEqual(validateCustomArgs('   '), []);
  assert.deepEqual(validateCustomArgs(''), []);
});

test('validateCustomArgs 拒绝超长（>64 参数）', () => {
  const many = Array.from({ length: 65 }, (_, i) => `-x${i}`).join(' ');
  assert.throws(() => validateCustomArgs(many));
});

test('validateCustomArgs 拒绝时不泄露原始 payload/规则细节', () => {
  for (const a of ['-i file:/etc/passwd', 'a\0b']) {
    try { validateCustomArgs(a); assert.fail('应拒绝: ' + JSON.stringify(a)); }
    catch (e) {
      assert.ok(!e.message.includes('/etc/passwd'), '不应泄露路径');
      assert.equal(e.message, '无效的转码自定义参数');
    }
  }
});

// ---------- 集成：safeProbeStream 对恶意 URL 走校验拦截（不触达 shell）----------
test('safeProbeStream 注入载荷在 URL 校验层即被拒绝', async () => {
  await assert.rejects(() => safeProbeStream('; rm -rf / #'));
});

// ---------- runChild：数组传参，恶意 argv 仅作字面量，不触发命令执行 ----------
test('runChild 数组参数下 ; rm -rf / 仅作字面量（不执行命令）', async () => {
  // 用 echo 验证：数组元素不会被 shell 解析
  const { stdout } = await runChild('echo', ['hello; rm -rf /'], { timeout: 3000 });
  assert.ok(stdout.includes('; rm -rf /'), '恶意串应作为 echo 的字面参数原样输出');
});

test('runChild 超时强杀', async () => {
  await assert.rejects(() => runChild('sleep', ['10'], { timeout: 500 }), /执行失败/);
});

test('runChild 进程失败对外消息脱敏（不泄露路径）', async () => {
  // false 命令触发失败，验证抛出错误不含原始路径/版本探测
  let err;
  try { await runChild('this_cmd_does_not_exist_xyz', [], { timeout: 2000 }); }
  catch (e) { err = e; }
  assert.ok(err, '应抛出错误');
  assert.ok(err.message.includes('执行失败'));
  assert.ok(!err.message.includes('/app/') && !err.message.includes('/home/'));
  assert.ok('stderr' in err && 'code' in err, '错误对象保留完整 stdout/stderr/code 字段供服务端审计');
});
