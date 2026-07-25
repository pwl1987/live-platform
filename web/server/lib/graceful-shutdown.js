// 优雅关闭：收到 SIGTERM/SIGINT 时停收新请求→排空在途→清理本实例创建的 lp-* 容器
// 抽成独立模块以便单元测试（注入 server + docker 依赖 + logger）
import { logger as defaultLogger } from './logger.js';
import { listManagedContainers, removeContainer } from './docker-orchestrator.js';

const DEFAULT_TIMEOUT_MS = 15000;

/**
 * 为 HTTP server 安装优雅关闭。
 * @param {object} opts
 * @param {import('http').Server} opts.server          需关闭的 server
 * @param {object} [opts.deps]                          依赖注入（测试可用 fake）
 * @param {() => Promise<Array<{name:string}>>} [opts.deps.listManagedContainers]
 * @param {(name:string) => Promise<boolean>} [opts.deps.removeContainer]
 * @param {object} [opts.logger]                        pino logger（默认统一 logger）
 * @param {number} [opts.timeoutMs]                    优雅关闭超时（默认 15s）
 * @param {boolean} [opts.attachSignals=true]          是否监听 SIGTERM/SIGINT
 * @returns {{ shutdown: (signal?:string)=>Promise<void>, isShuttingDown: ()=>boolean }}
 */
export function installGracefulShutdown(opts) {
  const {
    server,
    deps = {},
    logger = defaultLogger,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    attachSignals = true,
  } = opts;

  const listManaged = deps.listManagedContainers || listManagedContainers;
  const removeManaged = deps.removeContainer || removeContainer;

  // 跟踪活跃连接，便于超时强制断开
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  let shuttingDown = false;

  async function cleanupContainers() {
    try {
      const containers = await listManaged();
      logger.info({ count: containers.length }, '[shutdown] 清理 managed 容器');
      await Promise.all(
        containers.map((c) =>
          removeManaged(c.name).catch((e) =>
            logger.warn({ name: c.name, err: e.message }, '[shutdown] 清理容器失败')
          )
        )
      );
    } catch (e) {
      logger.error({ err: e.message }, '[shutdown] 列举容器失败');
    }
  }

  async function shutdown(signal = 'SIGTERM') {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, '[shutdown] 开始优雅关闭');

    // 超时保护：强制断开所有连接并走兜底退出
    const forceTimer = setTimeout(() => {
      logger.error('[shutdown] 优雅关闭超时，强制断开连接');
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      } else {
        for (const s of sockets) s.destroy();
      }
    }, timeoutMs);

    // 兜底强退：极端情况下 server 始终不 emit close
    const hardTimer = setTimeout(() => {
      logger.error('[shutdown] 强退兜底（server 未关闭）');
      process.exit(1);
    }, timeoutMs + 5000);

    // 停止接受新连接，等待在途请求完成后收尾
    server.close(async () => {
      clearTimeout(forceTimer);
      clearTimeout(hardTimer);
      await cleanupContainers();
      logger.info('[shutdown] 优雅关闭完成');
      process.exit(0);
    });
  }

  if (attachSignals) {
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  }

  return { shutdown, isShuttingDown: () => shuttingDown };
}
