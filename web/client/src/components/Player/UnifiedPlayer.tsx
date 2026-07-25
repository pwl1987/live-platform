import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Spin, Tag } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import flvjs from 'flv.js';
import Hls from 'hls.js';
import { resolvePlayBase, useConfigStore } from '../../stores/configStore';

export type Proto = 'http-flv' | 'hls' | 'webrtc';

export interface PlayRequest {
  app: string;
  stream: string;
  proto: Proto;
  baseUrl?: string; // 覆盖 configStore 解析出的基址（多用于 CDN 边缘节点）
  token?: string;
}

type PlayerState = 'idle' | 'loading' | 'playing' | 'error';

interface Props {
  request?: PlayRequest; // 结构化请求（优先）
  url?: string; // 或直接给完整地址
  autoPlay?: boolean;
}

const MAX_RETRY = 5;
const BACKOFF_CAP = 15000;

function buildUrl(req: PlayRequest, base: string): string {
  const b = (req.baseUrl || base || '').replace(/\/+$/, '');
  const token = req.token ? `?token=${encodeURIComponent(req.token)}` : '';
  if (req.proto === 'http-flv') return `${b}/${req.app}/${req.stream}.flv${token}`;
  if (req.proto === 'hls') return `${b}/${req.app}/${req.stream}/hls.m3u8${token}`;
  // webrtc：POST offer 到 ZLM webrtc 接口
  return `${b}/index/api/webrtc?app=${req.app}&stream=${req.stream}&type=play`;
}

// AD-17-P1 单一播放器：三态机（idle→loading→playing→error）+ 三种协议分支 + 资源清理 + 重连策略（§6.3）
export default function UnifiedPlayer({ request, url, autoPlay = true }: Props) {
  const playBaseUrl = useConfigStore((s) => s.playBaseUrl);
  const zlmHttpPort = useConfigStore((s) => s.zlmHttpPort);
  const base = resolvePlayBase({ playBaseUrl, zlmHttpPort });

  const videoRef = useRef<HTMLVideoElement>(null);
  const playerRef = useRef<flvjs.Player | Hls | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const timerRef = useRef<number | null>(null);
  const cancelledRef = useRef(false);
  const connectRef = useRef<() => Promise<void>>(() => Promise.resolve());

  const [state, setState] = useState<PlayerState>('idle');
  const [attempt, setAttempt] = useState(0);

  const target = url || (request ? buildUrl(request, base) : '');

  const destroy = useCallback(() => {
    if (timerRef.current != null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (playerRef.current) {
      try {
        (playerRef.current as any).destroy();
      } catch {
        /* noop */
      }
      playerRef.current = null;
    }
    if (pcRef.current) {
      try {
        pcRef.current.close();
      } catch {
        /* noop */
      }
      pcRef.current = null;
    }
    const v = videoRef.current;
    if (v) {
      v.srcObject = null;
      try {
        v.removeAttribute('src');
        v.load();
      } catch {
        /* noop */
      }
    }
  }, []);

  const onFail = useCallback(() => {
    if (cancelledRef.current) return;
    setAttempt((a) => {
      const next = a + 1;
      if (next > MAX_RETRY) {
        setState('error');
        return a;
      }
      const delay = Math.min(2 ** next * 1000, BACKOFF_CAP);
      timerRef.current = window.setTimeout(() => {
        if (!cancelledRef.current) void connectRef.current();
      }, delay);
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connect = useCallback(async () => {
    if (cancelledRef.current || !target) return;
    const v = videoRef.current;
    if (!v) return;
    setState('loading');
    try {
      if (request?.proto === 'webrtc') {
        const pc = new RTCPeerConnection();
        pcRef.current = pc;
        pc.addTransceiver('video', { direction: 'recvonly' });
        pc.addTransceiver('audio', { direction: 'recvonly' });
        pc.ontrack = (e) => {
          if (!cancelledRef.current) v.srcObject = e.streams[0];
        };
        pc.onconnectionstatechange = () => {
          if (cancelledRef.current) return;
          if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') onFail();
        };
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const res = await fetch(target, { method: 'POST', body: offer.sdp ?? '' });
        const answer = await res.text();
        await pc.setRemoteDescription({ type: 'answer', sdp: answer });
        setState('playing');
      } else if (request?.proto === 'hls') {
        if (v.canPlayType('application/vnd.apple.mpegurl')) {
          v.src = target;
          await v.play();
          setState('playing');
        } else if (Hls.isSupported()) {
          const hls = new Hls({ lowLatencyMode: true, liveSyncDurationCount: 2 });
          playerRef.current = hls;
          hls.loadSource(target);
          hls.attachMedia(v);
          hls.on(Hls.Events.ERROR, (_e, data) => {
            if (cancelledRef.current) return;
            if (!data.fatal) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
            else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
            else onFail();
          });
          await v.play();
          setState('playing');
        } else {
          onFail();
        }
      } else {
        // http-flv（默认）
        if (flvjs.isSupported()) {
          const p = flvjs.createPlayer({ type: 'flv', isLive: true, url: target });
          playerRef.current = p;
          p.on('statistics_info', () => {
            if (!cancelledRef.current) setState('playing');
          });
          p.on('error', () => {
            if (!cancelledRef.current) onFail();
          });
          p.attachMediaElement(v);
          p.load();
          await p.play();
          setState('playing');
        } else {
          onFail();
        }
      }
    } catch {
      if (!cancelledRef.current) onFail();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, request?.proto, base]);

  const retry = useCallback(() => {
    setAttempt(0);
    destroy();
    void connect();
  }, [destroy, connect]);

  // 始终让重连调用最新版本的 connect（捕获最新 target/base）
  connectRef.current = connect;

  useEffect(() => {
    cancelledRef.current = false;
    setAttempt(0);
    if (autoPlay && target) void connect();
    else setState('idle');
    return () => {
      cancelledRef.current = true;
      destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, autoPlay]);

  const overlay = () => {
    if (state === 'loading')
      return (
        <div style={overlayStyle}>
          <Spin tip="连接中…" />
        </div>
      );
    if (state === 'error')
      return (
        <div style={overlayStyle}>
          <div style={{ textAlign: 'center' }}>
            <div style={{ marginBottom: 12, color: '#fff' }}>重连失败（已尝试 {MAX_RETRY} 次）</div>
            <Button icon={<ReloadOutlined />} onClick={retry}>
              手动重试
            </Button>
          </div>
        </div>
      );
    return null;
  };

  return (
    <div style={{ position: 'relative', background: '#000', width: '100%' }}>
      {state === 'error' && (
        <Tag color="error" style={{ position: 'absolute', top: 8, left: 8, zIndex: 3 }}>
          ● 断流
        </Tag>
      )}
      {state === 'playing' && (
        <Tag color="success" style={{ position: 'absolute', top: 8, left: 8, zIndex: 3 }}>
          ● 直播
        </Tag>
      )}
      {overlay()}
      <video ref={videoRef} controls autoPlay muted style={{ display: 'block', width: '100%', minHeight: 240 }} />
    </div>
  );
}

const overlayStyle: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  background: 'rgba(0,0,0,0.45)',
  zIndex: 2,
};
