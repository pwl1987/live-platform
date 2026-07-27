import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Button, Segmented, Tag, Tooltip, Typography, message } from 'antd';
import { VideoCameraOutlined, EnterOutlined, PlayCircleOutlined, ReloadOutlined } from '@ant-design/icons';
import api from '../api';
import { useRoomStore } from '../stores/roomStore';
import type { Room, ApiError } from '../types';
import UnifiedPlayer from '../components/Player/UnifiedPlayer';

const { Title, Text } = Typography;

const STATUS_META: Record<string, { label: string; color: string; dot: string }> = {
  live: { label: '直播中', color: 'success', dot: 'live' },
  ready: { label: '就绪', color: 'processing', dot: 'ready' },
  pending: { label: '待开播', color: 'default', dot: 'pending' },
  ended: { label: '已结束', color: 'error', dot: 'ended' },
};

function playReq(r: Room) {
  return { app: r.app || 'live', stream: r.stream ?? '', proto: 'http-flv' as const };
}

export default function Monitor() {
  const rooms = useRoomStore((s) => s.rooms);
  const setRooms = useRoomStore((s) => s.setRooms);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const focusId = params.get('focus');
  const focusRef = useRef<HTMLDivElement>(null);

  const [filter, setFilter] = useState<'all' | 'live'>('all');

  useEffect(() => {
    if (focusId && focusRef.current) {
      focusRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [focusId, rooms.length]);

  const list = useMemo(
    () => (filter === 'live' ? rooms.filter((r) => r.status === 'live') : rooms),
    [rooms, filter],
  );
  const liveCount = rooms.filter((r) => r.status === 'live').length;

  const start = async (r: Room) => {
    try {
      await api.rooms.start(r.id);
      message.success(`已下发开播指令：${r.name}`);
      setRooms(rooms.map((x) => (x.id === r.id ? { ...x, status: 'ready' } : x)));
    } catch (e) {
      const err = e as ApiError;
      message.error(err?.response?.data?.error || '开播失败');
    }
  };

  return (
    <div>
      <div className="lp-monitor-toolbar">
        <div>
          <Title level={4} style={{ margin: 0 }}>监看墙</Title>
          <Text type="secondary">共 {rooms.length} 个房间 · {liveCount} 路直播中 · 实时画面每 5 秒同步</Text>
        </div>
        <div style={{ flex: 1 }} />
        <Segmented
          value={filter}
          onChange={(v) => setFilter(v as 'all' | 'live')}
          options={[
            { label: `全部 (${rooms.length})`, value: 'all' },
            { label: `仅直播中 (${liveCount})`, value: 'live' },
          ]}
        />
        <Tooltip title="刷新状态">
          <Button icon={<ReloadOutlined />} onClick={() => api.rooms.list().then((d) => setRooms(d.data)).catch(() => {})} />
        </Tooltip>
      </div>

      {list.length === 0 ? (
        <div className="lp-monitor-tile__placeholder" style={{ borderRadius: 12, border: '1px dashed var(--lp-card-border)' }}>
          <VideoCameraOutlined className="big" />
          <span>{filter === 'live' ? '当前没有直播中的房间' : '还没有房间，请先创建直播间'}</span>
        </div>
      ) : (
        <div className="lp-monitor-grid">
          {list.map((r) => {
            const m = STATUS_META[r.status] || STATUS_META.pending;
            const isLive = r.status === 'live';
            return (
              <div
                key={r.id}
                ref={r.id === focusId ? focusRef : undefined}
                className="lp-monitor-tile"
                style={r.id === focusId ? { borderColor: 'var(--lp-primary)', boxShadow: '0 0 0 2px var(--lp-primary-glow)' } : undefined}
              >
                <div className="lp-monitor-tile__head">
                  <span className={`lp-status-dot ${m.dot}`} />
                  <span className="title">{r.name}</span>
                  <Tag bordered={false} color={m.color}>{m.label}</Tag>
                </div>

                <div className="lp-monitor-tile__body">
                  {isLive ? (
                    <UnifiedPlayer request={playReq(r)} autoPlay />
                  ) : (
                    <div className="lp-monitor-tile__placeholder">
                      <VideoCameraOutlined className="big" />
                      <span>{r.status === 'ready' ? '已就绪，等待信号' : '未开播'}</span>
                      {r.status !== 'ready' && (
                        <Button type="primary" size="small" icon={<PlayCircleOutlined />} onClick={() => start(r)}>
                          一键开播
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                <div className="lp-monitor-tile__foot">
                  <span className="meta">{r.app || 'live'} / {r.stream}</span>
                  <Button size="small" type="text" icon={<EnterOutlined />} onClick={() => navigate(`/rooms/${r.id}`)}>
                    进入
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
