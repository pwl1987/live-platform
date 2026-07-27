// 内容源表单值 → 后端 source 配置（FR-15 / 5-1 多源 failover 前端化）
// 抽为纯函数以便单测（node --test --experimental-strip-types）与复用。
export interface SourceFormValue {
  mode?: string;
  type?: string;
  autoRetry?: boolean;
  urls?: string[];
  failover?: { enabled?: boolean; strategy?: string; autoRevert?: boolean };
}

export interface SourceConfig {
  mode: string;
  type?: string;
  autoRetry: boolean;
  url?: string;
  urls?: string[];
  failover?: { enabled: boolean; strategy?: string; autoRevert?: boolean };
}

export function buildSourceConfig(v: SourceFormValue): SourceConfig {
  if (v.mode === 'push') {
    return { mode: 'push', autoRetry: v.autoRetry ?? true };
  }
  const urls = (v.urls || []).map((u: string) => (u || '').trim()).filter(Boolean);
  const cfg: SourceConfig = { mode: 'pull', type: v.type, autoRetry: v.autoRetry ?? true };
  if (urls.length <= 1) cfg.url = urls[0] || '';
  else cfg.urls = urls;
  if (v.failover?.enabled && urls.length > 1) {
    cfg.failover = { enabled: true, strategy: v.failover.strategy || 'auto', autoRevert: v.failover.autoRevert ?? true };
  } else {
    cfg.failover = { enabled: false };
  }
  return cfg;
}
