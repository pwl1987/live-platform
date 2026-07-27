import { describe, it, expect } from 'vitest';
import { buildSourceConfig } from './sourceConfig';

describe('buildSourceConfig', () => {
  it('push 模式 → 仅 mode + autoRetry', () => {
    expect(buildSourceConfig({ mode: 'push', autoRetry: false })).toEqual({ mode: 'push', autoRetry: false });
    expect(buildSourceConfig({ mode: 'push' })).toEqual({ mode: 'push', autoRetry: true });
  });

  it('pull 单源 → 写 url 字段，failover 关闭', () => {
    const r = buildSourceConfig({ mode: 'pull', type: 'rtsp', urls: [' rtsp://a ', ''], autoRetry: true });
    expect(r).toEqual({ mode: 'pull', type: 'rtsp', autoRetry: true, url: 'rtsp://a', failover: { enabled: false } });
  });

  it('pull 多源 + failover 启用 → 写 urls[] + failover 配置', () => {
    const r = buildSourceConfig({
      mode: 'pull', type: 'rtsp', urls: ['rtsp://a', 'rtsp://b'],
      failover: { enabled: true, strategy: 'native', autoRevert: false }, autoRetry: true,
    });
    expect(r).toEqual({
      mode: 'pull', type: 'rtsp', autoRetry: true,
      urls: ['rtsp://a', 'rtsp://b'],
      failover: { enabled: true, strategy: 'native', autoRevert: false },
    });
  });

  it('pull 多源但 failover 未启用 → 写 urls[] + failover.enabled:false', () => {
    const r = buildSourceConfig({
      mode: 'pull', type: 'rtsp', urls: ['rtsp://a', 'rtsp://b'],
      failover: { enabled: false }, autoRetry: true,
    });
    expect(r).toEqual({
      mode: 'pull', type: 'rtsp', autoRetry: true,
      urls: ['rtsp://a', 'rtsp://b'],
      failover: { enabled: false },
    });
  });

  it('空白地址被过滤（trim + 去空）', () => {
    const r = buildSourceConfig({ mode: 'pull', type: 'rtsp', urls: ['', '  ', 'rtsp://c'], autoRetry: true });
    expect(r).toEqual({ mode: 'pull', type: 'rtsp', autoRetry: true, url: 'rtsp://c', failover: { enabled: false } });
  });
});
