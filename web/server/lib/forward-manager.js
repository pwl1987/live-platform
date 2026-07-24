// 转推管理 - 一源多推到外部平台（B站/抖音/YouTube/其他SRS）
// 调用 ZLM 的 addStreamPusherProxy / delStreamPusherProxy
import { createCrudStore } from './store.js';
import * as zlm from './zlm-client.js';

const store = createCrudStore('forwards.json', []);

// schema: rtmp 或 rtsp（转推协议）
async function startForward(fwd) {
  const { app, stream, schema = 'rtmp', targets } = fwd;
  const keys = [];
  for (const t of targets) {
    const res = await zlm.addStreamPusherProxy({
      app,
      stream,
      schema,
      dst_url: t.url,
    });
    keys.push({ url: t.url, key: res.data?.key, name: t.name });
  }
  return { proxyKeys: keys };
}

export const forwards = {
  list: () => store.list(),
  get: (id) => store.get(id),
  add: ({ name, app = 'live', stream, schema = 'rtmp', targets = [], remark = '' } = {}) => {
    if (!stream) stream = `fwd_${Date.now().toString(36)}`;
    return store.add({ name: name || stream, app, stream, schema, targets, remark, active: false, proxyKeys: [] });
  },
  update: (id, patch) => store.update(id, patch),
  remove: async (id) => {
    const f = store.get(id);
    if (f?.active) await stopForward(f);
    return store.remove(id);
  },
  start: async (id) => {
    const f = store.get(id);
    if (!f) throw new Error('转推不存在');
    if (f.active) return f;
    const result = await startForward(f);
    return store.update(id, { active: true, ...result });
  },
  stop: async (id) => {
    const f = store.get(id);
    if (!f || !f.active) return f;
    await stopForward(f);
    return store.update(id, { active: false, proxyKeys: [] });
  },
};

async function stopForward(f) {
  for (const pk of (f.proxyKeys || [])) {
    try { await zlm.delStreamPusherProxy(pk.key); } catch (e) { /* 忽略 */ }
  }
}
