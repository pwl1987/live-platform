// 推拉流地址生成器
// 支持双 IP 输出：
//   - internal: 同子网/本机直连用（ip 来自 SERVER_IP_INTERNAL 或 SERVER_IP）
//   - public:   经防火墙端口映射后外网用（ip 来自 SERVER_IP_PUBLIC）
//   - 默认兼容：取第一个非空作为 legacy 'publish'/'play'
import { getTuning } from './tuning.js';

export function generateUrls(app, stream, params = {}, cdn = getTuning().cdn) {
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

  // PGM 模式：内容源推流到主源 _src（与垫片 _filler 分离），对外拉流仍为 live/<stream>（PGM 成品）
  const pgm = !!params.pgm;
  const publishStream = pgm ? `${stream}_src` : stream;
  // 给定 IP 生成完整地址
  function urlsFor(ip) {
    return {
      rtmp: `rtmp://${ip}:${rtmpPort}/${app}/${publishStream}${query}`,
      rtsp: `rtsp://${ip}:${rtspPort}/${app}/${publishStream}${query}`,
      // WebRTC 推流（WHIP）：type=push；ZLM 默认只生成拉流(type=play)，故推流需显式给出
      webrtc: `http://${ip}:${webrtcPort}/index/api/webrtc?app=${app}&stream=${publishStream}&type=push${params.token ? `&token=${params.token}` : ''}`,
      srt: `srt://${ip}:${srtPort}?streamid=#!::r=${app}/${publishStream},m=publish${params.token ? `,token=${params.token}` : ''}`,
    };
  }
  function playUrlsFor(ip) {
    return {
      rtmp: `rtmp://${ip}:${rtmpPort}/${app}/${stream}${query}`,
      rtsp: `rtsp://${ip}:${rtspPort}/${app}/${stream}${query}`,
      'http-flv': `http://${ip}:${httpPort}/${app}/${stream}.live.flv${query}`,
      hls: `http://${ip}:${httpPort}/${app}/${stream}/hls.m3u8${query}`,
      'http-ts': `http://${ip}:${httpPort}/${app}/${stream}.live.ts${query}`,
      webrtc: `http://${ip}:${webrtcPort}/index/api/webrtc?app=${app}&stream=${stream}&type=play`,
      srt: `srt://${ip}:${srtPort}?streamid=#!::r=${app}/${stream},m=request${params.token ? `,token=${params.token}` : ''}`,
    };
  }

  // 双 IP 输出
  const internalPublish = urlsFor(internalIp);
  const internalPlay = playUrlsFor(internalIp);
  const publicPublish = urlsFor(publicIp);
  const publicPlay = playUrlsFor(publicIp);

  // CDN 回源分发（Story 3-3）：仅当 CDN_BASE_URL 配置时生成边缘节点地址
  const cdnUrls = buildCdnUrls(app, stream, params, cdn);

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
    // CDN 段仅在启用时出现（cdn 为 null 时整体不输出，保持源站直出语义）
    ...(cdnUrls ? { cdn: cdnUrls } : {}),
  };
}

// CDN 回源分发地址生成（Story 3-3 / Epic 3）
// 消费 CDN_* 命名空间：
//   CDN_BASE_URL  —— CDN 回源基址，空=源站直出（不生成 CDN 地址）
//   CDN_NODES     —— 边缘节点域名列表（逗号分隔），空=仅用 CDN_BASE_URL 的 host
//   CDN_AUTH_PARAM—— 回源鉴权 query 参数名，空=不鉴权
// CDN 仅承载可缓存/就近的 HTTP 拉流（HLS / HTTP-FLV / HTTP-TS），不含 RTMP/RTSP/SRT/WebRTC。
export function buildCdnUrls(app, stream, params = {}, cdn = getTuning().cdn) {
  const base = (cdn.CDN_BASE_URL || '').trim();
  if (!base) return null; // 空 = 源站直出，不生成 CDN 地址
  app = app || 'live';
  stream = stream || 'livestream';

  const proto = base.startsWith('https://') ? 'https' : base.startsWith('http://') ? 'http' : 'https';
  let baseHost = base;
  try { baseHost = new URL(base).host; } catch { /* 非标准 URL 时回退原串 */ }

  const nodesRaw = (cdn.CDN_NODES || '').trim();
  const edges = nodesRaw
    ? nodesRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : baseHost
      ? [baseHost]
      : [];
  if (edges.length === 0) return null;

  const authParam = (cdn.CDN_AUTH_PARAM || '').trim();
  const token = params.token || params.cdnToken || '';
  const q = authParam && token ? `?${authParam}=${token}` : '';

  const playFor = (host) => ({
    hls: `${proto}://${host}/${app}/${stream}/hls.m3u8${q}`,
    'http-flv': `${proto}://${host}/${app}/${stream}.live.flv${q}`,
    'http-ts': `${proto}://${host}/${app}/${stream}.live.ts${q}`,
  });

  return {
    enabled: true,
    baseUrl: base,
    authParam: authParam || null,
    nodes: edges,
    play: edges.map((host) => ({ node: host, ...playFor(host) })),
  };
}