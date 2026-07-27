#!/usr/bin/env node
// 模拟 `ffmpeg -hwaccels` 输出，供 server.handleCapabilities 单测解析。
if (process.argv.includes('-hwaccels')) {
  console.log('Hardware acceleration methods:');
  console.log('cuda');
  console.log('vaapi');
  console.log('vdpau');
}
process.exit(0);
