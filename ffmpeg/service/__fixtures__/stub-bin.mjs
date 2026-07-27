#!/usr/bin/env node
// FFMPEG_BIN 替身：剥离 ffmpeg 专有选项（如 -threads N），把剩余参数交给 node 作为脚本执行。
// 用于单测，避免 node 把前置 -threads 误判为自身 CLI 选项（真实 ffmpeg 不受影响）。
import { spawnSync } from 'node:child_process';

const raw = process.argv.slice(2);
const args = [];
for (let i = 0; i < raw.length; i++) {
  if (raw[i] === '-threads') {
    i++; // 跳过其取值
    continue;
  }
  args.push(raw[i]);
}

const r = spawnSync(process.execPath, args, { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
