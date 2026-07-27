import { useState, type ReactNode } from 'react';
import { Card, Form, Input, Button, Typography, App, Tag, Tabs, Space } from 'antd';
import { CopyOutlined, LinkOutlined, ExportOutlined, ImportOutlined, GlobalOutlined, HomeOutlined, VideoCameraOutlined, ApiOutlined, ThunderboltOutlined, MobileOutlined } from '@ant-design/icons';
import api from '../api';

// 推拉流地址分组（异构，字段随协议动态出现）
interface UrlGroup {
  ip?: string;
  publish?: Record<string, string>;
  play?: Record<string, string>;
  rtmp?: string;
  rtsp?: string;
  srt?: string;
  'http-flv'?: string;
  hls?: string;
  webrtc?: string;
  [k: string]: string | Record<string, string> | undefined;
}
// 地址生成结果（新格式 internal/public 分组，老格式 publish/play 平铺，兼容）
interface GenUrls {
  internal?: UrlGroup;
  public?: UrlGroup;
  publish?: UrlGroup;
  play?: UrlGroup;
  ip?: string;
  [k: string]: UrlGroup | string | undefined;
}
interface UrlRowProps {
  icon: ReactNode;
  label: string;
  url: string;
  color: string;
}

export default function UrlGenerator() {
  const { message } = App.useApp();
  const [app, setApp] = useState('live');
  const [stream, setStream] = useState('livestream');
  const [token, setToken] = useState('');
  const [urls, setUrls] = useState<GenUrls | null>(null);
  const [tab, setTab] = useState<'public' | 'internal'>('public');

  const gen = async () => { setUrls((await api.urls(app, stream, token || undefined)).data); message.success('已生成'); };
  const copy = (text: string) => { navigator.clipboard.writeText(text); message.success('已复制到剪贴板'); };
  const str = (x: string | undefined): string => x ?? '';

  const UrlRow = ({ icon, label, url, color }: UrlRowProps) => (
    <div style={{ display: 'flex', alignItems: 'center', padding: '10px 0', borderBottom: '1px solid var(--lp-card-border)' }}>
      <Tag color={color} style={{ width: 90, textAlign: 'center', marginRight: 12 }}>{icon} {label}</Tag>
      <code style={{ flex: 1, fontSize: 13, color: 'var(--lp-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{url}</code>
      <Button type="text" size="small" icon={<CopyOutlined />} onClick={() => copy(url)} />
    </div>
  );

  // 根据 tab 选择数据
  const section = urls && (urls[tab] || urls); // 老格式兼容
  const publishUrls = section?.publish || urls?.publish || {};
  const playUrls = section?.play || urls?.play || {};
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
                onChange={(v) => setTab(v as 'public' | 'internal')}
                items={[
                  {
                    key: 'public',
                    label: <Space><GlobalOutlined />公网地址 <Tag color="orange">{urls.public.ip}</Tag></Space>,
                    children: null,
                  },
                  {
                    key: 'internal',
                    label: <Space><HomeOutlined />内网地址 <Tag color="green">{urls.internal.ip}</Tag></Space>,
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

          <Card className="lp-content-card" title={<><ExportOutlined style={{ color: 'var(--lp-primary)' }} /> 推流地址{sectionIp ? ` (${sectionIp})` : ''}</>} size="small" style={{ marginBottom: 16 }}>
            <UrlRow icon={<VideoCameraOutlined />} label="RTMP" url={str(publishUrls.rtmp)} color="blue" />
            <UrlRow icon={<ApiOutlined />} label="RTSP" url={str(publishUrls.rtsp)} color="cyan" />
            <UrlRow icon={<GlobalOutlined />} label="SRT" url={str(publishUrls.srt)} color="geekblue" />
          </Card>
          <Card className="lp-content-card" title={<><ImportOutlined style={{ color: 'var(--lp-success)' }} /> 拉流地址{sectionIp ? ` (${sectionIp})` : ''}</>} size="small">
            <UrlRow icon={<VideoCameraOutlined />} label="RTMP" url={str(playUrls.rtmp)} color="green" />
            <UrlRow icon={<ThunderboltOutlined />} label="HTTP-FLV" url={str(playUrls['http-flv'])} color="lime" />
            <UrlRow icon={<MobileOutlined />} label="HLS" url={str(playUrls.hls)} color="gold" />
            <UrlRow icon={<GlobalOutlined />} label="WebRTC" url={str(playUrls.webrtc)} color="purple" />
            <UrlRow icon={<GlobalOutlined />} label="SRT" url={str(playUrls.srt)} color="geekblue" />
          </Card>
        </>
      )}
    </div>
  );
}