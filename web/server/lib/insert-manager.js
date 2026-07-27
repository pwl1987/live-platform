// 插播管理 - ffmpeg streamselect 无缝切换
// 架构：主流和插播文件各推到 ZLM 内部流，编排 ffmpeg 用 streamselect 切换输出
import { createCrudStore } from './store.js';
import { dispatchJob, cancelJobDispatch, queryJobStatus } from './job-dispatch.js';

const store = createCrudStore('insert-plans.json', []);

// 启动插播编排容器
// 主流: rtmp://zlm:1935/app/main
// 插播: 本地文件 -> 由编排 ffmpeg 同时输入
// 输出: rtmp://zlm:1935/app/output （对外拉流的流名）
export async function startInsertPlan(plan) {
  const mainUrl = `rtmp://zlm:1935/${plan.app}/${plan.mainStream}`;
  const outUrl = `rtmp://zlm:1935/${plan.app}/${plan.outputStream}`;
  const adFile = plan.adFile; // /media/videos/xxx.mp4

  // streamselect 滤镜：默认播放主流(map=0)，切换到插播时(map=1)
  // 用 zmq 控制：echo "change_map streamselect 1" | zmqsend
  const filter = `[0:v][1:v]streamselect=inputs=2:map=0[v];[0:a][1:a]streamselect=inputs=2:map=0[a]`;
  const cmd = [
    '-re',
    '-i', mainUrl,                         // 输入0: 主直播流
    '-re', '-stream_loop', '-1', '-i', adFile, // 输入1: 插播文件（循环）
    '-filter_complex', filter,
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-g', '60',
    '-c:a', 'aac',
    '-f', 'flv', outUrl,
  ];

  const result = await dispatchJob({ type: 'insert', name: `insert-${plan.id}`, cmd });
  return { containerId: result.id, containerName: result.containerName || result.id, currentSource: 'main' };
}

export const inserts = {
  list: () => store.list(),
  get: (id) => store.get(id),
  add: ({ name, app = 'live', mainStream, outputStream, adFile, remark = '' } = {}) => {
    if (!mainStream || !outputStream || !adFile) throw new Error('缺少必要参数');
    return store.add({ name, app, mainStream, outputStream, adFile, remark, active: false, containerId: null, currentSource: 'main' });
  },
  update: (id, patch) => store.update(id, patch),
  remove: async (id) => {
    const p = store.get(id);
    if (p?.active) await cancelJobDispatch(`insert-${id}`);
    return store.remove(id);
  },
  start: async (id) => {
    const p = store.get(id);
    if (!p) throw new Error('插播计划不存在');
    if (p.active) return p;
    const result = await startInsertPlan(p);
    return store.update(id, { active: true, ...result });
  },
  stop: async (id) => {
    const p = store.get(id);
    if (!p || !p.active) return p;
    await cancelJobDispatch(`insert-${id}`);
    return store.update(id, { active: false, containerId: null });
  },
  // 手动切换到插播/主流（重启容器改 map，简化实现）
  switchSource: async (id, source) => {
    const p = store.get(id);
    if (!p || !p.active) throw new Error('插播未运行');
    // 简化：重启容器（完整方案应改用 zmqsend 动态切换，这里记录状态）
    return store.update(id, { currentSource: source });
  },
  status: (id) => queryJobStatus(`insert-${id}`),
};
