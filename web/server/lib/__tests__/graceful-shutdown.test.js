import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { installGracefulShutdown } from '../graceful-shutdown.js';

// 假 server：EventEmitter，close(cb) 默认异步回调；可模拟永不回调以验证超时强断
function makeFakeServer({ closeNeverCallsBack = false } = {}) {
  const s = new EventEmitter();
  s._close = false;
  s._closeAll = false;
  s.close = (cb) => {
    s._close = true;
    s._closeCb = cb;
    if (!closeNeverCallsBack) setImmediate(() => cb && cb());
  };
  // 模拟 Node 真实行为：closeAllConnections 断开连接后会触发 server 'close'
  s.closeAllConnections = () => { s._closeAll = true; if (s._closeCb) s._closeCb(); };
  return s;
}

const noopLogger = { info() {}, warn() {}, error() {} };
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test('shutdown 停收新连接并清理每个 managed 容器', async () => {
  const server = makeFakeServer();
  const removed = [];
  let listed = false;
  const origExit = process.exit;
  process.exit = () => {};
  try {
    const { shutdown, isShuttingDown } = installGracefulShutdown({
      server,
      logger: noopLogger,
      attachSignals: false,
      deps: {
        listManagedContainers: async () => { listed = true; return [{ name: 'lp-a' }, { name: 'lp-b' }]; },
        removeContainer: async (n) => { removed.push(n); return true; },
      },
    });
    assert.equal(isShuttingDown(), false, '初始未关闭');
    await shutdown('SIGTERM');
    await tick();
    assert.equal(server._close, true, '应调用 server.close 停止接受新连接');
    assert.equal(listed, true, '应列举 managed 容器');
    assert.deepEqual([...removed].sort(), ['lp-a', 'lp-b'], '应清理每个 managed 容器');
    assert.equal(isShuttingDown(), true, 'shutdown 后应标记 shuttingDown');
  } finally {
    process.exit = origExit;
  }
});

test('shutdown 幂等：重复调用只触发一次 close', async () => {
  const server = makeFakeServer();
  const origExit = process.exit;
  process.exit = () => {};
  try {
    const { shutdown } = installGracefulShutdown({
      server,
      logger: noopLogger,
      attachSignals: false,
      deps: { listManagedContainers: async () => [], removeContainer: async () => true },
    });
    await shutdown('SIGTERM');
    await shutdown('SIGTERM');
    await tick();
    assert.equal(server._close, true, '应调用 server.close');
  } finally {
    process.exit = origExit;
  }
});

test('超时时强制断开连接（closeAllConnections）', async () => {
  const server = makeFakeServer({ closeNeverCallsBack: true });
  const origExit = process.exit;
  process.exit = () => {};
  try {
    const { shutdown } = installGracefulShutdown({
      server,
      logger: noopLogger,
      attachSignals: false,
      timeoutMs: 30,
      deps: { listManagedContainers: async () => [], removeContainer: async () => true },
    });
    await shutdown('SIGTERM');
    // close 永不回调 → 超时后应强制断开
    await tick(80);
    assert.equal(server._closeAll, true, '超时后应使用 closeAllConnections 强制断开');
  } finally {
    process.exit = origExit;
  }
});
