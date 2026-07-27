/* eslint-disable @typescript-eslint/no-explicit-any -- 单测内使用 any 简化 axios mock */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import api from './index';

vi.mock('axios', () => {
  const instance: any = {
    __req: [] as ((c: any) => any)[],
    interceptors: {
      request: { use: (fn: any) => instance.__req.push(fn) },
      response: { use: () => {} },
    },
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  };
  return { default: { create: () => instance }, __esModule: true };
});

describe('api 封装（axios 实例 + 拦截器）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('login 清除 CSRF token 并发 POST /login', async () => {
    const instance: any = (axios as any).create();
    instance.post.mockResolvedValue({ data: { ok: true } });
    await api.login('secret');
    expect(instance.post).toHaveBeenCalledWith('/login', { password: 'secret' });
  });

  it('rooms.list 带分页参数调用 GET /rooms', async () => {
    const instance: any = (axios as any).create();
    instance.get.mockResolvedValue({ data: [] });
    await api.rooms.list({ page: 2, limit: 10 });
    expect(instance.get).toHaveBeenCalledWith('/rooms', { params: { page: 2, limit: 10 } });
  });

  it('写请求自动附加 x-csrf-token（double-submit）', async () => {
    const instance: any = (axios as any).create();
    instance.get.mockResolvedValue({ data: { token: 'CSRF123' } });
    const interceptor = instance.__req[0];
    const headers = { set: vi.fn() };
    await interceptor({ method: 'post', url: '/rooms', headers });
    expect(instance.get).toHaveBeenCalledWith('/csrf-token');
    expect(headers.set).toHaveBeenCalledWith('x-csrf-token', 'CSRF123');
  });

  it('登录/获取 token 请求不附加 CSRF', async () => {
    const instance: any = (axios as any).create();
    instance.get.mockResolvedValue({ data: { token: 'X' } });
    const interceptor = instance.__req[0];
    const headers = { set: vi.fn() };
    await interceptor({ method: 'post', url: '/login', headers });
    expect(instance.get).not.toHaveBeenCalled();
    expect(headers.set).not.toHaveBeenCalled();
  });
});
