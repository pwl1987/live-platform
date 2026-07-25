import { useEffect, useState } from 'react';
import { Card, Descriptions, Tag, Button, App, Row, Col, Statistic, Spin, Skeleton } from 'antd';
import { ReloadOutlined, CheckCircleOutlined, CloseCircleOutlined, CloudServerOutlined, CodeOutlined, ThunderboltOutlined } from '@ant-design/icons';
import api from '../api';

function uptimeFmt(s: number) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}天${h}小时` : h > 0 ? `${h}小时${m}分` : `${m}分钟`;
}

export default function Settings() {
  const { message } = App.useApp();
  const [health, setHealth] = useState<any>(null);
  const [dash, setDash] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try { setHealth(await api.health()); setDash(await api.dashboard()); }
    catch (e: any) { message.error(e.message); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  if (loading) return <Card className="lp-content-card"><Skeleton active paragraph={{ rows: 6 }} /></Card>;

  return (
    <div style={{ maxWidth: 900, margin: '0 auto' }}>
      <Row gutter={16} style={{ marginBottom: 16 }}>
        <Col span={8}>
          <Card className="lp-stat-card">
            <Statistic title="ZLM 连接" value={health?.ok ? '正常' : '异常'} prefix={health?.ok ? <CheckCircleOutlined style={{ color: 'var(--lp-success)' }} /> : <CloseCircleOutlined style={{ color: 'var(--lp-danger)' }} />} valueStyle={{ color: health?.ok ? 'var(--lp-success)' : 'var(--lp-danger)' }} />
          </Card>
        </Col>
        <Col span={8}>
          <Card className="lp-stat-card"><Statistic title="运行时间" value={dash?.host ? uptimeFmt(dash.host.uptime) : '—'} prefix={<CloudServerOutlined />} /></Card>
        </Col>
        <Col span={8}>
          <Card className="lp-stat-card"><Statistic title="CPU 核心" value={dash?.host?.cpu?.cores || '—'} suffix="核" /></Card>
        </Col>
      </Row>

      <Card className="lp-content-card" title={<><ThunderboltOutlined /> 系统信息</>} extra={<Button icon={<ReloadOutlined />} onClick={load}>刷新</Button>} style={{ marginBottom: 16 }}>
        <Descriptions column={1} bordered size="small">
          <Descriptions.Item label="流媒体内核">ZLMediaKit 开源版（MIT 协议，可商用）</Descriptions.Item>
          <Descriptions.Item label="ZLM 状态">{health?.ok ? <Tag color="green">正常运行</Tag> : <Tag color="red">{health?.error || '异常'}</Tag>}</Descriptions.Item>
          <Descriptions.Item label="服务器">{dash?.host?.hostname} · {dash?.host?.platform}</Descriptions.Item>
          <Descriptions.Item label="内存">{dash?.host ? `${(dash.host.memory.used/1024/1024/1024).toFixed(1)} / ${(dash.host.memory.total/1024/1024/1024).toFixed(1)} GB` : '—'}</Descriptions.Item>
        </Descriptions>
      </Card>

      <Card className="lp-content-card" title={<><CodeOutlined /> 技术栈</>}>
        <Descriptions column={1} size="small">
          <Descriptions.Item label="流媒体内核">ZLMediaKit（拉流代理 / 录制 / 转协议 / hook 鉴权）</Descriptions.Item>
          <Descriptions.Item label="前端">React 18 + Vite + TypeScript + Ant Design 5</Descriptions.Item>
          <Descriptions.Item label="后端">Node.js 20 + Express</Descriptions.Item>
          <Descriptions.Item label="音视频处理">ffmpeg（假直播 / 转码 / 延时 / 归一化 / 切播）</Descriptions.Item>
          <Descriptions.Item label="部署">Docker Compose</Descriptions.Item>
          <Descriptions.Item label="协议支持">RTMP / RTSP / HLS / HTTP-FLV / WebRTC / SRT</Descriptions.Item>
        </Descriptions>
      </Card>
    </div>
  );
}
