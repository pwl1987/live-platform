import { useState } from 'react';
import { Card, Form, Input, Button, Typography, App, Alert } from 'antd';
import { LockOutlined, SafetyOutlined, ThunderboltOutlined } from '@ant-design/icons';
import api from '../api';
import type { ApiError } from '../types';

export default function Login({ onOk }: { onOk: () => void }) {
  const [loading, setLoading] = useState(false);
  const [twoFactor, setTwoFactor] = useState(false);
  const [recovery, setRecovery] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { message } = App.useApp();

  const submitPassword = async (v: { password: string }) => {
    setLoading(true);
    setErr(null);
    try {
      const r = await api.login(v.password);
      if (r.data?.twoFactorRequired) {
        setTwoFactor(true);
        return;
      }
      message.success('登录成功');
      onOk();
    } catch (e) {
      const err = e as ApiError;
      setErr(err.response?.data?.error || '登录失败');
    } finally {
      setLoading(false);
    }
  };

  const submit2fa = async (v: { code: string }) => {
    setLoading(true);
    setErr(null);
    try {
      await api.login2fa(v.code, recovery);
      message.success('登录成功');
      onOk();
    } catch (e) {
      const err = e as ApiError;
      setErr(err.response?.data?.error || '验证失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{
      minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)',
    }}>
      <Card style={{
        width: 400, borderRadius: 16, boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
        border: 'none',
      }} styles={{ body: { padding: '40px 32px' } }}>
        <div style={{ textAlign: 'center', marginBottom: 32 }}>
          <div style={{
            width: 64, height: 64, margin: '0 auto 16px', borderRadius: 16,
            background: 'linear-gradient(135deg, var(--lp-primary), var(--lp-accent))',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            boxShadow: '0 8px 24px color-mix(in srgb, var(--lp-primary) 40%, transparent)',
          }}>
            <ThunderboltOutlined style={{ fontSize: 32, color: '#fff' }} />
          </div>
          <Typography.Title level={3} style={{ margin: 0 }}>直播中台</Typography.Title>
          <Typography.Text type="secondary">基于 ZLMediaKit 的直播运营平台</Typography.Text>
        </div>

        {!twoFactor ? (
          <Form onFinish={submitPassword} size="large">
            <Form.Item name="password" rules={[{ required: true, message: '请输入密码' }]}>
              <Input.Password prefix={<LockOutlined style={{ color: 'var(--lp-text-secondary)' }} />} placeholder="管理密码" autoFocus />
            </Form.Item>
            <Button type="primary" htmlType="submit" block size="large" loading={loading}
              style={{ height: 48, fontSize: 16, borderRadius: 8, background: 'linear-gradient(135deg, var(--lp-primary), color-mix(in srgb, var(--lp-primary) 70%, #000))' }}>
              登 录
            </Button>
            {err && <Alert type="error" showIcon message={err} style={{ marginTop: 16 }} />}
            <Typography.Text type="secondary" style={{ display: 'block', textAlign: 'center', marginTop: 16, fontSize: 12 }}>
              首次登录后请尽快修改默认密码
            </Typography.Text>
          </Form>
        ) : (
          <Form onFinish={submit2fa} size="large">
            <Alert type="info" showIcon message="已开启两步验证，请输入 Authenticator 应用中的动态验证码完成登录" style={{ marginBottom: 16 }} />
            <Form.Item name="code" rules={[{ required: true, message: recovery ? '请输入恢复码' : '请输入 6 位动态验证码' }]}>
              <Input prefix={<SafetyOutlined style={{ color: 'var(--lp-text-secondary)' }} />}
                placeholder={recovery ? '恢复码' : '6 位动态验证码'} autoFocus
                maxLength={recovery ? 32 : 6} />
            </Form.Item>
            <Button type="primary" htmlType="submit" block size="large" loading={loading}
              style={{ height: 48, fontSize: 16, borderRadius: 8, background: 'linear-gradient(135deg, var(--lp-primary), color-mix(in srgb, var(--lp-primary) 70%, #000))' }}>
              验证并登录
            </Button>
            <Button type="link" block onClick={() => { setRecovery((r) => !r); setErr(null); }} style={{ marginTop: 8 }}>
              {recovery ? '改用动态验证码' : '使用恢复码'}
            </Button>
            {err && <Alert type="error" showIcon message={err} style={{ marginTop: 8 }} />}
          </Form>
        )}
      </Card>
    </div>
  );
}
