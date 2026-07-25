// HLS 快速起播调优（Story 3-2 / Epic 3）
// 消费 tuning.js 的 HLS_* 命名空间，将旋钮映射为 ZLM hls 段配置，
// 经 setServerConfig 在 ZLM 上动态生效（restart 生效：web 启动/重启时应用一次）。
import { logger } from './logger.js';
import { getTuning } from './tuning.js';
import { setServerConfig } from './zlm-client.js';

// ZLM hls 段 key：segDur(秒) / segNum / fastRegister(首片强制 1 GOP，提速首屏) / llhls(低延迟 HLS)。
// segDur 在 ZLM 中以「秒」为单位且为整数，ms 需换算并至少保留 1s。
export function buildHlsConfig(tuning = getTuning()) {
  const h = (tuning && tuning.hls) || {};
  const segDurSec = Math.max(1, Math.round((h.HLS_SEGMENT_MS || 2000) / 1000));
  return {
    hls: {
      segDur: segDurSec,
      segNum: h.HLS_SEG_NUM != null ? h.HLS_SEG_NUM : 3,
      fastRegister: h.HLS_FAST_START ? 1 : 0,
      llhls: h.HLS_LOW_LATENCY ? 1 : 0,
    },
  };
}

// 应用 HLS 调优到 ZLM。best-effort：ZLM 启动较慢，非阻塞带重试，失败仅告警不阻断 web 启动。
export async function applyHlsTuning({ retries = 10, delayMs = 3000 } = {}) {
  const cfg = buildHlsConfig();
  const payload = { data: JSON.stringify(cfg) };
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await setServerConfig(payload);
      logger.info('[hls-tuning] 已应用 HLS 调优到 ZLM', cfg.hls);
      return { ok: true, applied: cfg.hls };
    } catch (e) {
      if (attempt >= retries) {
        logger.warn('[hls-tuning] 应用 HLS 调优失败（ZLM 不可达或不支持的参数），将在下次 web 重启时重试', {
          error: e.message,
        });
        return { ok: false, error: e.message };
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return { ok: false, error: 'unreachable' };
}
