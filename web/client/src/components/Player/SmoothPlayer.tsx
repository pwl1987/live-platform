import { useCallback, useEffect, useRef, useState } from 'react';
import UnifiedPlayer, { PlayRequest } from './UnifiedPlayer';

interface Props {
  request?: PlayRequest;
  url?: string;
  autoPlay?: boolean;
  /** 外部触发重连计数器：递增时强制以当前 URL 重新连接（用于 PGM 切换等 URL 不变但流内容变化的场景） */
  resetEpoch?: number;
}

interface SlotState {
  key: number;
  url?: string;
  request?: PlayRequest;
  autoPlay: boolean;
}

function streamKey(url?: string, request?: PlayRequest): string {
  if (url) return url;
  if (request) return `${request.app}/${request.stream}/${request.proto}`;
  return '';
}

/**
 * SmoothPlayer — 双槽跨帧无缝切换播放器
 *
 * 原理：
 * 维护两个 UnifiedPlayer 实例（槽 A / 槽 B），一显一隐。
 * 切换时**旧流继续播放**，**新流在隐藏槽后台静默加载**；
 * 新流就绪后 CSS crossfade 互换显隐，旧流随后销毁释放资源。
 *
 * 效果：零黑屏、零闪烁、无感知切换。
 *
 * 断连与重连：
 * - 由内部 UnifiedPlayer 管理（指数退避重连，最多 5 次）
 * - 重连成功后 onPlaying 回调触发，SmoothPlayer 自动切换到可用流
 * - 8 秒超时兜底：新流未就绪也强制切换（避免隐藏槽永久 pending）
 */
export default function SmoothPlayer({ url, request, autoPlay = true, resetEpoch }: Props) {
  const [slots, setSlots] = useState<[SlotState, SlotState]>([
    { key: 0, url, request, autoPlay },
    { key: 1, url: undefined, request: undefined, autoPlay: false },
  ]);
  const [activeSlot, setActiveSlot] = useState(0);

  // refs 避免 stale closure
  const activeSlotRef = useRef(activeSlot);
  activeSlotRef.current = activeSlot;

  const pendingKeyRef = useRef<string | null>(null);
  const switchGenRef = useRef(0);
  const timerRef = useRef<number | null>(null);

  // 组件卸载时清理定时器
  useEffect(() => () => { if (timerRef.current != null) clearTimeout(timerRef.current); }, []);

  /** 强制切换：互换显隐，随后异步清理旧槽 */
  const forceSwitch = useCallback((newActiveSlot: number) => {
    pendingKeyRef.current = null;
    if (timerRef.current != null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    setActiveSlot(newActiveSlot);

    // 等待 CSS crossfade (0.35s) 完成后清理旧槽的 UnifiedPlayer 实例
    const oldSlot = newActiveSlot === 0 ? 1 : 0;
    setTimeout(() => {
      setSlots(prev => {
        if (oldSlot === activeSlotRef.current) return prev; // 切换后旧槽仍为 active → 又变了，跳过
        const next: [SlotState, SlotState] = [...prev];
        next[oldSlot] = { key: Date.now(), url: undefined, request: undefined, autoPlay: false };
        return next;
      });
    }, 400);
  }, []);

  /** 子播放器就绪回调 */
  const handlePlaying = useCallback((slotIdx: number) => {
    if (!pendingKeyRef.current) return;
    if (!pendingKeyRef.current.startsWith(`slot-${slotIdx}`)) return; // 过期回调
    forceSwitch(slotIdx);
  }, [forceSwitch]);

  // ---- 监听从父组件传入的 url/request 变化，触发切换 ----
  useEffect(() => {
    const currentKey = streamKey(url, request);

    // 首次挂载标记起点，不切换
    if (switchGenRef.current === 0) {
      switchGenRef.current = 1;
      return;
    }

    if (!currentKey) return;

    const gen = ++switchGenRef.current;
    const inactiveSlot = activeSlotRef.current === 0 ? 1 : 0;

    // 更新隐藏槽为新流（显示槽继续播旧流，不受影响）
    setSlots(prev => {
      const next: [SlotState, SlotState] = [...prev];
      next[inactiveSlot] = { key: Date.now() + gen, url, request, autoPlay: true };
      return next;
    });

    pendingKeyRef.current = `slot-${inactiveSlot}-gen-${gen}`;

    // 兜底超时：新流 8 秒未就绪也强制切（避免隐藏槽永远 pending）
    if (timerRef.current != null) clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      if (pendingKeyRef.current && pendingKeyRef.current.startsWith(`slot-${inactiveSlot}`)) {
        forceSwitch(inactiveSlot);
      }
    }, 8000);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, request?.app, request?.stream, request?.proto, resetEpoch]);

  return (
    <div style={{ position: 'relative', width: '100%', height: 320 }}>
      {slots.map((slot, idx) => {
        const isActive = idx === activeSlot;
        const hasContent = !!(slot.url || slot.request);
        return (
          <div
            key={`slot-${slot.key}`}
            style={{
              position: 'absolute', top: 0, left: 0, width: '100%', height: '100%',
              opacity: isActive ? 1 : 0,
              transition: 'opacity 0.3s ease-in-out',
              pointerEvents: isActive ? 'auto' : 'none',
              zIndex: isActive ? 10 : 1,
              background: '#000',
            }}
          >
            {hasContent ? (
              <UnifiedPlayer
                url={slot.url}
                request={slot.request}
                autoPlay={slot.autoPlay}
                onPlaying={() => handlePlaying(idx)}
              />
            ) : (
              <div style={{ width: '100%', height: '100%' }} />
            )}
          </div>
        );
      })}
    </div>
  );
}
