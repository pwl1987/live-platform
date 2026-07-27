/* eslint-disable @typescript-eslint/no-explicit-any -- 单测内使用 any 简化 mock */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from 'antd';
import Login from './Login';
import api from '../api';

vi.mock('../api');

describe('Login 页面（业务流）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('输入密码并提交 → 调用 api.login 且成功后触发 onOk', async () => {
    (api as any).login = vi.fn().mockResolvedValue({ data: { ok: true } });
    const onOk = vi.fn();
    render(
      <App>
        <Login onOk={onOk} />
      </App>,
    );
    const input = await screen.findByPlaceholderText('管理密码');
    await userEvent.type(input, 'secret');
    await userEvent.click(screen.getByText('登 录'));
    await waitFor(() => expect((api as any).login).toHaveBeenCalledWith('secret'));
    await waitFor(() => expect(onOk).toHaveBeenCalled());
  });

  it('登录失败 → 显示错误提示且不触发 onOk', async () => {
    (api as any).login = vi.fn().mockRejectedValue({ response: { data: { error: '密码错误' } } });
    const onOk = vi.fn();
    render(
      <App>
        <Login onOk={onOk} />
      </App>,
    );
    const input = await screen.findByPlaceholderText('管理密码');
    await userEvent.type(input, 'wrong');
    await userEvent.click(screen.getByText('登 录'));
    expect(await screen.findByText('密码错误')).not.toBeNull();
    expect(onOk).not.toHaveBeenCalled();
  });

  it('两步验证：返回 twoFactorRequired 时切换到验证码表单', async () => {
    (api as any).login = vi.fn().mockResolvedValue({ data: { twoFactorRequired: true } });
    const onOk = vi.fn();
    render(
      <App>
        <Login onOk={onOk} />
      </App>,
    );
    const input = await screen.findByPlaceholderText('管理密码');
    await userEvent.type(input, 'secret');
    await userEvent.click(screen.getByText('登 录'));
    expect(await screen.findByPlaceholderText('6 位动态验证码')).not.toBeNull();
    expect(onOk).not.toHaveBeenCalled();
  });
});
