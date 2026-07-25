import { useState } from 'react';
import { Card, Form, Input, Button, Typography, App } from 'antd';
import { LockOutlined, ThunderboltOutlined } from '@ant-design/icons';
import api from '../api';

export default function Login({ onOk }: { onOk: () => void }) {
  const [loading, setLoading] = useState(false);
  const { message } = App.useApp();
  const submit = async (v: { password: string }) => {
    setLoading(true);
    try { await api.login(v.password); message.success('登录成功'); onOk(); }
    catch (e: any) { message.error(e.response?.data?.error || '登录失败'); }
    finally { setLoading(false); }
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
        <Form onFinish={submit} size="large">
          <Form.Item name="password" rules={[{ required: true, message: '请输入密码' }]}>
            <Input.Password prefix={<LockOutlined style={{ color: 'var(--lp-text-secondary)' }} />} placeholder="管理密码" autoFocus />
          </Form.Item>
          <Button type="primary" htmlType="submit" block size="large" loading={loading}
            style={{ height: 48, fontSize: 16, borderRadius: 8, background: 'linear-gradient(135deg, var(--lp-primary), color-mix(in srgb, var(--lp-primary) 70%, #000))' }}>
            登 录
          </Button>
        </Form>
        <Typography.Text type="secondary" style={{ display: 'block', textAlign: 'center', marginTop: 16, fontSize: 12 }}>
          首次登录后请尽快修改默认密码
        </Typography.Text>
      </Card>
    </div>
  );
}
