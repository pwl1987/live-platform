import { useEffect, useState } from 'react';
import { Card, Upload, Table, Button, App, Tabs, Tag, Empty, type UploadProps } from 'antd';
import { ReloadOutlined, VideoCameraOutlined, FileImageOutlined, LoadingOutlined, LinkOutlined } from '@ant-design/icons';
import api from '../api';

function fmtSize(b: number) {
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(b) / Math.log(1024));
  return (b / Math.pow(1024, i)).toFixed(1) + ' ' + u[i];
}

interface MediaItem {
  name: string;
  size?: number;
  mtime?: number;
  path?: string;
  [k: string]: unknown;
}
interface MediaData {
  videos: MediaItem[];
  images: MediaItem[];
  overlays: MediaItem[];
}

export default function Media() {
  const { message } = App.useApp();
  const [activeTab, setActiveTab] = useState('videos');
  const [data, setData] = useState<MediaData>({ videos: [], images: [], overlays: [] });
  const [, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);

  const load = async () => {
    setLoading(true);
    try { setData((await api.media.list('all')).data); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  const uploadProps: UploadProps = {
    showUploadList: false,
    multiple: true,
    customRequest: async (req) => {
      setUploading(true);
      const f = req.file as File;
      try {
        await api.media.upload(f, activeTab === 'overlays' ? 'overlay' : undefined, (p) => req.onProgress?.({ percent: p }));
        message.success(`${f.name} 上传成功`);
        load();
      } catch { message.error('上传失败'); }
      finally { setUploading(false); }
    },
  };

  const columns = [
    { title: '文件名', dataIndex: 'name', render: (n: string, r: MediaItem) => (
      <span><span style={{ marginRight: 8 }}>{r.path?.includes('image') || r.path?.includes('overlay') ? <FileImageOutlined /> : <VideoCameraOutlined />}</span>{n}</span>
    )},
    { title: '大小', dataIndex: 'size', render: fmtSize, width: 100 },
    { title: '修改时间', dataIndex: 'mtime', render: (t: number) => new Date(t).toLocaleString('zh-CN'), width: 180 },
  ];

  const tabItems = [
    { key: 'videos', label: <span><VideoCameraOutlined /> 视频 ({data.videos?.length || 0})</span>, children: (
      <Table size="small" rowKey="name" columns={columns} dataSource={data.videos} pagination={{ pageSize: 10 }} locale={{ emptyText: <Empty description="暂无视频" /> }} />
    )},
    { key: 'images', label: <span><FileImageOutlined /> 图片 ({data.images?.length || 0})</span>, children: (
      <Table size="small" rowKey="name" columns={columns} dataSource={data.images} pagination={{ pageSize: 10 }} locale={{ emptyText: <Empty description="暂无图片" /> }} />
    )},
    { key: 'overlays', label: <span><Tag color="purple">角标</Tag> ({data.overlays?.length || 0})</span>, children: (
      <Table size="small" rowKey="name" columns={columns} dataSource={data.overlays} pagination={{ pageSize: 10 }} locale={{ emptyText: <Empty description="暂无角标素材（上传 PNG 透明底图片）" /> }} />
    )},
  ];

  return (
    <div>
      {/* 上传区域 */}
      <Card className="lp-content-card" style={{ marginBottom: 16 }}>
        <Upload.Dragger {...uploadProps} style={{ padding: 16, background: 'var(--lp-bg-soft)', borderRadius: 10, border: '2px dashed var(--lp-card-border)' }}>
          <p style={{ fontSize: 40, color: 'var(--lp-primary)', marginBottom: 8 }}>{uploading ? <LoadingOutlined /> : <LinkOutlined />}</p>
          <p style={{ fontSize: 15, fontWeight: 500, marginBottom: 4 }}>{uploading ? '上传中...' : '点击或拖拽文件到此区域上传'}</p>
          <p style={{ color: 'var(--lp-text-secondary)', fontSize: 12 }}>支持视频(mp4/mkv)、图片(jpg/png)、角标素材(上传到"角标"Tab时自动归类) · 最大 2GB</p>
        </Upload.Dragger>
      </Card>

      {/* 文件列表 */}
      <Card className="lp-content-card" extra={<Button icon={<ReloadOutlined />} onClick={load}>刷新</Button>}>
        <Tabs activeKey={activeTab} onChange={setActiveTab} items={tabItems} />
      </Card>
    </div>
  );
}
