import { useEffect, useState } from 'react';
import { Table, Button, Popconfirm, Tag, Space, App, Typography, Input, DatePicker, Alert, Form } from 'antd';
import { ColumnsType } from 'antd/es/table';
import type { Dayjs } from 'dayjs';
import { ReloadOutlined, DeleteOutlined, SearchOutlined, ClearOutlined } from '@ant-design/icons';
import api from '../api';
import type { ApiError } from '../types';

const { RangePicker } = DatePicker;

interface AuditRow {
  id?: string;
  ts: number;
  user?: string;
  role?: string;
  method: string;
  path: string;
  status: number;
  ip?: string;
  body?: unknown;
}

// 审计日志页（F-08）：查看操作审计、筛选、清空日志
export default function Audit() {
  const { message } = App.useApp();
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [loading, setLoading] = useState(false);
  const [available, setAvailable] = useState(true);

  const [user, setUser] = useState('');
  const [ip, setIp] = useState('');
  const [range, setRange] = useState<[Dayjs | null, Dayjs | null] | null>(null);
  const [applied, setApplied] = useState<{ user?: string; ip?: string; from?: number; to?: number }>({});

  const load = async () => {
    setLoading(true);
    try {
      const params: Record<string, unknown> = { limit: pageSize, offset: (page - 1) * pageSize };
      if (applied.user) params.user = applied.user;
      if (applied.ip) params.ip = applied.ip;
      if (applied.from) params.from = applied.from;
      if (applied.to) params.to = applied.to;
      const r = await api.audit.list(params);
      const d = r.data;
      setRows(d.rows || []);
      setTotal(d.total || 0);
      setAvailable(d.available !== false);
    } catch (e) {
      const err = e as ApiError;
      message.error(err.response?.data?.error || '加载失败');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, [page, pageSize, applied]); // eslint-disable-line react-hooks/exhaustive-deps -- load 闭合于 page/pageSize/applied，加入会触发无限重渲染

  const onSearch = () => {
    const next: { user?: string; ip?: string; from?: number; to?: number } = {};
    if (user.trim()) next.user = user.trim();
    if (ip.trim()) next.ip = ip.trim();
    if (range && range[0] && range[1]) {
      next.from = range[0].startOf('day').valueOf();
      next.to = range[1].endOf('day').valueOf();
    }
    setApplied(next);
    setPage(1);
  };
  const onReset = () => { setUser(''); setIp(''); setRange(null); setApplied({}); setPage(1); };

  const onClear = async () => {
    try {
      await api.audit.clear();
      message.success('审计日志已清空');
      setPage(1);
      load();
    } catch (e) {
      const err = e as ApiError;
      message.error(err.response?.data?.error || '清空失败');
    }
  };

  const statusColor = (s: number) => (s >= 500 ? 'red' : s >= 400 ? 'orange' : s >= 200 && s < 300 ? 'green' : 'default');

  const columns: ColumnsType<AuditRow> = [
    { title: '时间', dataIndex: 'ts', width: 170, render: (ts: number) => (ts ? new Date(ts).toLocaleString('zh-CN') : '-') },
    { title: '用户', dataIndex: 'user', width: 100, render: (u: string, r: AuditRow) => u || r.role || '-' },
    { title: '方法', dataIndex: 'method', width: 70, render: (m: string) => <Tag>{m}</Tag> },
    { title: '路径', dataIndex: 'path', ellipsis: true },
    { title: '状态', dataIndex: 'status', width: 70, render: (s: number) => <Tag color={statusColor(s)}>{s}</Tag> },
    { title: 'IP', dataIndex: 'ip', width: 130 },
    {
      title: '详情',
      dataIndex: 'body',
      ellipsis: true,
      render: (b: unknown) => (b ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>{JSON.stringify(b)}</Typography.Text> : '-'),
    },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
        <h2 style={{ margin: 0 }}>审计日志</h2>
        <Space>
          <Button icon={<ReloadOutlined />} onClick={load}>刷新</Button>
          <Popconfirm title="清空全部审计日志？" okText="清空" okButtonProps={{ danger: true }} onConfirm={onClear}>
            <Button danger icon={<DeleteOutlined />}>清空</Button>
          </Popconfirm>
        </Space>
      </div>

      {!available && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="当前存储后端未启用审计日志"
          description="当前 store driver（JSON）不持久化审计记录。请在环境变量设置 STORE_DRIVER=sqlite 并重启 web 服务以启用操作审计。"
        />
      )}

      <Form layout="inline" style={{ marginBottom: 12, rowGap: 8 }}>
        <Form.Item label="用户"><Input allowClear placeholder="按用户筛选" value={user} onChange={(e) => setUser(e.target.value)} onPressEnter={onSearch} /></Form.Item>
        <Form.Item label="IP"><Input allowClear placeholder="按 IP 筛选" value={ip} onChange={(e) => setIp(e.target.value)} onPressEnter={onSearch} /></Form.Item>
        <Form.Item label="时间"><RangePicker value={range} onChange={(v) => setRange(v)} /></Form.Item>
        <Form.Item>
          <Space>
            <Button type="primary" icon={<SearchOutlined />} onClick={onSearch}>查询</Button>
            <Button icon={<ClearOutlined />} onClick={onReset}>重置</Button>
          </Space>
        </Form.Item>
      </Form>

      <Table
        rowKey="id"
        size="small"
        loading={loading}
        columns={columns}
        dataSource={rows}
        pagination={{ current: page, pageSize, total, showSizeChanger: true, onChange: (p: number, ps: number) => { setPage(p); setPageSize(ps); } }}
      />
    </div>
  );
}
