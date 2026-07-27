import { useEffect, useState, useCallback } from 'react';
import {
  Button, Tag, Card, Space, Spin, Alert, Empty, Tooltip, Typography,
} from 'antd';
import { SyncOutlined } from '@ant-design/icons';
import api from '../api';
import type { ApiError } from '../types';

const { Text } = Typography;

interface ZlmReport {
  expected?: number;
  reattached?: number;
  missing?: Array<{ key?: string; kind?: string; note?: string }>;
  orphan?: Array<{ key?: string; kind?: string; readers?: number }>;
  orphanKilled?: string[];
}
interface FfmpegReport {
  declared?: number;
  redispatched?: number;
  orphan?: Array<{ id?: string; type?: string; note?: string; roomId?: string }>;
  adopted?: Array<{ id?: string; type?: string; roomId?: string }>;
  orphanKilled?: string[];
}
interface RecordsReport {
  ensured?: number;
  stopped?: number;
  failures?: Array<{ stream?: string; error?: string }>;
}
interface Report {
  timestamp: string;
  intervalMs: number;
  aggressive: boolean;
  zlm?: ZlmReport;
  ffmpeg?: FfmpegReport;
  records?: RecordsReport;
}
interface ReconcilePanelProps {
  roomId?: string;
  stream?: string;
  compact?: boolean;
}
interface RealState {
  color: string;
  label: string;
}
interface Issue {
  t: string;
  d: string;
  c: string;
}

