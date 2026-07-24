// 转码管理 - 外挂 ffmpeg 容器做多码率转码
// ZLM 开源版不含转码（专业版才有），这里用 ffmpeg 容器实现
import { createCrudStore } from './store.js';
import { createAndStart, removeContainer, inspectContainer } from './docker-orchestrator.js';

const store = createCrudStore('transcodes.json', []);

// 启动转码容器
async function startTranscode(tc) {
  const srcUrl = `rtmp://zlm:1935/${tc.app}/${tc.sourceStream}`;
  // 转码后推到新流名（加后缀）
  const dstUrl = `rtmp://zlm:1935/${tc.app}/${tc.sourceStream}_${tc.suffix || 'transcode'}`;

  const cmd = [
    '-re', '-i', srcUrl,
    '-c:v', 'libx264', '-preset', tc.preset || 'veryfast',
    '-b:v', `${tc.vbitrate}k`,
    '-s', tc.resolution,           // 如 1280x720
    '-r', String(tc.fps || 25),
    '-g', String((tc.fps || 25) * 2),
    '-c:a', 'aac', '-b:a', `${tc.abitrate || 64}k`,
    '-f', 'flv', dstUrl,
  ];

  const result = await createAndStart({ name: `transcode-${tc.id}`, cmd });
  return { containerId: result.id, containerName: result.name, outputStream: `${tc.sourceStream}_${tc.suffix || 'transcode'}` };
}

export const transcodes = {
  list: () => store.list(),
  get: (id) => store.get(id),
  add: ({ name, app = 'live', sourceStream, suffix = '720p', vbitrate = 1000, resolution = '1280x720', fps = 25, abitrate = 64, preset = 'veryfast', remark = '' } = {}) => {
    if (!sourceStream) throw new Error('必须指定源流名');
    return store.add({ name, app, sourceStream, suffix, vbitrate, resolution, fps, abitrate, preset, remark, active: false, containerId: null, outputStream: null });
  },
  update: (id, patch) => store.update(id, patch),
  remove: async (id) => {
    const t = store.get(id);
    if (t?.active) await removeContainer(`transcode-${id}`);
    return store.remove(id);
  },
  start: async (id) => {
    const t = store.get(id);
    if (!t) throw new Error('转码任务不存在');
    if (t.active) return t;
    const result = await startTranscode(t);
    return store.update(id, { active: true, ...result });
  },
  stop: async (id) => {
    const t = store.get(id);
    if (!t || !t.active) return t;
    await removeContainer(`transcode-${id}`);
    return store.update(id, { active: false, containerId: null });
  },
  status: (id) => inspectContainer(`transcode-${id}`),
};
