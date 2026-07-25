import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Button, Table, Tag, Modal, Form, Input, Switch, Popconfirm, Space, Typography, Tooltip, Card, Skeleton,
} from 'antd';
import {
  PlusOutlined, ReloadOutlined, EditOutlined, DeleteOutlined, EyeOutlined, VideoCameraOutlined,
} from '@ant-design/icons';
import { ColumnsType } from 'antd/es/table';
import api from '../api';
import { useRoomStore } from '../stores/roomStore';

interface Room {
  id: string;
  name: string;
  stream: string;
  app?: string;
  status: string;
  note?: string;
  fillerPath?: string | null;
  autoStart?: boolean;
  schedule?: string | null;
  [k: string]: any;
}

interface RoomInput {
  name: string;
  stream: string;
  app: string;
  fillerPath: string | null;
  autoStart: boolean;
  schedule: string | null;
}

const { Title, Text } = Typography;

const STATUS_META: Record<string, { label: string; color: string; dot: string }> = {
  live: { label: '直播中', color: 'success', dot: 'live' },
  ready: { label: '就绪', color: 'processing', dot: 'ready' },
  pending: { label: '待开播', color: 'default', dot: 'pending' },
  ended: { label: '已结束', color: 'error', dot: 'ended' },
};

const FEATURE_LABELS: Record<string, string> = {
  source: '拉源', filler: '垫片', forwards: '转推', transcode: '转码', record: '录制',
  insert: '插播', overlays: '角标', epg: '节目单', schedule: '定时', delay: '延时', audio: '音频',
  switcher: '切播', watermark: '水印',
};

