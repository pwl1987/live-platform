// 流地址组件：推流地址与拉流地址分开展示，支持复制；
// 浏览器可渲染协议(FLV/HLS/WebRTC)提供「预览」，其余(RTMP/RTSP/SRT/TS)提供「检测」连通性。
// 复用后端 /api/urls 生成全协议地址 + /api/streams/:app/:stream 确认在线协议。
import { useEffect, useState, useCallback } from 'react';
import { Input, Button, Tag, Tooltip, Space, message } from 'antd';
import { CopyOutlined, PlayCircleOutlined, ApiOutlined, LoadingOutlined } from '@ant-design/icons';
import api from '../api';

// 浏览器可原生渲染的拉流协议（其余在网页里出不了画面，只能做连通性检测）
const BROWSER_PLAYABLE = new Set(['http-flv', 'hls', 'webrtc']);
// 拉流协议 → ZLM schema 名（用于连通性检测比对）
const SCHEMA_OF: Record<string, string> = {
  'http-flv': 'flv', hls: 'hls', webrtc: 'webrtc', rtsp: 'rtsp', rtmp: 'rtmp', 'http-ts': 'ts', srt: 'srt',
};
const LABEL: Record<string, string> = {
  rtmp: 'RTMP', rtsp: 'RTSP', srt: 'SRT', 'http-flv': 'HTTP-FLV', hls: 'HLS', 'http-ts': 'HTTP-TS', webrtc: 'WebRTC',
};

interface Props {
  app: string;
  stream: string;
  token?: string;
  // 点击「预览」时回调，父组件负责把该 url 喂给播放器
  onPreview?: (url: string, proto: string) => void;
}

interface CheckState { loading: boolean; ok?: boolean; msg?: string }

export default function StreamAddress({ app, stream, token, onPreview }: Props) {
  const [urls, setUrls] = useState<{ publish?: Record<string, string>; play?: Record<string, string> } | null>(null);
  const [checks, setChecks] = useState<Record<string, CheckState>>({});

  useEffect(() => {
    let alive = true;
    api.urls(app, stream, token)
      .then((r) => { if (alive) setUrls(r.data); })
      .catch(() => { if (alive) setUrls(null); });
    return () => { alive = false; };
  }, [app, stream, token]);

  const copy = useCallback((text: string) => {
    navigator.clipboard?.writeText(text).then(() => message.success('已复制'), () => message.error('复制失败'));
  }, []);

  const check = useCallback(async (proto: string) => {
    const schema = SCHEMA_OF[proto];
    setChecks((c) => ({ ...c, [proto]: { loading: true } }));
    try {
      const r = await api.streamDetail(app, stream);
      const d = r.data || {};
      const ok = !!(d.schemas || []).includes(schema);
      setChecks((c) => ({ ...c, [proto]: { loading: false, ok, msg: ok ? `ZLM 正在提供 ${schema} 拉流` : `未检测到 ${schema} 协议` } }));
    } catch (e: any) {
      setChecks((c) => ({ ...c, [proto]: { loading: false, ok: false, msg: e?.message || '检测失败' } }));
    }
  }, [app, stream]);

  const renderRow = (proto: string, url: string, kind: 'push' | 'pull') => {
    const playable = kind === 'pull' && BROWSER_PLAYABLE.has(proto);
    const cs = checks[proto];
    return (
      <div key={`${kind}-${proto}`} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <Tag color={playable ? 'green' : 'blue'} style={{ width: 84, textAlign: 'center', marginRight: 0 }}>{LABEL[proto] || proto}</Tag>
        <Input size="small" readOnly value={url} style={{ fontFamily: 'monospace', fontSize: 12 }} />
        <Tooltip title="复制">
          <Button size="small" icon={<CopyOutlined />} onClick={() => copy(url)} />
        </Tooltip>
        {kind === 'pull' && playable && (
          <Button size="small" type="primary" ghost icon={<PlayCircleOutlined />}
            onClick={() => onPreview?.(url, proto)}>预览</Button>
        )}
        {kind === 'pull' && (
          <Button size="small" icon={cs?.loading ? <LoadingOutlined /> : <ApiOutlined />}
            onClick={() => check(proto)}>检测</Button>
        )}
        {kind === 'pull' && cs && !cs.loading && (
          <Tag color={cs.ok ? 'success' : 'error'} style={{ marginRight: 0 }}>{cs.ok ? '可用' : '不可用'}</Tag>
        )}
      </div>
    );
  };

  if (!urls) return <div style={{ color: 'var(--lp-text-dim)', fontSize: 12 }}>加载地址中…</div>;

  const publish = urls.publish || {};
  const play = urls.play || {};

  return (
    <div>
      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--lp-text-dim)', margin: '4px 0 8px' }}>推流地址（往里推，给编码器 / OBS）</div>
      {Object.entries(publish).map(([p, u]) => renderRow(p, u, 'push'))}
      {Object.keys(publish).length === 0 && <div style={{ fontSize: 12, color: 'var(--lp-text-dim)' }}>无</div>}

      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--lp-text-dim)', margin: '12px 0 8px' }}>
        拉流地址（往外拉，给观众）
        <span style={{ fontWeight: 400, marginLeft: 6 }}>· 可预览：FLV / HLS / WebRTC；检测：RTMP / RTSP / SRT / TS</span>
      </div>
      {Object.entries(play).map(([p, u]) => renderRow(p, u, 'pull'))}
      {Object.keys(play).length === 0 && <div style={{ fontSize: 12, color: 'var(--lp-text-dim)' }}>无</div>}
    </div>
  );
}
