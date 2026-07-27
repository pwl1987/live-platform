// 测试桩：替代 ffmpeg 二进制，验证 job-runner 的 spawn/退出码/stdout/超时/环境变量注入。
const a = process.argv.slice(2);
if (a[0] === 'echo') {
  process.stdout.write('STDOUT-OK\n');
  process.stderr.write('STDERR-OK\n');
  // 不调用 process.exit(0)：让 node 自然 flush 退出，避免 pipe 下 stdout 被截断
}
if (a[0] === 'fail') {
  process.stderr.write('BOOM\n');
  process.exit(1);
}
if (a[0] === 'env') {
  process.stdout.write('LP_JOB_ID=' + (process.env.LP_JOB_ID || '') + '\n');
  process.stdout.write('LP_JOB_TYPE=' + (process.env.LP_JOB_TYPE || '') + '\n');
  // 同上，不调用 process.exit(0)
}
if (a[0] === 'sleep') {
  // 保持事件循环存活直到被超时强杀
  const ms = Number(a[1]) || 5000;
  setTimeout(() => {}, Math.min(ms, 60000));
}
