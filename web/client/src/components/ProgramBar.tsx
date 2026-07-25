import { Link } from 'react-router-dom';
import { useRoomStore } from '../stores/roomStore';

// 节目条：全局直播概览（Story 4-5）。轮播当前在播房间，点击直达监看墙。
export default function ProgramBar() {
  const rooms = useRoomStore((s) => s.rooms);
  const live = rooms.filter((r) => r.status === 'live');
  const ready = rooms.filter((r) => r.status === 'ready').length;

  const chips = live.length
    ? live.map((r) => (
        <Link key={r.id} to={`/monitor?focus=${r.id}`} className="lp-program-chip" title={`查看 ${r.name} 监看`}>
          <span className="lp-status-dot live" />
          {r.name}
          <span style={{ color: 'var(--lp-text-dim)' }}>· {r.stream}</span>
        </Link>
      ))
    : rooms.length
    ? [<span key="idle" className="lp-program-chip idle">暂无直播中房间</span>]
    : [];

  return (
    <div className="lp-program-bar">
      <span className="lp-program-bar__count">
        <span className="lp-status-dot live" />
        {live.length} 路直播中
        {ready > 0 && <span style={{ color: 'var(--lp-text-dim)', fontWeight: 400 }}>· {ready} 就绪</span>}
      </span>
      <div className="lp-program-bar__scroll">
        <div className="lp-program-bar__track">{chips}</div>
      </div>
    </div>
  );
}
