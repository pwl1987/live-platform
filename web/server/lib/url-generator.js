// 推拉流地址生成器
// 支持双 IP 输出：
//   - internal: 同子网/本机直连用（ip 来自 SERVER_IP_INTERNAL 或 SERVER_IP）
//   - public:   经防火墙端口映射后外网用（ip 来自 SERVER_IP_PUBLIC）
//   - 默认兼容：取第一个非空作为 legacy 'publish'/'play'
export function generateUrls(app, stream, params = {}) {
  const internalIp = process.env.SERVER_IP_INTERNAL || process.env.SERVER_IP || '127.0.0.1';
  const publicIp = process.env.SERVER_IP_PUBLIC || process.env.SERVER_IP || internalIp;
  const httpPort = process.env.ZLM_HTTP_PORT_PUB || '8092';
  const rtmpPort = process.env.ZLM_RTMP_PORT || '1935';
  const rtspPort = process.env.ZLM_RTSP_PORT || '8554';
  const webrtcPort = httpPort;  // WHEP/WHIP 走 HTTP 端口
  const srtPort = process.env.ZLM_SRT_PORT || '10080';

  app = app || 'live';
  stream = stream || 'livestream';

  const query = params.token ? `?token=${params.token}` : '';

  // 给定 IP 生成完整地址
  function urlsFor(ip) {
    return {
      rtmp: `rtmp://${ip}:${rtmpPort}/${app}/${stream}${query}`,
      rtsp: `rtsp://${ip}:${rtspPort}/${app}/${stream}${query}`,
      srt: `srt://${ip}:${srtPort}?streamid=#!::r=${app}/${stream},m=publish${params.token ? `,token=${params.token}` : ''}`,
    };
  }
  function playUrlsFor(ip) {
    return {
      rtmp: `rtmp://${ip}:${rtmpPort}/${app}/${stream}${query}`,
      rtsp: `rtsp://${ip}:${rtspPort}/${app}/${stream}${query}`,
      'http-flv': `http://${ip}:${httpPort}/${app}/${stream}.flv${query}`,
      hls: `http://${ip}:${httpPort}/${app}/${stream}/hls.m3u8${query}`,
      'http-ts': `http://${ip}:${httpPort}/${app}/${stream}.ts${query}`,
      webrtc: `http://${ip}:${webrtcPort}/index/api/webrtc.app=live&stream=${stream}&type=play`,
      srt: `srt://${ip}:${srtPort}?streamid=#!::r=${app}/${stream},m=request${params.token ? `,token=${params.token}` : ''}`,
    };
  }

  // 双 IP 输出
  const internalPublish = urlsFor(internalIp);
  const internalPlay = playUrlsFor(internalIp);
  const publicPublish = urlsFor(publicIp);
  const publicPlay = playUrlsFor(publicIp);

  return {
    // 双 IP 段（推荐用法）
    internal: {
      ip: internalIp,
      publish: internalPublish,
      play: internalPlay,
    },
    public: {
      ip: publicIp,
      publish: publicPublish,
      play: publicPlay,
    },
    // 兼容旧字段：取 public 作为默认（对外推流场景更常见）
    publish: publicPublish,
    play: publicPlay,
  };
}