// 假直播管理 - ffmpeg concat demuxer 文件播放列表轮播
// 用 ffmpeg 把本地视频/图片文件按播放列表顺序循环推流到 ZLM
import { createCrudStore, writeJSON, readJSON, ensureStore } from './store.js';
import fs from 'fs';
import path from 'path';
import { createAndStart, removeContainer, inspectContainer } from './docker-orchestrator.js';

const store = createCrudStore('playlists.json', []);
// list.txt 写到 config/playlists（web 容器内 = /app/config/playlists，对应宿主机 config/playlists）
const LIST_DIR = process.env.CONFIG_PATH ? path.join(process.env.CONFIG_PATH, 'playlists') : '/tmp/lp-lists';
if (!fs.existsSync(LIST_DIR)) fs.mkdirSync(LIST_DIR, { recursive: true });
// ffmpeg 容器内挂载的 /config/playlists（宿主机 config 目录挂载进去）
const CONTAINER_LIST_DIR = '/config/playlists';

// 生成 concat demuxer 的 list.txt
function buildListFile(channel) {
  const lines = channel.items.map((item) => {
    if (item.type === 'image') {
      // 图片：concat demuxer 需要 duration + 重复行
      return `file '${item.path.replace(/'/g, "'\\''")}'\nduration ${item.duration || 5}`;
    }
    return `file '${item.path.replace(/'/g, "'\\''")}'`;
  });
  // concat demuxer 要求最后一项再重复一次 file 行（否则最后一帧丢失）
  if (channel.items.length > 0) {
    const last = channel.items[channel.items.length - 1];
    lines.push(`file '${last.path.replace(/'/g, "'\\''")}'`);
  }
  return lines.join('\n');
}

// 启动假直播
async function startPlaylist(channel) {
  const containerName = `playlist-${channel.id}`;
  // 写 list.txt
  const listFile = path.join(LIST_DIR, `${channel.id}.txt`);
  fs.writeFileSync(listFile, buildListFile(channel));

  // 检查是否有图片项（需要重编码，不能 -c copy）
  const hasImage = channel.items.some((i) => i.type === 'image');

  // ffmpeg 命令：concat demuxer 循环推流
  // 纯视频文件用 -c copy；含图片用重编码
  const rtmpUrl = `rtmp://zlm:1935/${channel.app || 'live'}/${channel.stream}`;
  let cmd;
  if (hasImage) {
    cmd = [
      '-re', '-f', 'concat', '-safe', '0', '-stream_loop', '-1',
      '-i', `${CONTAINER_LIST_DIR}/${channel.id}.txt`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-g', '50',
      '-c:a', 'aac', '-f', 'flv', rtmpUrl,
    ];
  } else {
    cmd = [
      '-re', '-f', 'concat', '-safe', '0', '-stream_loop', '-1',
      '-i', `${CONTAINER_LIST_DIR}/${channel.id}.txt`,
      '-c', 'copy', '-f', 'flv', rtmpUrl,
    ];
  }

  // 注意：config 目录已在 docker-orchestrator 默认挂载（/config），无需额外 mounts
  const result = await createAndStart({
    name: containerName,
    cmd,
  });
  return { containerId: result.id, containerName: result.name };
}

export const playlists = {
  list: () => store.list(),
  get: (id) => store.get(id),
  add: ({ name, app = 'live', stream, items = [], remark = '' } = {}) => {
    if (!stream) stream = `ch_${Date.now().toString(36)}`;
    return store.add({ name: name || stream, app, stream, items, remark, active: false, containerId: null });
  },
  update: (id, patch) => store.update(id, patch),
  remove: async (id) => {
    const c = store.get(id);
    if (c?.active) await removeContainer(`playlist-${id}`).catch(() => {});
    return store.remove(id);
  },
  start: async (id) => {
    const c = store.get(id);
    if (!c) throw new Error('频道不存在');
    if (!c.items || c.items.length === 0) throw new Error('播放列表为空');
    if (c.active) return c;
    const result = await startPlaylist(c);
    return store.update(id, { active: true, ...result });
  },
  stop: async (id) => {
    const c = store.get(id);
    if (!c || !c.active) return c;
    await removeContainer(`playlist-${id}`);
    return store.update(id, { active: false, containerId: null });
  },
  status: async (id) => inspectContainer(`playlist-${id}`),
};
