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
  onPlaying?: () => void; // 播放就绪回调（用于 SmoothPlayer 双槽切换）
}

const MAX_RETRY = 5;
const BACKOFF_CAP = 15000;

function buildUrl(req: PlayRequest, base: string): string {
  const b = (req.baseUrl || base || '').replace(/\/+$/, '');
  const token = req.token ? `?token=${encodeURIComponent(req.token)}` : '';
  if (req.proto === 'http-flv') return `${b}/${req.app}/${req.stream}.live.flv${token}`;
  if (req.proto === 'hls') return `${b}/${req.app}/${req.stream}/hls.m3u8${token}`;
  // webrtc：POST offer 到 ZLM webrtc 接口
  return `${b}/index/api/webrtc?app=${req.app}&stream=${req.stream}&type=play`;
}

// AD-17-P1 单一播放器：三态机（idle→loading→playing→error）+ 三种协议分支 + 资源清理 + 重连策略（§6.3）
export default function UnifiedPlayer({ request, url, autoPlay = true, onPlaying }: Props) {
  const playBaseUrl = useConfigStore((s) => s.playBaseUrl);
  const zlmHttpPort = useConfigStore((s) => s.zlmHttpPort);
  const base = resolvePlayBase({ playBaseUrl, zlmHttpPort });

  const videoRef = useRef<HTMLVideoElement>(null);
  const playerRef = useRef<flvjs.Player | Hls | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const timerRef = useRef<number | null>(null);
  const cancelledRef = useRef(false);
  const connectRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const streamKeyRef = useRef('');
  const onPlayingRef = useRef(onPlaying);
  onPlayingRef.current = onPlaying;

  const [state, setState] = useState<PlayerState>('idle');
  const [, setAttempt] = useState(0);
  // http-flv 拉流失败（如 ZLM 对 .flv 返回 404）时自动降级到 hls，保证预览必播
  const [hlsFallback, setHlsFallback] = useState(false);

  const activeProto = hlsFallback ? 'hls' : (request?.proto ?? 'http-flv');
  const effReq = request ? { ...request, proto: activeProto } : undefined;
  const target = url || (effReq ? buildUrl(effReq, base) : '');

  const destroy = useCallback(() => {
    if (timerRef.current != null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (playerRef.current) {
      try {
        // 先停止加载，避免 hls.js 在 destroy 后仍异步 reload，触发对已卸载 video 的竞态访问崩溃
        const p = playerRef.current as unknown as { stopLoad?: () => void };
        if (typeof p.stopLoad === 'function') {
          try { p.stopLoad(); } catch { /* noop */ }
        }
        playerRef.current.destroy();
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
  }, []);

  const connect = useCallback(async () => {
    if (cancelledRef.current || !target) return;
    const v = videoRef.current;
    if (!v) return;
    setState('loading');
    // http-flv 拉流失败（如 ZLM 对 .flv 返回 404）时，自动降级到 hls 重试一次，保证预览必播
    const failOrFallback = () => {
      if (cancelledRef.current) return;
      if (activeProto === 'http-flv' && !hlsFallback) {
        setHlsFallback(true);
        return;
      }
      onFail();
    };
    try {
      if (activeProto === 'webrtc') {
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
      } else if (activeProto === 'hls') {
        if (v.canPlayType('application/vnd.apple.mpegurl')) {
          // Safari 原生 HLS：浏览器自管重试，失败即上报
          v.src = target;
          v.play().then(() => setState('playing')).catch(() => onFail());
        } else if (Hls.isSupported()) {
          // 关键：关闭 hls.js 的自动无限重试（默认对 404/网络错误反复 reload，
          // 流不存在时与组件卸载/重连竞态，触发“Cannot read properties of null (reading 'getBoundingClientRect')”崩溃）。
          const hls = new Hls({
            lowLatencyMode: true,
            liveSyncDurationCount: 2,
            enableWorker: false,
            backBufferLength: 6,
          });
          playerRef.current = hls;
          hls.loadSource(target);
          hls.attachMedia(v);
          hls.on(Hls.Events.ERROR, (_e, data) => {
            if (cancelledRef.current) return;
            const errType = data?.type;
            const fatal = data?.fatal;
            console.warn('[HLS] error', errType, data?.details, fatal);
            // 任何错误先停止自动重试，杜绝 hls.js 对 404 死循环 reload 引发崩溃/刷屏
            try { hls.stopLoad(); } catch { /* noop */ }
            if (fatal && errType === Hls.ErrorTypes.MEDIA_ERROR) {
              try { hls.recoverMediaError(); return; } catch { /* 恢复失败则走统一重试 */ }
            }
            // 网络错误（含 404）/致命媒体错误：交给 UnifiedPlayer 统一有限重试，最多 MAX_RETRY 次后进入断流态
            onFail();
          });
          v.play().then(() => setState('playing')).catch(() => onFail());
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
            if (!cancelledRef.current) failOrFallback();
          });
          p.attachMediaElement(v);
          p.load();
          await p.play();
          setState('playing');
        } else {
          failOrFallback();
        }
      }
    } catch {
      if (!cancelledRef.current) failOrFallback();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, request?.proto, base, hlsFallback]);

  const retry = useCallback(() => {
    setAttempt(0);
    destroy();
    void connect();
  }, [destroy, connect]);

  // 始终让重连调用最新版本的 connect（捕获最新 target/base）
  connectRef.current = connect;

  // 播放就绪回调（用于 SmoothPlayer 双槽切换感知）
  useEffect(() => {
    if (state === 'playing' && onPlayingRef.current) onPlayingRef.current();
  }, [state]);

  useEffect(() => {
    cancelledRef.current = false;
    // 切换到不同流时重置 hls 降级状态，避免把上一房间的降级带到新房间
    const key = `${request?.app}/${request?.stream}/${url}`;
    if (key !== streamKeyRef.current) {
      streamKeyRef.current = key;
      setHlsFallback(false);
    }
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
