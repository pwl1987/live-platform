import { useState } from 'react';
import { Card, Input, Select, Space, Typography } from 'antd';
import { PlayCircleOutlined } from '@ant-design/icons';
import UnifiedPlayer, { Proto } from '../components/Player/UnifiedPlayer';

export default function Player() {
  const [app, setApp] = useState('live');
  const [stream, setStream] = useState('livestream');
  const [proto, setProto] = useState<Proto>('http-flv');
  const [active, setActive] = useState(false);

  return (
    <div style={{ maxWidth: 960, margin: '0 auto' }}>
      <Card
        title="播放器"
        extra={
          <Space>
            <Input addonBefore="app" value={app} onChange={(e) => setApp(e.target.value)} style={{ width: 180 }} />
            <Input addonBefore="stream" value={stream} onChange={(e) => setStream(e.target.value)} style={{ width: 220 }} />
            <Select<Proto>
              value={proto}
              onChange={setProto}
              style={{ width: 130 }}
              options={[
                { value: 'http-flv', label: 'HTTP-FLV' },
                { value: 'hls', label: 'HLS' },
                { value: 'webrtc', label: 'WebRTC' },
              ]}
            />
            <a
              style={{ color: 'var(--lp-primary)', cursor: 'pointer' }}
              onClick={() => setActive((v) => !v)}
            >
              <PlayCircleOutlined /> {active ? '停止' : '播放'}
            </a>
          </Space>
        }
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          单播放器（UnifiedPlayer）：切换协议自动重建连接，断流指数退避重连，地址基址由 configStore 统一解析（不再硬编码端口）。
        </Typography.Paragraph>
        {active ? (
          <UnifiedPlayer request={{ app, stream, proto }} />
        ) : (
          <div
            style={{
              height: 320,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: '#000',
              color: 'var(--lp-text-secondary)',
              borderRadius: 8,
            }}
          >
            点击「播放」开始拉流
          </div>
        )}
      </Card>
    </div>
  );
}
