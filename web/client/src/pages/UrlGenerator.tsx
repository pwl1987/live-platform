import { useState } from 'react';
import { Card, Form, Input, Button, Typography, App, Tag, Tabs, Space } from 'antd';
import { CopyOutlined, LinkOutlined, ExportOutlined, ImportOutlined } from '@ant-design/icons';
import api from '../api';

export default function UrlGenerator() {
  const { message } = App.useApp();
  const [app, setApp] = useState('live');
  const [stream, setStream] = useState('livestream');
  const [token, setToken] = useState('');
  const [urls, setUrls] = useState<any>(null);
  const [tab, setTab] = useState('public');

  const gen = async () => { setUrls(await api.urls(app, stream, token || undefined)); message.success('已生成'); };
  const copy = (text: string) => { navigator.clipboard.writeText(text); message.success('已复制到剪贴板'); };

  const UrlRow = ({ icon, label, url, color }: any) => (
    <div style={{ display: 'flex', alignItems: 'center', padding: '10px 0', borderBottom: '1px solid #f5f5f5' }}>
      <Tag color={color} style={{ width: 90, textAlign: 'center', marginRight: 12 }}>{icon} {label}</Tag>
      <code style={{ flex: 1, fontSize: 13, color: '#333', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{url}</code>
      <Button type="text" size="small" icon={<CopyOutlined />} onClick={() => copy(url)} />
    </div>
  );

  // 根据 tab 选择数据
  const section = urls && (urls[tab] || urls); // 老格式兼容
  const publishUrls = section?.publish || urls?.publish;
  const playUrls = section?.play || urls?.play;
  const sectionIp = section?.ip;

  return (
    <div style={{ maxWidth: 800, margin: '0 auto' }}>
      <Card className="lp-content-card" title={<><LinkOutlined /> 推拉流地址生成器</>} style={{ marginBottom: 16 }}>
        <Form layout="inline" style={{ marginBottom: 8 }}>
          <Form.Item label="App"><Input value={app} onChange={(e) => setApp(e.target.value)} style={{ width: 120 }} /></Form.Item>
          <Form.Item label="流名"><Input value={stream} onChange={(e) => setStream(e.target.value)} style={{ width: 180 }} /></Form.Item>
          <Form.Item label="Token"><Input value={token} onChange={(e) => setToken(e.target.value)} placeholder="可选" style={{ width: 140 }} /></Form.Item>
          <Form.Item><Button type="primary" icon={<LinkOutlined />} onClick={gen}>生成</Button></Form.Item>
        </Form>
      </Card>

      {urls && (
        <>
          {/* Tab 切换：内网 / 公网 */}
          {urls.internal && urls.public && (
            <Card size="small" style={{ marginBottom: 12 }}>
              <Tabs
                activeKey={tab}
                onChange={setTab}
                items={[
                  {
                    key: 'public',
                    label: <Space>🌐 公网地址 <Tag color="orange">{urls.public.ip}</Tag></Space>,
                    children: null,
                  },
                  {
                    key: 'internal',
                    label: <Space>🏠 内网地址 <Tag color="green">{urls.internal.ip}</Tag></Space>,
                    children: null,
                  },
                ]}
              />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {tab === 'public'
                  ? '经防火墙端口映射后，外网/外网推流端用此组地址'
                  : '同子网/本机直连用此组地址（不经防火墙）'}
              </Typography.Text>
            </Card>
          )}

          <Card className="lp-content-card" title={<><ExportOutlined style={{ color: '#4096ff' }} /> 推流地址{sectionIp ? ` (${sectionIp})` : ''}</>} size="small" style={{ marginBottom: 16 }}>
            <UrlRow icon="🎬" label="RTMP" url={publishUrls.rtmp} color="blue" />
            <UrlRow icon="📹" label="RTSP" url={publishUrls.rtsp} color="cyan" />
            <UrlRow icon="📡" label="SRT" url={publishUrls.srt} color="geekblue" />
          </Card>
          <Card className="lp-content-card" title={<><ImportOutlined style={{ color: '#52c41a' }} /> 拉流地址{sectionIp ? ` (${sectionIp})` : ''}</>} size="small">
            <UrlRow icon="🎬" label="RTMP" url={playUrls.rtmp} color="green" />
            <UrlRow icon="⚡" label="HTTP-FLV" url={playUrls['http-flv']} color="lime" />
            <UrlRow icon="📱" label="HLS" url={playUrls.hls} color="gold" />
            <UrlRow icon="🌐" label="WebRTC" url={playUrls.webrtc} color="purple" />
            <UrlRow icon="📡" label="SRT" url={playUrls.srt} color="geekblue" />
          </Card>
        </>
      )}
    </div>
  );
}