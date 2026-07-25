import { useEffect, useState } from 'react';
import { Table, Button, Popconfirm, Tag, Space, App, Typography } from 'antd';
import { ReloadOutlined, DeleteOutlined } from '@ant-design/icons';
import api from '../api';

// 审计日志页（F-08）：查看操作审计、清空日志
export default function Audit() {
  const { message } = App.useApp();
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const r: any = await api.audit.list({ limit: pageSize, offset: (page - 1) * pageSize });
      setRows(r.rows || []);
      setTotal(r.total || 0);
    } catch (e: any) {
      message.error(e.response?.data?.error || '加载失败');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, [page, pageSize]);

  const onClear = async () => {
    try {
      await api.audit.clear();
      message.success('审计日志已清空');
      setPage(1);
      load();
    } catch (e: any) {
      message.error(e.response?.data?.error || '清空失败');
    }
  };

  const statusColor = (s: number) => (s >= 500 ? 'red' : s >= 400 ? 'orange' : s >= 200 && s < 300 ? 'green' : 'default');

  const columns = [
    { title: '时间', dataIndex: 'ts', width: 170, render: (ts: number) => new Date(ts).toLocaleString('zh-CN') },
    { title: '用户', dataIndex: 'user', width: 100, render: (u: string, r: any) => u || r.role || '-' },
    { title: '方法', dataIndex: 'method', width: 70, render: (m: string) => <Tag>{m}</Tag> },
    { title: '路径', dataIndex: 'path', ellipsis: true },
    { title: '状态', dataIndex: 'status', width: 70, render: (s: number) => <Tag color={statusColor(s)}>{s}</Tag> },
    { title: 'IP', dataIndex: 'ip', width: 130 },
    {
      title: '详情',
      dataIndex: 'body',
      ellipsis: true,
      render: (b: any) => (b ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>{JSON.stringify(b)}</Typography.Text> : '-'),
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
      <Table
        rowKey="id"
        size="small"
        loading={loading}
        columns={columns as any}
        dataSource={rows}
        pagination={{ current: page, pageSize, total, showSizeChanger: true, onChange: (p: number, ps: number) => { setPage(p); setPageSize(ps); } }}
      />
    </div>
  );
}