export default function Rooms() {
  const rooms = useRoomStore((s) => s.rooms);
  const setRooms = useRoomStore((s) => s.setRooms);
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Room | null>(null);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm();

  const load = async () => {
    setLoading(true);
    try {
      const data: any = await api.rooms.list();
      setRooms(data);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (rooms.length === 0) void load();
    else setLoading(false);
  }, []);

  const openCreate = () => {
    setEditing(null);
    form.resetFields();
    form.setFieldsValue({ app: 'live', autoStart: false });
    setModalOpen(true);
  };

  const openEdit = (r: Room) => {
    setEditing(r);
    form.setFieldsValue({
      name: r.name,
      stream: r.stream,
      app: r.app,
      fillerPath: r.fillerPath,
      autoStart: r.autoStart,
      schedule: r.schedule,
    });
    setModalOpen(true);
  };

  const onDelete = async (id: string) => {
    await api.rooms.remove(id);
    setRooms(rooms.filter((r) => r.id !== id));
  };

  const onSave = async () => {
    const v = await form.validateFields();
    setSaving(true);
    try {
      const payload: RoomInput = {
        name: v.name,
        stream: v.stream,
        app: v.app || 'live',
        fillerPath: v.fillerPath || null,
        autoStart: !!v.autoStart,
        schedule: v.schedule || null,
      };
      if (editing) {
        const updated = await api.rooms.update(editing.id, payload);
        setRooms(rooms.map((r) => (r.id === editing.id ? updated : r)));
      } else {
        const created = await api.rooms.add(payload);
        setRooms([...rooms, created]);
      }
      setModalOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const activeCount = rooms.filter((r) => r.status === 'live').length;

  const columns: ColumnsType<Room> = [
    {
      title: '状态',
      dataIndex: 'status',
      width: 110,
      filters: Object.keys(STATUS_META).map((k) => ({ text: STATUS_META[k].label, value: k })),
      onFilter: (val, r) => r.status === val,
      render: (s: string) => {
        const m = STATUS_META[s] || STATUS_META.pending;
        return (
          <span>
            <span className={`lp-status-dot ${m.dot}`} />
            <Tag color={m.color} style={{ marginInlineStart: 2 }}>{m.label}</Tag>
          </span>
        );
      },
    },
    {
      title: '房间名称',
      dataIndex: 'name',
      render: (name: string, r) => (
        <a onClick={() => navigate(`/rooms/${r.id}`)} style={{ fontWeight: 600, color: 'var(--lp-text)' }}>
          {name}
        </a>
      ),
    },
    {
      title: '流名 / App',
      key: 'stream',
      render: (_, r) => (
        <Text code style={{ background: 'var(--lp-bg-soft)', border: '1px solid var(--lp-card-border)', color: 'var(--lp-text-secondary)' }}>
          {r.app || 'live'}/{r.stream}
        </Text>
      ),
    },
    {
      title: '功能',
      key: 'features',
      render: (_, r) =>
        Object.keys(FEATURE_LABELS)
          .filter((k) => (r as any)[k])
          .map((k) => (
            <Tag key={k} bordered={false} style={{ background: 'var(--lp-primary-light)', color: 'var(--lp-primary)', marginBottom: 2 }}>
              {FEATURE_LABELS[k]}
            </Tag>
          )),
    },
    {
      title: '备注',
      dataIndex: 'note',
      ellipsis: true,
      render: (note?: string) => <span style={{ color: 'var(--lp-text-secondary)' }}>{note || '—'}</span>,
    },
    {
      title: '操作',
      key: 'action',
      width: 180,
      fixed: 'right',
      render: (_, r) => (
        <Space size={4}>
          <Tooltip title="进入房间">
            <Button type="text" size="small" icon={<EyeOutlined />} onClick={() => navigate(`/rooms/${r.id}`)} />
          </Tooltip>
          <Tooltip title="编辑">
            <Button type="text" size="small" icon={<EditOutlined />} onClick={() => openEdit(r)} />
          </Tooltip>
          <Popconfirm title="确认删除该房间？" onConfirm={() => onDelete(r.id)} okText="删除" cancelText="取消" okButtonProps={{ danger: true }}>
            <Tooltip title="删除">
              <Button type="text" size="small" danger icon={<DeleteOutlined />} />
            </Tooltip>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, flexWrap: 'wrap', gap: 12 }}>
        <div>
          <Title level={4} style={{ margin: 0 }}>直播间管理</Title>
          <Text type="secondary">共 {rooms.length} 个房间 · {activeCount} 路直播中</Text>
        </div>
        <Space>
          <Button icon={<ReloadOutlined />} onClick={load}>刷新</Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>新建房间</Button>
        </Space>
      </div>

      <Card styles={{ body: { padding: 0 } }} className="lp-content-card">
        {loading ? (
          <div style={{ padding: 16 }}>
            <Skeleton active paragraph={{ rows: 6 }} />
          </div>
        ) : (
          <Table<Room>
            rowKey="id"
            columns={columns}
            dataSource={rooms}
            scroll={{ x: 760 }}
            pagination={{ pageSize: 10, hideOnSinglePage: true, showSizeChanger: false }}
            size="middle"
          />
        )}
      </Card>

      <Modal
        title={editing ? `编辑房间 · ${editing.name}` : '新建直播间'}
        open={modalOpen}
        onOk={onSave}
        onCancel={() => setModalOpen(false)}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        destroyOnClose
      >
        <Form form={form} layout="vertical" style={{ marginTop: 12 }}>
          <Form.Item name="name" label="房间名称" rules={[{ required: true, message: '请输入房间名称' }]}>
            <Input placeholder="例如：新闻综合频道" />
          </Form.Item>
          <Form.Item name="stream" label="流名 (stream)" rules={[{ required: true, message: '请输入流名' }]}>
            <Input placeholder="例如：news_main" />
          </Form.Item>
          <Form.Item name="app" label="App" rules={[{ required: true, message: '请输入 App' }]}>
            <Input placeholder="live" />
          </Form.Item>
          <Form.Item name="fillerPath" label="垫片素材路径（可选）">
            <Input placeholder="例如：shared/loop.mp4" />
          </Form.Item>
          <Form.Item name="schedule" label="定时 (cron，可选)" tooltip="例如：0 20 * * * 表示每天 20:00 自动开播">
            <Input placeholder="分 时 日 月 周" />
          </Form.Item>
          <Form.Item name="autoStart" label="创建后自动开播" valuePropName="checked">
            <Switch />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