// 对账 / 自愈面板（Story 4.2 报告 + 4.3 adopt-not-kill）
// - 不传 roomId/stream：展示全局双轴对账摘要
// - 传入 roomId/stream：聚焦该房间的真实态（声明流缺失/孤儿/adopt）与漂移明细
export default function ReconcilePanel({ roomId, stream, compact }: ReconcilePanelProps) {
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchReport = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await api.reconcile.get();
      setReport(r.data);
    } catch (e) {
      const err = e as ApiError;
      setError(err.response?.data?.error || '获取对账报告失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchReport();
    const t = setInterval(fetchReport, 15000); // 前端侧轮询（默认 15s，与后端周期对账互补）
    return () => clearInterval(t);
  }, [fetchReport]);

  const trigger = async () => {
    setTriggering(true);
    try {
      await api.reconcile.trigger();
      await fetchReport();
    } catch (e) {
      const err = e as ApiError;
      setError(err.response?.data?.error || '手动对账触发失败');
    } finally {
      setTriggering(false);
    }
  };

  if (loading && !report) {
    return <Card className="lp-content-card"><Spin /></Card>;
  }
  if (!report) {
    return <Card className="lp-content-card"><Empty description={error || '暂无对账数据'} /></Card>;
  }

  const z: ZlmReport = report.zlm || {};
  const f: FfmpegReport = report.ffmpeg || {};
  const rec: RecordsReport = report.records || {};

  // 聚焦房间的真实态计算
  const key = stream ? `live/${stream}` : null;
  const keyTc = stream ? `live/${stream}_tc` : null;
  const matchKey = (k?: string) => k === key || k === keyTc;
  const zlmMissing = (z.missing || []).filter((m) => key && matchKey(m.key));
  const zlmOrphan = (z.orphan || []).filter((m) => key && matchKey(m.key));
  const ffOrphan = (f.orphan || []).filter((m) => m.roomId === roomId);
  const ffAdopted = (f.adopted || []).filter((m) => m.roomId === roomId);

  let realState: RealState | null = null;
  if (key) {
    if (zlmMissing.length > 0) realState = { color: 'red', label: '真实态异常：声明流缺失' };
    else if (ffAdopted.length > 0) realState = { color: 'orange', label: '真实态：已自动恢复' };
    else if (zlmOrphan.length > 0 || ffOrphan.length > 0) realState = { color: 'orange', label: '真实态：有漂移' };
    else realState = { color: 'green', label: '真实态：一致' };
  }

  const cnt = (v: unknown): number => (Array.isArray(v) ? v.length : (typeof v === 'number' ? v : 0));

  const stat = (label: string, value: number, danger = false, ok = false) => (
    <Tag color={value > 0 ? (danger ? 'red' : ok ? 'green' : 'gold') : 'default'} style={{ margin: 2 }}>
      {label} {value}
    </Tag>
  );

  const issues: Issue[] = [
    ...zlmMissing.map((m) => ({ t: 'ZLM 缺失', d: `${m.key}（${m.kind}）${m.note ? ' · ' + m.note : ''}`, c: 'red' })),
    ...zlmOrphan.map((m) => ({ t: 'ZLM 孤儿', d: `${m.key}（${m.kind}，${m.readers ?? 0} 观众）`, c: 'gold' })),
    ...ffAdopted.map((m) => ({ t: 'ffmpeg 已采纳', d: `${m.id}（${m.type}）`, c: 'green' })),
    ...ffOrphan.map((m) => ({ t: 'ffmpeg 孤儿', d: `${m.id}（${m.type}）${m.note ? ' · ' + m.note : ''}`, c: 'gold' })),
  ];
  if (rec.failures && rec.failures.length) {
    rec.failures.forEach((x) => issues.push({ t: '录制失败', d: `${x.stream}：${x.error}`, c: 'red' }));
  }
  if (f.orphanKilled && f.orphanKilled.length) {
    f.orphanKilled.forEach((id: string) => issues.push({ t: 'ffmpeg 已清理', d: id, c: 'red' }));
  }
  if (z.orphanKilled && z.orphanKilled.length) {
    z.orphanKilled.forEach((id: string) => issues.push({ t: 'ZLM 已清理', d: id, c: 'red' }));
  }

  return (
    <Card
      className="lp-content-card"
      size="small"
      title={
        <Space>
          <span>对账 / 自愈</span>
          {report.aggressive && <Tag color="volcano">激进清理</Tag>}
          {realState && <Tag color={realState.color}>{realState.label}</Tag>}
        </Space>
      }
      extra={
        <Tooltip title={`周期 ${Math.round((report.intervalMs || 30000) / 1000)}s · 更新于 ${new Date(report.timestamp).toLocaleTimeString()}`}>
          <Button size="small" icon={<SyncOutlined spin={triggering} />} loading={triggering} onClick={trigger}>
            立即对账
          </Button>
        </Tooltip>
      }
    >
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 8 }} />}

      <Space wrap style={{ marginBottom: 8 }}>
        <Text type="secondary" style={{ fontSize: 12 }}>ZLM 轴：</Text>
        {stat('期望', cnt(z.expected))}
        {stat('重挂', cnt(z.reattached), false, true)}
        {stat('缺失', cnt(z.missing), true)}
        {stat('孤儿', cnt(z.orphan), false, false)}
        {stat('已杀', cnt(z.orphanKilled), true)}
      </Space>
      <br />
      <Space wrap style={{ marginBottom: 8 }}>
        <Text type="secondary" style={{ fontSize: 12 }}>ffmpeg 轴：</Text>
        {stat('声明', cnt(f.declared))}
        {stat('重派', cnt(f.redispatched), false, true)}
        {stat('孤儿', cnt(f.orphan))}
        {stat('已采纳', cnt(f.adopted), false, true)}
        {stat('已杀', cnt(f.orphanKilled), true)}
      </Space>
      <br />
      <Space wrap style={{ marginBottom: 8 }}>
        <Text type="secondary" style={{ fontSize: 12 }}>录制：</Text>
        {stat('补建', cnt(rec.ensured), false, true)}
        {stat('停录', cnt(rec.stopped), false, true)}
        {stat('失败', cnt(rec.failures), true)}
      </Space>

      {!compact && issues.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <Text strong style={{ fontSize: 12 }}>漂移明细</Text>
          <div style={{ marginTop: 6 }}>
            {issues.map((it, i) => (
              <div key={i} style={{ fontSize: 12, padding: '3px 0', borderBottom: '1px dashed var(--lp-border)' }}>
                <Tag color={it.c} style={{ marginRight: 6 }}>{it.t}</Tag>
                <Text style={{ fontSize: 12 }}>{it.d}</Text>
              </div>
            ))}
          </div>
        </div>
      )}
      {!compact && issues.length === 0 && (
        <Alert type="success" showIcon message="未检测到漂移" style={{ marginTop: 10 }} />
      )}
    </Card>
  );
}
