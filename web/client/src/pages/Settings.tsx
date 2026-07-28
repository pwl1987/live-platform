import { useEffect, useState } from 'react';
import { Card, Descriptions, Tag, Button, App, Row, Col, Statistic, Skeleton, Alert, Input, QRCode, Modal, Space, Typography } from 'antd';
import { ReloadOutlined, CheckCircleOutlined, CloseCircleOutlined, CloudServerOutlined, CodeOutlined, ThunderboltOutlined, SafetyOutlined } from '@ant-design/icons';
import api from '../api';
import type { ApiError } from '../types';

function uptimeFmt(s: number) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}天${h}小时` : h > 0 ? `${h}小时${m}分` : `${m}分钟`;
}

interface Health {
  ok?: boolean;
  error?: string;
}
interface DashData {
  host?: {
    uptime?: number;
    hostname?: string;
    platform?: string;
    memory?: { used: number; total: number };
    cpu?: { cores?: number };
  };
}

export default function Settings() {
  const { message } = App.useApp();
  const [health, setHealth] = useState<Health | null>(null);
  const [dash, setDash] = useState<DashData | null>(null);
  const [loading, setLoading] = useState(true);

  // ===== 两步验证（2FA）状态 =====
  const [tf, setTf] = useState<{ enabled: boolean; available: boolean } | null>(null);
  const [setup, setSetup] = useState<{ secret: string; otpauth: string } | null>(null);
  const [confirmToken, setConfirmToken] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [recovery, setRecovery] = useState<string[] | null>(null);
  const [tokenModal, setTokenModal] = useState<{ open: boolean; action: 'disable' | 'regen' | null; value: string }>({ open: false, action: null, value: '' });

  const load = async () => {
    setLoading(true);
    try { setHealth((await api.health()).data); setDash((await api.dashboard()).data); }
    catch (e) {
      const err = e as ApiError;
      message.error(err.message || '加载失败');
    } finally { setLoading(false); }
  };
  const loadTf = async () => {
    try { const s = await api.twoFactor.status(); setTf({ enabled: !!s.data.enabled, available: !!s.data.available }); }
    catch { setTf({ enabled: false, available: true }); }
  };
  useEffect(() => { load(); loadTf(); }, []); // eslint-disable-line react-hooks/exhaustive-deps -- 仅挂载时加载两步验证状态

  const startSetup = async () => {
    try {
      const r = await api.twoFactor.setup();
      setSetup({ secret: r.data.secret, otpauth: r.data.otpauth });
      setConfirmToken('');
      setRecovery(null);
    } catch (e) {
      const err = e as ApiError;
      message.error(err.response?.data?.error || '生成密钥失败');
    }
  };
  const confirmSetup = async () => {
    setConfirming(true);
    try {
      const r = await api.twoFactor.confirm(confirmToken);
      setRecovery(r.data.recoveryCodes || null);
      setSetup(null);
      setConfirmToken('');
      message.success('两步验证已启用');
      loadTf();
    } catch (e) {
      const err = e as ApiError;
      message.error(err.response?.data?.error || '验证失败');
    } finally { setConfirming(false); }
  };
  const openTokenModal = (action: 'disable' | 'regen') => setTokenModal({ open: true, action, value: '' });
  const doTokenAction = async () => {
    const { action, value } = tokenModal;
    if (!action) return;
    try {
      if (action === 'disable') {
        await api.twoFactor.disable(value);
        message.success('已禁用两步验证');
        setTf({ enabled: false, available: true });
      } else {
        const r = await api.twoFactor.regenerate(value);
        setRecovery(r.data.recoveryCodes || null);
        message.success('恢复码已重新生成（旧码全部作废）');
      }
      setTokenModal({ open: false, action: null, value: '' });
    } catch (e) {
      const err = e as ApiError;
      message.error(err.response?.data?.error || '操作失败');
    }
  };

  if (loading && !health) return <Card className="lp-content-card"><Skeleton active paragraph={{ rows: 6 }} /></Card>;

  return (
    <div style={{ maxWidth: 900, margin: '0 auto' }}>
      <Row gutter={16} style={{ marginBottom: 16 }}>
        <Col span={8}>
          <Card className="lp-stat-card">
            <Statistic title="ZLM 连接" value={health?.ok ? '正常' : '异常'} prefix={health?.ok ? <CheckCircleOutlined style={{ color: 'var(--lp-success)' }} /> : <CloseCircleOutlined style={{ color: 'var(--lp-danger)' }} />} valueStyle={{ color: health?.ok ? 'var(--lp-success)' : 'var(--lp-danger)' }} />
          </Card>
        </Col>
        <Col span={8}>
          <Card className="lp-stat-card"><Statistic title="运行时间" value={dash?.host ? uptimeFmt(dash.host.uptime ?? 0) : '—'} prefix={<CloudServerOutlined />} /></Card>
        </Col>
        <Col span={8}>
          <Card className="lp-stat-card"><Statistic title="CPU 核心" value={dash?.host?.cpu?.cores || '—'} suffix="核" /></Card>
        </Col>
      </Row>

      <Card className="lp-content-card" title={<><ThunderboltOutlined /> 系统信息</>} extra={<Button icon={<ReloadOutlined />} onClick={load}>刷新</Button>} style={{ marginBottom: 16 }}>
        <Descriptions column={1} bordered size="small">
          <Descriptions.Item label="流媒体内核">ZLMediaKit 开源版（MIT 协议，可商用）</Descriptions.Item>
          <Descriptions.Item label="ZLM 状态">{health?.ok ? <Tag color="green">正常运行</Tag> : <Tag color="red">{health?.error || '异常'}</Tag>}</Descriptions.Item>
          <Descriptions.Item label="服务器">{dash?.host?.hostname} · {dash?.host?.platform}</Descriptions.Item>
          <Descriptions.Item label="内存">{dash?.host?.memory ? `${(dash.host.memory.used / 1024 / 1024 / 1024).toFixed(1)} / ${(dash.host.memory.total / 1024 / 1024 / 1024).toFixed(1)} GB` : '—'}</Descriptions.Item>
        </Descriptions>
      </Card>

      {/* ===== 两步验证（2FA） ===== */}
      <Card className="lp-content-card" title={<><SafetyOutlined /> 两步验证（2FA）</>} style={{ marginBottom: 16 }}>
        {tf === null ? (
          <Skeleton active paragraph={{ rows: 1 }} />
        ) : !tf.available ? (
          <Alert type="warning" showIcon message="当前为环境变量明文密码模式，暂不支持两步验证" description="请先在「修改密码」中将密码交由文件管理（≥12 位）后再启用 2FA。" />
        ) : !tf.enabled ? (
          setup ? (
            <div>
              <Alert type="info" showIcon message="用 Authenticator 应用扫码或手动输入密钥，再填写 6 位验证码完成启用" style={{ marginBottom: 16 }} />
              <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                <div style={{ background: '#fff', padding: 12, borderRadius: 8, display: 'inline-block' }}>
                  <QRCode value={setup.otpauth} size={160} />
                </div>
                <div>
                  <Typography.Text type="secondary">密钥（手动输入）：</Typography.Text>
                  <div style={{ fontFamily: 'monospace', fontSize: 16, userSelect: 'all', wordBreak: 'break-all' }}>{setup.secret}</div>
                </div>
                <Space>
                  <Input placeholder="6 位动态验证码" value={confirmToken} maxLength={6} onChange={(e) => setConfirmToken(e.target.value)} style={{ width: 200 }} />
                  <Button type="primary" loading={confirming} disabled={!confirmToken} onClick={confirmSetup}>确认启用</Button>
                  <Button onClick={() => { setSetup(null); setConfirmToken(''); }}>取消</Button>
                </Space>
              </Space>
            </div>
          ) : (
            <Space direction="vertical" size="small">
              <Typography.Text>为账号登录增加动态验证码保护（TOTP，兼容 Google/Microsoft Authenticator）。</Typography.Text>
              <Button type="primary" icon={<SafetyOutlined />} onClick={startSetup}>启用两步验证</Button>
            </Space>
          )
        ) : (
          <Space direction="vertical" size="small" style={{ width: '100%' }}>
            <Tag color="green">已启用</Tag>
            <Typography.Text>登录时需输入 Authenticator 应用生成的动态验证码。</Typography.Text>
            <Space>
              <Button onClick={() => openTokenModal('regen')}>重新生成恢复码</Button>
              <Button danger onClick={() => openTokenModal('disable')}>禁用两步验证</Button>
            </Space>
          </Space>
        )}

        {recovery && (
          <Alert
            type="success"
            showIcon
            style={{ marginTop: 16 }}
            message="恢复码（请离线妥善保存，每个仅可使用一次）"
            description={
              <div style={{ fontFamily: 'monospace', lineHeight: 1.8 }}>
                {recovery.map((c) => <div key={c}>{c}</div>)}
              </div>
            }
          />
        )}
      </Card>

      <Card className="lp-content-card" title={<><CodeOutlined /> 技术栈</>}>
        <Descriptions column={1} size="small">
          <Descriptions.Item label="流媒体内核">ZLMediaKit（拉流代理 / 录制 / 转协议 / hook 鉴权）</Descriptions.Item>
          <Descriptions.Item label="前端">React 18 + Vite + TypeScript + Ant Design 5</Descriptions.Item>
          <Descriptions.Item label="后端">Node.js 24 + Express</Descriptions.Item>
          <Descriptions.Item label="音视频处理">ffmpeg（假直播 / 转码 / 延时 / 归一化 / 切播）</Descriptions.Item>
          <Descriptions.Item label="部署">Docker Compose</Descriptions.Item>
          <Descriptions.Item label="协议支持">RTMP / RTSP / HLS / HTTP-FLV / WebRTC / SRT</Descriptions.Item>
        </Descriptions>
      </Card>

      <Modal
        open={tokenModal.open}
        title={tokenModal.action === 'disable' ? '禁用两步验证' : '重新生成恢复码'}
        onCancel={() => setTokenModal({ open: false, action: null, value: '' })}
        onOk={doTokenAction}
        okText="确认"
        okButtonProps={{ disabled: !tokenModal.value }}
      >
        <p>请输入 Authenticator 应用中的 6 位动态验证码以确认身份：</p>
        <Input placeholder="6 位动态验证码" maxLength={6} value={tokenModal.value} onChange={(e) => setTokenModal((s) => ({ ...s, value: e.target.value }))} />
      </Modal>
    </div>
  );
}
