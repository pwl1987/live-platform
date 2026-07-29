import { useState, type ReactNode } from 'react';
import { Card, Form, Input, Button, Typography, App, Tag, Tabs, Space } from 'antd';
import { CopyOutlined, LinkOutlined, ExportOutlined, ImportOutlined, GlobalOutlined, HomeOutlined, VideoCameraOutlined, ApiOutlined, ThunderboltOutlined, MobileOutlined } from '@ant-design/icons';
import api from '../api';
import { copyText } from '../utils/clipboard';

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
  note?: string;
}

export default function UrlGenerator() {
  const { message } = App.useApp();
  const [app, setApp] = useState('live');
  const [stream, setStream] = useState('livestream');
  const [token, setToken] = useState('');
  const [urls, setUrls] = useState<GenUrls | null>(null);
  const [tab, setTab] = useState<'public' | 'internal'>('public');

  const gen = async () => { setUrls((await api.urls(app, stream, token || undefined, true)).data); message.success('已生成'); };
  const copy = (text: string) => { if (copyText(text)) message.success('已复制到剪贴板'); };
  const str = (x: string | undefined): string => x ?? '';

  const UrlRow = ({ icon, label, url, color, note }: UrlRowProps) => (
    <div style={{ padding: '10px 0', borderBottom: '1px solid var(--lp-card-border)' }}>
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <Tag color={color} style={{ width: 90, textAlign: 'center', marginRight: 12 }}>{icon} {label}</Tag>
        <code style={{ flex: 1, fontSize: 13, color: 'var(--lp-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{url}</code>
        <Button type="text" size="small" icon={<CopyOutlined />} onClick={() => copy(url)} />
      </div>
      {note && <div style={{ fontSize: 11, color: 'var(--lp-text-dim)', marginLeft: 102, marginTop: 2 }}>{note}</div>}
    </div>
  );

  // 用途说明：PGM 合成模式——内容源推流到主源 _src，对外拉流为 PGM 成品 live/<stream>
  const PUSH_NOTE: Record<string, string> = {
    rtmp: '内容源推流到主源 _src（与垫片流分离，经 PGM 合成后对外输出）。RTMP 推到 live/<stream>_src，拉流看 live/<stream>（PGM 成品）',
    rtsp: '内容源推流到主源 _src。RTSP 推到 live/<stream>_src，拉流看 live/<stream>（PGM 成品）',
    webrtc: 'WebRTC 推流（WHIP）到主源 _src，浏览器或采集端推',
    srt: 'SRT 推流（m=publish）到主源 _src，OBS/ffmpeg 用',
  };
  const PULL_NOTE: Record<string, string> = {
    rtmp: 'VLC/播放器拉流用',
    rtsp: 'VLC/播放器拉流用',
    'http-flv': '浏览器以 HTTP-FLV 播放',
    hls: '浏览器以 HLS（.m3u8）播放',
    webrtc: 'WebRTC 拉流（WHEP），浏览器可播',
    srt: 'SRT 拉流（m=request），VLC/ffplay 用',
  };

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

          <Card className="lp-content-card" title={<><ExportOutlined style={{ color: 'var(--lp-primary)' }} /> 推流地址（PGM 主源 _src）{sectionIp ? ` (${sectionIp})` : ''}</>} size="small" style={{ marginBottom: 16 }}>
            <Typography.Text type="secondary" style={{ fontSize: 11, display: 'block', marginBottom: 4 }}>
              PGM 合成模式：内容源推流到主源 <b>{stream}_src</b>（与垫片 _filler 分离）；对外拉流为 PGM 合成输出 <b>{stream}</b>（预直播出垫片、直播出推流）。
            </Typography.Text>
            <UrlRow icon={<VideoCameraOutlined />} label="RTMP" url={str(publishUrls.rtmp)} color="blue" note={PUSH_NOTE.rtmp} />
            <UrlRow icon={<ApiOutlined />} label="RTSP" url={str(publishUrls.rtsp)} color="cyan" note={PUSH_NOTE.rtsp} />
            <UrlRow icon={<GlobalOutlined />} label="WebRTC" url={str(publishUrls.webrtc)} color="purple" note={PUSH_NOTE.webrtc} />
            <UrlRow icon={<GlobalOutlined />} label="SRT" url={str(publishUrls.srt)} color="geekblue" note={PUSH_NOTE.srt} />
          </Card>
          <Card className="lp-content-card" title={<><ImportOutlined style={{ color: 'var(--lp-success)' }} /> 拉流地址{sectionIp ? ` (${sectionIp})` : ''}</>} size="small">
            <UrlRow icon={<VideoCameraOutlined />} label="RTMP" url={str(playUrls.rtmp)} color="green" note={PULL_NOTE.rtmp} />
            <UrlRow icon={<ThunderboltOutlined />} label="HTTP-FLV" url={str(playUrls['http-flv'])} color="lime" note={PULL_NOTE['http-flv']} />
            <UrlRow icon={<MobileOutlined />} label="HLS" url={str(playUrls.hls)} color="gold" note={PULL_NOTE.hls} />
            <UrlRow icon={<GlobalOutlined />} label="WebRTC" url={str(playUrls.webrtc)} color="purple" note={PULL_NOTE.webrtc} />
            <UrlRow icon={<GlobalOutlined />} label="SRT" url={str(playUrls.srt)} color="geekblue" note={PULL_NOTE.srt} />
          </Card>
        </>
      )}
    </div>
  );
}