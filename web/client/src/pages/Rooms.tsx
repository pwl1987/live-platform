import { useEffect, useState } from 'react';
import { Card, Button, Row, Col, Tag, Modal, Form, Input, App, Empty, Spin, Popconfirm, Statistic, Skeleton } from 'antd';
import { PlusOutlined, ReloadOutlined, VideoCameraOutlined, HomeOutlined, ThunderboltOutlined, FieldTimeOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import api from '../api';

const STATUS_CFG: any = {
  pending: { label: '未开始', color: 'default', dot: 'pending', text: 'var(--lp-text-secondary)' },
  ready: { label: '预直播', color: 'processing', dot: 'ready', text: 'var(--lp-primary)' },
  live: { label: '直播中', color: 'success', dot: 'live', text: 'var(--lp-success)' },
  ended: { label: '已结束', color: 'error', dot: 'ended', text: 'var(--lp-danger)' },
};

export default function Rooms() {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const [data, setData] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [form] = Form.useForm();

  const load = async () => {
    setLoading(true);
    try { setData((await api.rooms.list()) as any); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  const stats = {
    total: data.length,
    live: data.filter((r) => r.status === 'live').length,
    ready: data.filter((r) => r.status === 'ready').length,
    pending: data.filter((r) => r.status === 'pending').length,
  };

  const featureTags = (r: any) => {
    const tags = [];
    if (r.source?.active || r.source?.mode === 'push') tags.push(<Tag key="s" color="blue" style={{ marginBottom: 4 }}>拉源</Tag>);
    if (r.filler) tags.push(<Tag key="f" color="purple" style={{ marginBottom: 4 }}>垫片</Tag>);
    if (r.forwards?.length) tags.push(<Tag key="fw" color="cyan" style={{ marginBottom: 4 }}>转推{r.forwards.length}</Tag>);
    if (r.record?.mode) tags.push(<Tag key="r" color="orange" style={{ marginBottom: 4 }}>录制</Tag>);
    if (r.transcode) tags.push(<Tag key="t" color="geekblue" style={{ marginBottom: 4 }}>转码</Tag>);
    if (r.delay?.active) tags.push(<Tag key="d" color="gold" style={{ marginBottom: 4 }}>延时</Tag>);
    if (r.switcher) tags.push(<Tag key="sw" color="magenta" style={{ marginBottom: 4 }}>切播</Tag>);
    return tags;
  };

  const openCreate = () => { setEditing(null); form.resetFields(); setOpen(true); };
  const openEdit = (r: any) => { setEditing(r); form.setFieldsValue({ name: r.name, remark: r.remark, stream: r.stream }); setOpen(true); };
  const submit = async () => {
    const v = await form.validateFields();
    if (editing) { await api.rooms.update(editing.id, v); message.success('已更新'); }
    else { await api.rooms.add(v); message.success('已创建'); }
    setOpen(false); load();
  };

  return (
    <div>
      {/* 统计概览 - 紧凑 */}
      <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
        <Col xs={12} md={6}>
          <Card className="lp-stat-card" size="small"><Statistic title="直播间总数" value={stats.total} valueStyle={{ fontSize: 22 }} /></Card>
        </Col>
        <Col xs={12} md={6}>
          <Card className="lp-stat-card" size="small"><Statistic title="直播中" value={stats.live} valueStyle={{ fontSize: 22, color: 'var(--lp-success)' }} prefix={<span className="lp-status-dot live" style={{ width: 8, height: 8 }} />} /></Card>
        </Col>
        <Col xs={12} md={6}>
          <Card className="lp-stat-card" size="small"><Statistic title="预直播" value={stats.ready} valueStyle={{ fontSize: 22, color: 'var(--lp-primary)' }} /></Card>
        </Col>
        <Col xs={12} md={6}>
          <Card className="lp-stat-card" size="small"><Statistic title="未开始" value={stats.pending} valueStyle={{ fontSize: 22, color: 'var(--lp-text-secondary)' }} /></Card>
        </Col>
      </Row>

      {/* 操作栏 - 紧凑 */}
      <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: 15, fontWeight: 600 }}><VideoCameraOutlined style={{ color: 'var(--lp-primary)', marginRight: 8 }} />直播间管理</span>
        <div>
          <Button size="small" icon={<ReloadOutlined />} onClick={load} style={{ marginRight: 8 }}>刷新</Button>
          <Button size="small" type="primary" icon={<PlusOutlined />} onClick={openCreate}>创建直播间</Button>
        </div>
      </div>

      {/* 直播间卡片 */}
      {loading ? <Card className="lp-content-card"><Skeleton active paragraph={{ rows: 6 }} /></Card> :
       data.length === 0 ? <Card className="lp-content-card"><Empty description="暂无直播间"><Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>创建第一个直播间</Button></Empty></Card> :
       <Row gutter={[16, 16]}>
        {data.map((r) => {
          const sc = STATUS_CFG[r.status] || STATUS_CFG.pending;
          const isLive = r.status === 'live';
          return (
            <Col key={r.id} xs={24} sm={12} md={8} lg={6}>
              <Card className="lp-card-hover lp-content-card" size="small"
                style={{ position: 'relative', borderTop: `3px solid ${sc.text}` }}
                onClick={() => navigate(`/rooms/${r.id}`)}
                actions={[
                  <span key="edit" onClick={(e) => { e.stopPropagation(); openEdit(r); }} style={{ fontSize: 13 }}>编辑</span>,
                  <Popconfirm key="del" title="删除直播间" description={`确定删除「${r.name}」？所有功能将停止，此操作不可撤销`}
                    okText="确认删除" okButtonProps={{ danger: true }} cancelText="取消"
                    onConfirm={async (e) => { e?.stopPropagation(); await api.rooms.remove(r.id); message.success('已删除'); load(); }}>
                    <span style={{ color: 'var(--lp-danger)', fontSize: 13 }} onClick={(e) => e.stopPropagation()}>删除</span>
                  </Popconfirm>,
                ]}>
                {isLive && <span className="lp-live-badge">LIVE</span>}
                <div style={{ padding: '4px 0 12px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
                    <span className={`lp-status-dot ${sc.dot}`} />
                    <span style={{ fontWeight: 600, fontSize: 15, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--lp-text-secondary)', marginBottom: 10 }}>
                    <Tag style={{ fontSize: 11 }}>{r.stream}</Tag>
                  </div>
                  <div style={{ minHeight: 28 }}>
                    {featureTags(r).length ? featureTags(r) : <span style={{ color: 'var(--lp-text-secondary)', fontSize: 12 }}>未启用功能</span>}
                  </div>
                  {r.remark && <div style={{ fontSize: 12, color: 'var(--lp-text-secondary)', marginTop: 8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.remark}</div>}
                </div>
              </Card>
            </Col>
          );
        })}
      </Row>}

      {/* 创建/编辑弹窗 */}
      <Modal title={editing ? '编辑直播间' : '创建直播间'} open={open} onOk={submit} onCancel={() => setOpen(false)} okText="保存">
        <Form form={form} layout="vertical" style={{ marginTop: 16 }}>
          <Form.Item name="name" label="直播间名称" rules={[{ required: true, message: '请输入名称' }]}>
            <Input placeholder="如：晚间新闻直播间" size="large" />
          </Form.Item>
          <Form.Item name="stream" label="流名" tooltip="默认自动生成，也可自定义">
            <Input placeholder="自动生成" size="large" />
          </Form.Item>
          <Form.Item name="remark" label="备注"><Input.TextArea rows={2} placeholder="可选" /></Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
