import { useEffect, useState, useRef } from 'react';
import { Row, Col, Card, Table, Tag, Alert, Skeleton } from 'antd';
// 按需引入 echarts，仅注册仪表盘用到的图表与组件，减小包体（UX-DR-03）
import ReactEChartsCore from 'echarts-for-react/lib/core';
import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { GridComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
echarts.use([LineChart, GridComponent, TooltipComponent, CanvasRenderer]);
import api from '../api';
import { useUiStore } from '../stores/uiStore';
import { cssVar } from '../theme/cssVar';
import ReconcilePanel from '../components/ReconcilePanel';

// 仪表盘数据契约（来自 /api/dashboard）
interface StreamItem {
  app?: string;
  stream: string;
  schema: string;
  totalReaderCount?: number;
  bytesSpeed?: number;
}
interface DashboardData {
  host: { cpu: { usage: number; cores: number }; memory: { usage: number; used: number; total: number } };
  containers: Array<{ name: string; type: string; status: string }>;
  streams: { totalStreams: number; streams: StreamItem[] };
}

function fmtBytes(b: number) {
  if (!b) return '0';
  const u = ['B', 'K', 'M', 'G', 'T'];
  const i = Math.floor(Math.log(b) / Math.log(1024));
  return (b / Math.pow(1024, i)).toFixed(1) + u[i];
}

export default function Dashboard() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [cpuHist, setCpuHist] = useState<number[]>(Array(40).fill(0));
  const [memHist, setMemHist] = useState<number[]>(Array(40).fill(0));
  const timer = useRef<number>();
  const dark = useUiStore((s) => s.dark);

  const load = async () => {
    try {
      const d = await api.dashboard();
      const dd = d.data;
      setData(dd);
      setCpuHist((h) => [...h.slice(1), dd.host.cpu.usage]);
      setMemHist((h) => [...h.slice(1), dd.host.memory.usage]);
    } catch { /* 忽略刷新失败 */ }
  };
  useEffect(() => { load(); timer.current = setInterval(load, 2000); return () => clearInterval(timer.current); }, []);

  if (!data) return <Card className="lp-content-card"><Skeleton active paragraph={{ rows: 8 }} /></Card>;
  const { host, containers, streams } = data;
  const cpuAlert = host.cpu.usage > 80;
  const totalViewers = streams.streams.reduce((s: number, x: StreamItem) => s + (x.totalReaderCount || 0), 0);
  const totalBw = streams.streams.reduce((s: number, x: StreamItem) => s + (x.bytesSpeed || 0), 0);

  const sparkOption = (hist: number[], color: string) => ({
    xAxis: { type: 'category', show: false, data: hist.map((_, i) => i) },
    yAxis: { type: 'value', show: false, max: 100 },
    grid: { left: 0, right: 0, top: 2, bottom: 0 },
    series: [{ data: hist, type: 'line', smooth: true, symbol: 'none', lineStyle: { color, width: 2 },
      areaStyle: { color: { type: 'linear', x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: color + '66' }, { offset: 1, color: color + '00' }] } } }],
    tooltip: { trigger: 'axis', formatter: (p: unknown) => { const arr = p as Array<{ value: number }>; return `${arr[0].value.toFixed(1)}%`; } },
  });

  const stats = [
    { title: 'CPU', value: host.cpu.usage.toFixed(1), suffix: '%', color: cssVar('--lp-primary', '#3b82f6'), hist: cpuHist, sub: `${host.cpu.cores}核` },
    { title: '内存', value: host.memory.usage.toFixed(1), suffix: '%', color: cssVar('--lp-success', '#10b981'), hist: memHist, sub: `${fmtBytes(host.memory.used)}/${fmtBytes(host.memory.total)}` },
    { title: '活跃流', value: streams.totalStreams, suffix: '', color: cssVar('--lp-accent', '#8b5cf6'), sub: `${totalViewers} 观众` },
    { title: '带宽', value: fmtBytes(totalBw), suffix: '/s', color: cssVar('--lp-warning', '#f59e0b'), sub: `${containers.length} 任务` },
  ];

  return (
    <div>
      {cpuAlert && <Alert type="error" showIcon message={`CPU 使用率过高: ${host.cpu.usage.toFixed(1)}%`} style={{ marginBottom: 12, borderRadius: 8 }} />}

      {/* 资源层：主机与容器实时负载 */}
      <section className="lp-section">
        <div className="lp-section-title">
          <span className="lp-section-title__bar" />
          资源层
          <span className="lp-section-title__hint">主机与 ffmpeg 服务实时负载</span>
        </div>
        <Row gutter={[12, 12]}>
          {stats.map((s) => (
            <Col key={s.title} xs={12} md={6}>
              <Card className="lp-stat-card" size="small">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                  <div>
                    <div style={{ color: 'var(--lp-text-dim)', fontSize: 11, marginBottom: 4 }}>{s.title}</div>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 2 }}>
                      <span style={{ fontSize: 26, fontWeight: 700, color: s.color }}>{s.value}</span>
                      <span style={{ fontSize: 12, color: 'var(--lp-text-dim)' }}>{s.suffix}</span>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--lp-text-dim)', marginTop: 2 }}>{s.sub}</div>
                  </div>
                </div>
                {s.hist && <div style={{ marginTop: 8, height: 32 }}><ReactEChartsCore key={dark ? 'd' : 'l'} echarts={echarts} option={sparkOption(s.hist, s.color)} style={{ height: 32 }} /></div>}
              </Card>
            </Col>
          ))}
        </Row>
      </section>

      {/* 对账 / 自愈：Story 4.2 报告 + 4.3 adopt-not-kill */}
      <section className="lp-section">
        <div className="lp-section-title">
          <span className="lp-section-title__bar" />
          对账 / 自愈
          <span className="lp-section-title__hint">ZLM / ffmpeg 双轴漂移与孤儿 adopt-not-kill</span>
        </div>
        <ReconcilePanel compact />
      </section>

      {/* 业务层：容器与活跃流明细 */}
      <section className="lp-section">
        <div className="lp-section-title">
          <span className="lp-section-title__bar" />
          业务层
          <span className="lp-section-title__hint">ffmpeg 任务与活跃流明细</span>
        </div>
        <Row gutter={[12, 12]}>
          <Col xs={24} lg={10}>
            <Card title="ffmpeg 服务 / 活跃任务" size="small" className="lp-content-card">
              <Table size="small" rowKey="name" pagination={false} dataSource={containers} columns={[
                { title: '名称', dataIndex: 'name', width: 120, render: (n: string) => <Tag style={{ fontSize: 11 }}>{n}</Tag> },
                { title: '类型', dataIndex: 'type', width: 80, render: (t: string) => <span style={{ fontSize: 11, color: 'var(--lp-text-dim)' }}>{t}</span> },
                { title: '状态', dataIndex: 'status', width: 60, render: (s: string) => {
                  const cls = s === 'running' ? 'live' : (s === 'error' || s === 'unknown') ? 'error' : 'ended';
                  return <span className={`lp-status-dot ${cls}`} title={s} style={{ width: 6, height: 6 }} />;
                } },
              ]} />
            </Card>
          </Col>
          <Col xs={24} lg={14}>
            <Card title={`活跃流 (${streams.totalStreams})`} size="small" className="lp-content-card">
              {streams.totalStreams === 0 ? (
                <div style={{ textAlign: 'center', padding: 32, color: 'var(--lp-text-dim)', fontSize: 13 }}>暂无活跃流</div>
              ) : (
                <Table size="small" rowKey={(r: StreamItem) => `${r.app}/${r.stream}/${r.schema}`} pagination={{ pageSize: 6, size: 'small' }} dataSource={streams.streams} columns={[
                  { title: '流名', dataIndex: 'stream', render: (s: string) => <span style={{ fontWeight: 500 }}>{s}</span> },
                  { title: '协议', dataIndex: 'schema', width: 70, render: (s: string) => <Tag color="blue" style={{ fontSize: 11 }}>{s}</Tag> },
                  { title: '观看', dataIndex: 'totalReaderCount', width: 60, render: (v: number) => <span style={{ color: v > 0 ? 'var(--lp-success)' : 'var(--lp-text-dim)' }}>{v}</span> },
                  { title: '码率', dataIndex: 'bytesSpeed', width: 80, render: (v: number) => <span style={{ fontSize: 12 }}>{fmtBytes(v)}/s</span> },
                ]} />
              )}
            </Card>
          </Col>
        </Row>
      </section>
    </div>
  );
}
