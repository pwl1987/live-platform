import { useEffect, useRef, useState } from 'react';
import { Card, Input, Select, Button, Space, Typography, Tag, App } from 'antd';
import { PlayCircleOutlined, StopOutlined, ReloadOutlined } from '@ant-design/icons';
import flvjs from 'flv.js';
import Hls from 'hls.js';

export default function Player() {
  const { message } = App.useApp();
  const [app, setApp] = useState('live');
  const [stream, setStream] = useState('livestream');
  const [proto, setProto] = useState('http-flv');
  const [playing, setPlaying] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const playerRef = useRef<any>(null);

  const stop = () => {
    if (playerRef.current) { try { playerRef.current.destroy(); } catch {} playerRef.current = null; }
    if (videoRef.current) videoRef.current.srcObject = null;
    setPlaying(false);
  };

  const play = async () => {
    stop();
    const v = videoRef.current;
    if (!v) return;
    const ip = window.location.hostname;
    const httpPort = '8092';
    let url = '';
    try {
      if (proto === 'http-flv') {
        url = `http://${ip}:${httpPort}/${app}/${stream}.flv`;
        if (flvjs.isSupported()) {
          playerRef.current = flvjs.createPlayer({ type: 'flv', isLive: true, url });
          playerRef.current.attachMediaElement(v); playerRef.current.load(); playerRef.current.play();
          setPlaying(true);
        }
      } else if (proto === 'hls') {
        url = `http://${ip}:${httpPort}/${app}/${stream}/hls.m3u8`;
        if (v.canPlayType('application/vnd.apple.mpeg.url')) { v.src = url; v.play(); }
        else if (Hls.isSupported()) { const hls = new Hls(); hls.loadSource(url); hls.attachMedia(v); playerRef.current = { destroy: () => hls.destroy() }; }
        setPlaying(true);
      } else if (proto === 'webrtc') {
        await playWebRTC(ip, app, stream, v); setPlaying(true);
      }
      message.success(`正在播放: ${app}/${stream}`);
    } catch (e: any) { message.error('播放失败: ' + e.message); }
  };

  async function playWebRTC(ip: string, app: string, stream: string, v: HTMLVideoElement) {
    const pc = new RTCPeerConnection();
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    pc.ontrack = (e) => { v.srcObject = e.streams[0]; };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const res = await fetch(`http://${ip}:8092/index/api/webrtc?app=${app}&stream=${stream}&type=play`, { method: 'POST', body: offer.sdp });
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    playerRef.current = { destroy: () => pc.close() };
  }

  useEffect(() => () => stop(), []);

  const protoOptions = [
    { value: 'http-flv', label: 'HTTP-FLV（低延迟 1-3秒）', color: 'green' },
    { value: 'hls', label: 'HLS（兼容性好 5-10秒）', color: 'blue' },
    { value: 'webrtc', label: 'WebRTC（超低延迟 <1秒）', color: 'purple' },
  ];

  return (
    <div style={{ maxWidth: 900, margin: '0 auto' }}>
      {/* 控制栏 */}
      <Card className="lp-content-card" size="small" style={{ marginBottom: 16 }}>
        <Space wrap>
          <Input addonBefore="App" value={app} onChange={(e) => setApp(e.target.value)} style={{ width: 160 }} size="large" />
          <Input addonBefore="流名" value={stream} onChange={(e) => setStream(e.target.value)} style={{ width: 220 }} size="large" />
          <Select value={proto} onChange={setProto} style={{ width: 240 }} size="large" options={protoOptions} />
          <Button type="primary" size="large" icon={<PlayCircleOutlined />} onClick={play} disabled={playing}>播放</Button>
          <Button danger size="large" icon={<StopOutlined />} onClick={stop} disabled={!playing}>停止</Button>
        </Space>
      </Card>

      {/* 播放器 */}
      <Card className="lp-content-card" styles={{ body: { padding: 0 } }}
        title={<Space><PlayCircleOutlined /> 实时播放器 {playing && <Tag color="green">播放中</Tag>}</Space>}
        extra={protoOptions.find((p) => p.value === proto)?.label}>
        <div className="lp-video-wrap" style={{ borderRadius: '0 0 10px 10px' }}>
          {!playing && (
            <div style={{ position: 'absolute', inset: 0, zIndex: 2, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#666' }}>
              <PlayCircleOutlined style={{ fontSize: 64, marginBottom: 16, opacity: 0.3 }} />
              <Typography.Text style={{ color: '#666' }}>选择流并点击播放</Typography.Text>
            </div>
          )}
          <video ref={videoRef} controls autoPlay muted style={{ display: playing ? 'block' : 'none' }} />
        </div>
      </Card>

      <Typography.Text type="secondary" style={{ display: 'block', textAlign: 'center', marginTop: 12 }}>
        💡 建议优先使用 HTTP-FLV（延迟低、兼容好）。WebRTC 需浏览器支持 HTTPS 或 localhost。
      </Typography.Text>
    </div>
  );
}
