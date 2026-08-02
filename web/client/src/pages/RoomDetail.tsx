import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { Tabs, Button, Tag, Card, Space, App, Spin, Descriptions, Input, Modal, Form, Select, Switch, Empty, InputNumber, Table, List, Popconfirm, Alert, Row, Col, Steps, Progress, Segmented } from 'antd';
import { ColumnsType } from 'antd/es/table';
import { ArrowLeftOutlined, CheckCircleOutlined, PlayCircleOutlined, StopOutlined, ReloadOutlined, PlusOutlined, DeleteOutlined, CopyOutlined, ApiOutlined, GlobalOutlined, SwapOutlined, SaveOutlined, SettingOutlined, SoundOutlined, RetweetOutlined, TagOutlined, CalendarOutlined, ScheduleOutlined, VideoCameraOutlined, DesktopOutlined, AlertOutlined, FieldTimeOutlined, ScanOutlined, RollbackOutlined } from '@ant-design/icons';
import api from '../api';
import { copyText } from '../utils/clipboard';
import { TimePickerSS, MediaPicker, CronTimePicker, RECORD_MODES, TRANSCODE_PRESETS } from '../components/Pickers';
import SmoothPlayer from '../components/Player/SmoothPlayer';
import StreamAddress from '../components/StreamAddress';
import { useConfigStore, resolvePlayBase } from '../stores/configStore';
import { useRoomStore } from '../stores/roomStore';
import ReconcilePanel from '../components/ReconcilePanel';
import { buildSourceConfig } from '../lib/sourceConfig';
import type { ApiError } from '../types';

interface MediaItem { name: string; path?: string; size?: number; [k: string]: unknown; }
interface MediaData { videos?: MediaItem[]; images?: MediaItem[]; overlays?: MediaItem[]; }
interface RoomOverlay { id: string; type: string; name: string; config?: unknown; }
interface CheckResult { valid?: boolean; error?: string; info?: { video?: { width?: number; height?: number } } }
interface QualityCheckItem { status?: string; label?: string; message?: string; detail?: Record<string, unknown> }
interface QualityReport { overall?: string; score?: number; checkedAt?: string; url?: string; checks?: QualityCheckItem[] }
interface QualityItem { score?: number }
interface RoomSource {
  mode?: string; type?: string; url?: string; urls?: string[];
  autoRetry?: boolean;
  failover?: { enabled?: boolean; strategy?: string; autoRevert?: boolean };
  usingBackup?: boolean;
}
interface RoomFiller { type?: string; file?: string; text?: string }
interface RoomInsert { adFile?: string; mode?: string; schedule?: string; active?: boolean }
interface RoomForward { id?: string; name?: string; schema?: string; url: string; useTranscode?: boolean }
interface RoomRecord { mode?: string; rename?: string; useTranscode?: boolean; startCron?: string; stopCron?: string }
interface RoomTranscode {
  active?: boolean; codec?: string; profile?: string; resolution?: string;
  vbitrate?: number; fps?: number; gop?: number; acodec?: string; ar?: number;
  preset?: string; customArgs?: string;
}
interface RoomDelay { delaySec?: number; active?: boolean; hlsTime?: number; listSize?: number }
interface RoomAudioConfig { mode?: string; I?: number }
interface RoomAudio { active?: boolean; config?: RoomAudioConfig }
interface RoomSwitcher { mainUrl?: string; backupUrl?: string; slateText?: string; autoFailover?: boolean; current?: number | null }
interface RoomEpgProgram { id?: string | number; startTime?: string; endTime?: string; name?: string; file?: string }
interface RoomEpg { programs?: RoomEpgProgram[]; loop?: string; [k: string]: unknown }
// 房间文档为后端定义的异构载荷，前端无逐字段类型契约；用可选字段 + 索引签名覆盖动态部分
interface RoomView {
  id: string; name: string; status: string; app?: string; stream?: string;
  source?: RoomSource; filler?: RoomFiller; insert?: RoomInsert; overlays?: RoomOverlay[];
  forwards?: RoomForward[]; record?: RoomRecord; transcode?: RoomTranscode;
  delay?: RoomDelay; audio?: RoomAudio; switcher?: RoomSwitcher; epg?: RoomEpg;
  schedule?: unknown; liveStartedAt?: string | number;
  pgmMap?: number;          // 0=主源(_src) 1=垫片(_filler)；当前对外输出
  pgmLock?: 'auto' | 'filler' | 'src';  // 信号锁定：auto=自动切源 | filler=锁定垫片 | src=锁定主源
  primaryOnline?: boolean;  // 主源(_src)是否在线
  [k: string]: unknown;
}

const STATUS_META: Record<string, { label: string; color: string; dot: string; text: string; desc: string }> = {
  pending: { label: '未开始', color: 'default', dot: 'pending', text: 'var(--lp-text-secondary)', desc: '房间已创建，等待配置就绪' },
  ready:   { label: '预直播', color: 'processing', dot: 'ready', text: 'var(--lp-primary)', desc: '已就绪，正在推送垫片预告，观众可拉流' },
  live:    { label: '直播中', color: 'success', dot: 'live', text: 'var(--lp-success)', desc: '正式直播中' },
  ended:   { label: '已结束', color: 'error', dot: 'ended', text: 'var(--lp-danger)', desc: '本场已结束，可重新准备' },
};

export default function RoomDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { message } = App.useApp();
  // Tab 深链（UX-DR-06）：当前 tab 由 URL ?tab= 决定，刷新/分享可定位
  const activeTab = searchParams.get('tab') || 'overview';
  // 房间状态收口到 roomStore（AD-17-P3）：页面级状态不再用 prop 透传，轮询用 applyRoomPatch 跳过编辑中字段
  const room = useRoomStore((s) => s.current) as RoomView | null;
  const setRoom = useRoomStore((s) => s.setCurrent);
  const applyRoomPatch = useRoomStore((s) => s.applyRoomPatch);
  const [media, setMedia] = useState<MediaData>({});
  const [overlayList, setOverlayList] = useState<RoomOverlay[]>([]);
  const [loading, setLoading] = useState(false);


  const load = async (full = false) => {
    if (full) setLoading(true);
    try {
      // 首次加载：拉全部数据；轮询只刷新房间状态（避免重复请求 + 避免偶发失败跳转）
      if (full) {
        const [rr, mm, oo] = await Promise.all([api.rooms.get(id!), api.media.list('all'), api.overlays.list()]);
        setRoom(rr.data); setMedia(mm.data); setOverlayList(oo.data);
      } else {
        const r = await api.rooms.get(id!);
        applyRoomPatch(r.data); // 轮询增量合并，跳过正在编辑的字段（修复 F-06 轮询覆盖输入）
      }
    } catch (e) {
      const err = e as ApiError;
      // 仅在房间确实不存在（404）时跳转，其他错误（如网络抖动）不跳转
      if (err.response?.status === 404) { message.error('房间不存在'); navigate('/rooms'); }
    } finally { setLoading(false); }
  };
  useEffect(() => {
    load(true);  // 首次完整加载
    const t = setInterval(() => load(false), 5000);  // 轮询只刷房间
    return () => clearInterval(t);
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps -- load 为数据获取回调，依赖 id 触发，故意不重复加入

  if (loading || !room) return <div style={{ textAlign: 'center', padding: 60 }}><Spin /></div>;
  const sm = STATUS_META[room.status] || STATUS_META.pending;  // 兜底防 undefined

  const act = async (fn: string) => {
    try {
      const actions: Record<string, (roomId: string) => Promise<unknown>> = { ready: api.rooms.ready, start: api.rooms.start, stop: api.rooms.stop, reset: api.rooms.reset, rollbackReady: api.rooms.rollbackReady, rollbackPending: api.rooms.rollbackPending };
      await actions[fn](id!);
      message.success('操作成功'); load();
    }
    catch (e) {
      const err = e as ApiError;
      message.error(err.response?.data?.error || '操作失败');
    }
  };
  const saveFeature = async (f: string, c: object) => { await api.rooms.setFeature(id!, f, c); message.success('已保存'); load(); };

  return (
    <div>
      {/* 面包屑 + 标题 */}
      <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <Space>
          <Button type="text" size="small" icon={<ArrowLeftOutlined />} onClick={() => navigate('/rooms')} />
          <span style={{ color: 'var(--lp-text-dim)', fontSize: 13 }}>直播间管理</span>
          <span style={{ color: 'var(--lp-card-border)' }}>/</span>
          <span style={{ fontWeight: 600, fontSize: 16 }}>{room.name}</span>
          <span className={`lp-status-dot ${sm.dot}`} />
          <Tag color={sm.color} style={{ marginLeft: 0 }}>{sm.label}</Tag>
          <Tag style={{ fontSize: 11 }}>{room.stream}</Tag>
        </Space>
      </div>

      {/* 动态状态提示 */}
      <Alert type={room.status === 'live' ? 'success' : room.status === 'ready' ? 'info' : room.status === 'ended' ? 'warning' : 'info'}
        showIcon message={sm.desc} style={{ marginBottom: 12, borderRadius: 8 }} />

      <Tabs activeKey={activeTab} onChange={(key) => setSearchParams({ tab: key }, { replace: true })} items={[
        { key: 'overview', label: '概览', children: <OverviewTab room={room} onAct={act} onSave={saveFeature} reload={load} /> },
        { key: 'source', label: '内容源', children: <SourceTab room={room} onSave={saveFeature} /> },
        { key: 'filler', label: '垫片', children: <FillerTab room={room} media={media} onSave={saveFeature} /> },
        { key: 'insert', label: '插播', children: <InsertTab room={room} media={media} onSave={saveFeature} /> },
        { key: 'epg', label: '编排播出', children: <EpgTab roomId={room.id} /> },
        { key: 'overlays', label: '角标', children: <OverlayTab room={room} overlayList={overlayList} onSave={saveFeature} /> },
        { key: 'forwards', label: '转推', children: <ForwardsTab room={room} onSave={saveFeature} /> },
        { key: 'record', label: '录制', children: <RecordTab room={room} onSave={saveFeature} /> },
        { key: 'transcode', label: '转码', children: <TranscodeTab room={room} onSave={saveFeature} /> },
        { key: 'delay', label: '延时播出', children: <DelayTab roomId={room.id} stream={room.stream} delay={room.delay} /> },
        { key: 'audio', label: '音频处理', children: <AudioTab roomId={room.id} stream={room.stream} audio={room.audio} /> },
        { key: 'switcher', label: '紧急切播', children: <SwitcherTab roomId={room.id} stream={room.stream} switcher={room.switcher} pgm={!!room.filler} /> },
        { key: 'reconcile', label: '对账', children: <ReconcilePanel roomId={room?.id} stream={room?.stream} /> },
      ]} />
    </div>
  );
}

// ============ 概览：状态按钮 + 播放器 + 定时 ============
function OverviewTab({ room, onAct, onSave, token, reload }: { room: RoomView; onAct: (fn: string) => void; onSave: (f: string, c: object) => void; token?: string; reload?: () => void }) {
  const { message } = App.useApp();
  const [previewUrl, setPreviewUrl] = useState<string | undefined>();
  // PGM 切换后递增 epoch 强制 SmoothPlayer 同 URL 重连（URL 不变但流内容已变）
  const [pgmEpoch, setPgmEpoch] = useState(0);
  // 房间首页一键开关各功能（FR：所有功能首页可点击开启/关闭）
  const onToggleFeature = async (key: string, checked: boolean) => {
    try {
      await api.rooms.toggleFeature(room.id, key, checked);
      reload?.();
      message.success(checked ? `已开启 ${key}` : `已关闭 ${key}`);
    } catch (e) {
      const err = e as { response?: { data?: { error?: string } }; message?: string };
      message.error(err.response?.data?.error || err.message || '操作失败');
    }
  };
  // 预直播/直播信号锁定（auto/filler/src）：手动覆盖 PGM 自动切源
  const onSetPgmLock = async (lock: 'auto' | 'filler' | 'src') => {
    try {
      const res = await api.rooms.setPgmLock(room.id, lock);
      // 用 POST 返回的最新房间数据直接更新 store，无需等待轮询/二次 GET（修复：切换后 UI 即刻生效）
      if (res?.data) applyRoomPatch(res.data);
      // PGM 切换后强制预览重连：URL 不变但流内容已变，递增 epoch 触发 SmoothPlayer 同 URL 预加载
      setPgmEpoch(e => e + 1);
      message.success('信号锁定已更新');
    } catch (e) {
      const err = e as { response?: { data?: { error?: string } }; message?: string };
      message.error(err.response?.data?.error || err.message || '操作失败');
    }
  };
  const playBaseUrl = useConfigStore((s) => s.playBaseUrl);
  const zlmHttpPort = useConfigStore((s) => s.zlmHttpPort);
  const addEditingField = useRoomStore((s) => s.addEditingField);
  const removeEditingField = useRoomStore((s) => s.removeEditingField);
  const applyRoomPatch = useRoomStore((s) => s.applyRoomPatch);
  const playBase = resolvePlayBase({ playBaseUrl, zlmHttpPort });
  const [schedOpen, setSchedOpen] = useState(false);
  useEffect(() => { if (schedOpen) addEditingField('schedule'); else removeEditingField('schedule'); }, [schedOpen, addEditingField, removeEditingField]);
  const [schedForm] = Form.useForm();
  // 信号质检（Story 5-1 / FR-F-11）+ SSE 实时进度（Epic 5 深化）
  const [qOpen, setQOpen] = useState(false);
  const [qLoading, setQLoading] = useState(false);
  const [qReport, setQReport] = useState<QualityReport | null>(null);
  const [qError, setQError] = useState<string | null>(null);
  const [qStage, setQStage] = useState('');
  const [qPercent, setQPercent] = useState(0);
  const [qHistory, setQHistory] = useState<QualityItem[]>([]);
  const qEsRef = useRef<EventSource | null>(null);
  const qDoneRef = useRef(false);
  const closeQualityStream = () => { try { qEsRef.current?.close(); } catch { /* noop */ } qEsRef.current = null; };
  const runQuality = () => {
    closeQualityStream();
    qDoneRef.current = false;
    setQOpen(true); setQLoading(true); setQError(null); setQReport(null); setQStage(''); setQPercent(0); setQHistory([]);
    const es = new EventSource(api.rooms.quality.streamUrl(room.id!));
    qEsRef.current = es;
    es.addEventListener('progress', (e: MessageEvent) => {
      try { const d = JSON.parse(e.data); setQStage(d.message || d.stage || ''); setQPercent(Number(d.percent) || 0); } catch { /* noop */ }
    });
    es.addEventListener('done', (e: MessageEvent) => {
      try {
        const d = JSON.parse(e.data);
        qDoneRef.current = true;
        setQReport(d.report); setQHistory(d.history || []); setQLoading(false); closeQualityStream();
      } catch { /* noop */ }
    });
    es.addEventListener('error', () => {
      if (qDoneRef.current) return; // 正常结束后的连接关闭，忽略
      setQError('质检连接中断或服务异常'); setQLoading(false); closeQualityStream();
    });
  };
  const closeQualityModal = () => { closeQualityStream(); qDoneRef.current = true; setQOpen(false); };
  // ?quality=1 自动打开质检（批量「查看」跳转），且卸载时关闭 SSE
  const [qualitySP] = useSearchParams();
  const qualityAutoRef = useRef(false);
  useEffect(() => () => { try { qEsRef.current?.close(); } catch { /* noop */ } }, []);
  useEffect(() => {
    if (qualitySP.get('quality') === '1' && !qualityAutoRef.current) {
      qualityAutoRef.current = true;
      runQuality();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- 仅挂载时按需触发一次质量巡检，qualitySP/runQuality 身份稳定
  const localSm = STATUS_META[room.status] || STATUS_META.pending;
  // 是否已有可播放的流：live 必有流（源推流或 fillerActive 兜底）；
  // ready 仅当配置了垫片（filler）时才有常驻预告流。其余（pending/ended/ready 但无 filler）ZLM 上无流，
  // 不应盲目拉流，否则 http-flv 请求 404 刷屏（见 docs/报错.md）。
  const hasPlayable = room.status === 'live' || (room.status === 'ready' && !!room.filler);
  const liveDuration = room.liveStartedAt ? Math.floor((Date.now() - new Date(room.liveStartedAt).getTime()) / 1000) : 0;

  // 功能状态网格
  const features = [
    { key: 'source', label: '内容源', icon: <GlobalOutlined />, active: room.source?.mode },
    { key: 'filler', label: '垫片', icon: <VideoCameraOutlined />, active: room.filler },
    { key: 'forwards', label: '转推', icon: <SwapOutlined />, active: room.forwards?.length },
    { key: 'record', label: '录制', icon: <SaveOutlined />, active: room.record?.mode },
    { key: 'transcode', label: '转码', icon: <SettingOutlined />, active: room.transcode },
    { key: 'delay', label: '延时', icon: <FieldTimeOutlined />, active: room.delay?.active },
    { key: 'audio', label: '音频', icon: <SoundOutlined />, active: room.audio?.active },
    { key: 'switcher', label: '切播', icon: <RetweetOutlined />, active: room.switcher },
    { key: 'overlays', label: '角标', icon: <TagOutlined />, active: room.overlays?.length },
    { key: 'epg', label: 'EPG', icon: <CalendarOutlined />, active: room.epg?.programs?.length },
  ];

  return (
    <div>
      {/* 控制权重翻转（Story 4-5）：主播出控制置顶醒目，状态与次级配置弱化 */}
      <div className="lp-control-bar">
        <div className="lp-control-bar__status">
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className={`lp-status-dot ${localSm.dot}`} style={{ width: 10, height: 10 }} />
            <span style={{ fontWeight: 600 }}>{localSm.label}</span>
          </span>
          <span className="sub">
            {room.app || 'live'}/{room.stream}
            {room.status === 'live' ? ` · 已播出 ${Math.floor(liveDuration / 60)}分${liveDuration % 60}秒` : ` · ${localSm.desc}`}
          </span>
        </div>
        <div className="lp-control-bar__spacer" />
        {room.status === 'pending' && <Button type="primary" className="lp-control-btn" icon={<CheckCircleOutlined />} onClick={() => onAct('ready')}>准备就绪</Button>}
        {room.status === 'ready' && (
          <>
            <Button type="primary" className="lp-control-btn" style={{ background: 'linear-gradient(135deg, var(--lp-success), color-mix(in srgb, var(--lp-success) 65%, #000))', border: 'none' }} icon={<PlayCircleOutlined />} onClick={() => onAct('start')}>启动直播</Button>
            <Popconfirm title="回退到未开始？" description="将停止垫片，房间回到未开始（配置保留，可重新准备）" okText="回退" onConfirm={() => onAct('rollbackPending')}>
              <Button className="lp-control-btn" icon={<RollbackOutlined />}>回退到未开始</Button>
            </Popconfirm>
          </>
        )}
        {room.status === 'live' && (
          <>
            <Popconfirm title="回退到预直播？" description="停掉直播，保留房间配置与垫片，可再次启动" okText="回退" onConfirm={() => onAct('rollbackReady')}>
              <Button className="lp-control-btn" icon={<RollbackOutlined />}>回退到预直播</Button>
            </Popconfirm>
            <Popconfirm title="结束直播？" description="将停止当前播出并清理全部功能" okText="结束" okButtonProps={{ danger: true }} onConfirm={() => onAct('stop')}>
              <Button danger className="lp-control-btn" icon={<StopOutlined />}>结束直播</Button>
            </Popconfirm>
          </>
        )}
        {room.status === 'ended' && (
          <Popconfirm title="重新准备？" description="将清空当前房间状态并重置为待准备" okText="重置" onConfirm={() => onAct('reset')}>
            <Button className="lp-control-btn" icon={<ReloadOutlined />}>重新准备</Button>
          </Popconfirm>
        )}
        <Button icon={<ScheduleOutlined />} onClick={() => setSchedOpen(true)}>定时播出</Button>
        <Button icon={<ScanOutlined />} onClick={runQuality} loading={qLoading}>信号质检</Button>
      </div>

      {/* 一键信号质检报告（Story 5-1）+ SSE 进度（Epic 5 深化）*/}
      <Modal
        title={<Space size={6}><ScanOutlined />信号质检报告{room.status === 'live' ? <Tag color="red">LIVE</Tag> : null}</Space>}
        open={qOpen}
        onCancel={closeQualityModal}
        footer={[
          <Button key="rerun" type="primary" icon={<ScanOutlined />} loading={qLoading} onClick={runQuality}>重新检测</Button>,
          <Button key="close" onClick={closeQualityModal}>关闭</Button>,
        ]}
        width={680}
      >
        {qLoading ? (
          <div style={{ textAlign: 'center', padding: 36 }}>
            <Progress percent={qPercent} status="active" strokeColor={{ from: 'var(--lp-primary)', to: '#36cfc9' }} />
            <div style={{ marginTop: 10, color: 'var(--lp-text-secondary)', fontSize: 13 }}>{qStage || '正在执行…'}</div>
          </div>
        ) : qError ? (
          <Alert type="error" showIcon message="质检失败" description={qError} />
        ) : qReport ? (
          <QualityReportView report={qReport} history={qHistory} />
        ) : (
          <div style={{ textAlign: 'center', padding: 40, color: 'var(--lp-text-dim)' }}>点击「重新检测」开始信号质检</div>
        )}
      </Modal>

      {/* 房间状态步骤条：直观展示四态机 pending→ready→live→ended（UX-DR-06） */}
      <Steps
        size="small"
        current={['pending', 'ready', 'live', 'ended'].indexOf(room.status)}
        status={room.status === 'ended' ? 'error' : 'process'}
        items={[
          { title: '未开始' },
          { title: '预直播' },
          { title: '直播中' },
          { title: '已结束' },
        ]}
        style={{ marginBottom: 16 }}
      />
      {/* 播出控制台 + 预览（左右布局） */}
      <Row gutter={16} style={{ marginBottom: 16 }}>
        {/* 左：控制台 */}
        <Col xs={24} lg={10}>
          <Card className="lp-content-card" style={{ height: '100%' }} styles={{ body: { padding: 24 } }}>
            {/* 状态指示 */}
            <div style={{ textAlign: 'center', marginBottom: 24 }}>
              <span className={`lp-status-dot ${localSm.dot}`} style={{ width: 14, height: 14, display: 'inline-block', verticalAlign: 'middle' }} />
              <span style={{ fontSize: 24, fontWeight: 700, marginLeft: 8, color: localSm.text }}>{localSm.label}</span>
              {room.status === 'live' && <div style={{ color: 'var(--lp-text-secondary)', fontSize: 13, marginTop: 4 }}>已播出 {Math.floor(liveDuration/60)}分{liveDuration%60}秒</div>}
            </div>
            {/* 预直播信号选择：仅当配置了垫片且主源(_src)已上线时，由运营手动决定对外输出垫片还是外来直播源 */}
            {room.filler && room.primaryOnline && (
              <div style={{ borderTop: '1px solid var(--lp-card-border)', paddingTop: 16, marginBottom: 16 }}>
                <div style={{ fontSize: 13, color: 'var(--lp-text-secondary)', marginBottom: 10 }}>
                  当前对外信号
                  {room.status === 'ready' && <Tag color="blue" style={{ marginLeft: 6 }}>预直播</Tag>}
                </div>
                <Segmented
                  block
                  value={room.pgmLock || 'auto'}
                  onChange={(v) => onSetPgmLock(v as 'auto' | 'filler' | 'src')}
                  options={[
                    { label: '自动', value: 'auto' },
                    { label: '垫片', value: 'filler' },
                    { label: '外来直播源', value: 'src' },
                  ]}
                />
                <div style={{ fontSize: 12, color: 'var(--lp-text-dim)', marginTop: 8, lineHeight: 1.6 }}>
                  {room.pgmLock === 'filler' ? '已锁定垫片：主源上线也不会自动切换。' :
                   room.pgmLock === 'src' ? '已锁定外来直播源：优先输出主源，主源断开时安全降级垫片。' :
                   '自动：跟随主源在线状态自动切源（主源上线即切到外来直播源）。'}
                </div>
              </div>
            )}
            {/* 功能状态网格（主控制已上移顶部控制条） */}
              <div style={{ borderTop: '1px solid var(--lp-card-border)', paddingTop: 16 }}>
              <div style={{ fontSize: 13, color: 'var(--lp-text-secondary)', marginBottom: 10 }}>功能概览</div>
              <Row gutter={[8, 8]}>
                {features.map((f) => (
                  <Col key={f.key} span={8}>
                    <div style={{
                      position: 'relative',
                      padding: '8px 6px', borderRadius: 8, textAlign: 'center',
                      background: f.active ? 'var(--lp-success-bg)' : 'var(--lp-bg-soft)',
                      border: `1px solid ${f.active ? 'var(--lp-success-border)' : 'var(--lp-card-border)'}`,
                    }}>
                      <Switch size="small" checked={!!f.active} onChange={(c) => onToggleFeature(f.key, c)}
                        style={{ position: 'absolute', top: 6, right: 6 }} />
                      <div style={{ fontSize: 18, color: f.active ? 'var(--lp-success)' : 'var(--lp-text-secondary)' }}>{f.icon}</div>
                      <div style={{ fontSize: 11, color: f.active ? 'var(--lp-success)' : 'var(--lp-text-secondary)', marginTop: 2 }}>{f.label}</div>
                      <Button type="link" size="small" style={{ fontSize: 11, padding: '0 4px', height: 18 }}
                        onClick={() => setPreviewUrl(`${playBase}/live/${room.stream}.live.flv`)}>预览</Button>
                    </div>
                  </Col>
                ))}
              </Row>
            </div>
          </Card>
        </Col>

        {/* 右：实时预览 */}
        <Col xs={24} lg={14}>
          <Card title="实时画面预览" className="lp-content-card" styles={{ body: { padding: 0 } }}
            extra={<><Space size={4}>{room.filler && <Tag color={room.pgmMap === 0 ? 'geekblue' : 'gold'}>{room.pgmMap === 0 ? '输出：外来直播源' : '输出：垫片'}</Tag>}{previewUrl && <Button size="small" onClick={() => setPreviewUrl(undefined)}>默认预览</Button>}{room.status === 'live' ? <Tag color="red">● LIVE</Tag> : <Tag>{localSm.label}</Tag>}</Space></>}>
            <div style={{ borderRadius: '0 0 10px 10px', overflow: 'hidden', minHeight: 320, background: '#000' }}>
              {hasPlayable ? (
                <SmoothPlayer url={previewUrl} request={previewUrl ? undefined : { app: 'live', stream: room.stream ?? '', proto: 'http-flv' }} resetEpoch={pgmEpoch} />
              ) : (
                <div style={{ color: '#9aa0a6', fontSize: 13, textAlign: 'center', padding: 24, lineHeight: 1.9 }}>
                  {room.status === 'ended'
                    ? '本场已结束，暂无实时画面'
                    : room.status === 'pending'
                      ? '房间未开始：请先「准备就绪」并配置内容源'
                      : '房间未配置垫片：开播后将在此显示画面'}
                </div>
              )}
            </div>
          </Card>
        </Col>
      </Row>

      {/* 推拉流地址：推流与拉流分开展示，支持复制/预览/检测 */}
      <Card title={<Space size={4}><ApiOutlined />推拉流地址</Space>} className="lp-content-card" size="small" style={{ marginBottom: 16 }}>
        <StreamAddress app={room.app || 'live'} stream={room.stream || ''} token={token} pgm={!!room.filler} onPreview={(u) => setPreviewUrl(u)} />
      </Card>

      <Modal title="定时播出设置" open={schedOpen} onOk={async () => { await onSave('schedule', await schedForm.validateFields()); setSchedOpen(false); }} onCancel={() => setSchedOpen(false)}>
        <p style={{ color: 'var(--lp-text-secondary)' }}>设置后，房间到点自动就绪→启动 或 停止</p>
        <Form form={schedForm} layout="vertical" initialValues={room.schedule || {}}>
          <Form.Item name="startCron" label="定时启动" tooltip="到点自动从预直播→直播中"><CronTimePicker /></Form.Item>
          <Form.Item name="stopCron" label="定时结束" tooltip="到点自动结束直播"><CronTimePicker /></Form.Item>
        </Form>
      </Modal>
    </div>
  );
}

// ============ 信号质检报告视图（Story 5-1 / FR-F-11）============
const Q_STATUS_META: Record<string, { color: string; text: string }> = {
  pass: { color: 'green', text: '通过' },
  warn: { color: 'orange', text: '告警' },
  fail: { color: 'red', text: '不通过' },
  none: { color: 'default', text: '未检测' },
};
// 健康分趋势 sparkline（纯 SVG，避免引入 echarts 重包）
function ScoreTrend({ history }: { history: QualityItem[] }) {
  if (!history || history.length < 2) return null;
  const W = 260, H = 48, pad = 4;
  const scores = history.map((h: QualityItem) => (typeof h.score === 'number' ? h.score : 0));
  const min = 0, max = 100;
  const stepX = (W - pad * 2) / Math.max(1, scores.length - 1);
  const pts = scores.map((s: number, i: number) => {
    const x = pad + i * stepX;
    const y = pad + (1 - (s - min) / (max - min)) * (H - pad * 2);
    return [x, y] as [number, number];
  });
  const line = pts.map((p: number[], i: number) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
  const last = pts[pts.length - 1];
  const first = pts[0];
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 12, color: 'var(--lp-text-secondary)', marginBottom: 4 }}>
        健康分趋势（近 {scores.length} 次，{first[1].toFixed(0)}→{last[1].toFixed(0)}）
      </div>
      <svg width={W} height={H} style={{ background: 'var(--lp-bg-soft)', borderRadius: 6 }}>
        <path d={line} fill="none" stroke="var(--lp-primary)" strokeWidth={2} strokeLinejoin="round" />
        <circle cx={last[0]} cy={last[1]} r={3} fill="var(--lp-primary)" />
      </svg>
    </div>
  );
}
function QualityReportView({ report, history }: { report: QualityReport; history: QualityItem[] }) {
  const overall = report.overall || 'none';
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
        <Space>
          <Tag color={Q_STATUS_META[overall]?.color} style={{ fontSize: 13, padding: '2px 10px' }}>综合：{Q_STATUS_META[overall]?.text}</Tag>
          {report.score != null && <span style={{ color: 'var(--lp-text-secondary)', fontSize: 13 }}>健康分 {report.score}/100</span>}
        </Space>
        {report.checkedAt && <span style={{ color: 'var(--lp-text-dim)', fontSize: 12 }}>检测时间 {new Date(report.checkedAt).toLocaleString()}</span>}
      </div>
      <ScoreTrend history={history} />
      {report.url && <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--lp-text-dim)' }}>探测地址：<code>{report.url}</code></div>}
      <List
        dataSource={report.checks || []}
        renderItem={(c: QualityCheckItem) => (
          <List.Item style={{ padding: '10px 0', borderBottom: '1px solid var(--lp-card-border)' }}>
            <div style={{ width: '100%' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <Space>
                  <Tag color={Q_STATUS_META[c.status || 'none']?.color}>{Q_STATUS_META[c.status || 'none']?.text}</Tag>
                  <strong>{c.label}</strong>
                </Space>
              </div>
              <div style={{ marginTop: 4, fontSize: 13, color: 'var(--lp-text-secondary)' }}>{c.message}</div>
              {c.detail && (
                <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {Object.entries(c.detail).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => (
                    <Tag key={k} style={{ fontFamily: 'monospace', fontSize: 11 }}>{k}: {String(v)}</Tag>
                  ))}
                </div>
              )}
            </div>
          </List.Item>
        )}
      />
    </div>
  );
}

const FAILOVER_LABELS: Record<string, string> = { auto: 'auto 软切+原生', native: 'native 原生', soft: 'soft 软切' };
const failoverLabel = (s?: string) => FAILOVER_LABELS[s || 'auto'] || 'auto 软切+原生';

// 功能页内嵌实时预览（FR：垫片/插播/编排/角标/切播 预览播放）——预览房间当前在播输出
function RoomPreview({ stream, playable }: { stream?: string; playable?: boolean }) {
  const playBaseUrl = useConfigStore((s) => s.playBaseUrl);
  const zlmHttpPort = useConfigStore((s) => s.zlmHttpPort);
  const base = resolvePlayBase({ playBaseUrl, zlmHttpPort });
  if (!stream) return null;
  // 房间暂无可播放输出（未开播/未配置垫片）时不发起拉流，避免对不存在的流 404 刷屏与播放器崩溃
  if (playable === false) {
    return (
      <Card size="small" title="实时预览" className="lp-content-card" style={{ marginBottom: 16 }} styles={{ body: { padding: 0 } }}>
        <div style={{ background: '#000', minHeight: 220, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#9aa0a6', fontSize: 13, textAlign: 'center', padding: 24, lineHeight: 1.9 }}>
          该房间当前无输出流<br />（未开播或未配置垫片）
        </div>
      </Card>
    );
  }
  return (
    <Card size="small" title="实时预览" className="lp-content-card" style={{ marginBottom: 16 }} styles={{ body: { padding: 0 } }}>
      <div style={{ background: '#000', minHeight: 220, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <SmoothPlayer url={`${base}/live/${stream}.live.flv`} request={{ app: 'live', stream: stream ?? '', proto: 'http-flv' }} />
      </div>
    </Card>
  );
}

// ============ 内容源（双模式 + 检测 + 复制）============
function SourceTab({ room, onSave }: { room: RoomView; onSave: (f: string, c: object) => void }) {
  const { message } = App.useApp();
  const addEditingField = useRoomStore((s) => s.addEditingField);
  const removeEditingField = useRoomStore((s) => s.removeEditingField);
  const [editing, setEditing] = useState(!room.source);
  // 编辑 source 时登记字段，轮询合并（applyRoomPatch）跳过，避免覆盖正在输入的内容（AD-17-P3 / F-06）
  useEffect(() => { if (editing) addEditingField('source'); else removeEditingField('source'); }, [editing, addEditingField, removeEditingField]);
  const [form] = Form.useForm();
  const [checkMap, setCheckMap] = useState<Record<number, CheckResult>>({});
  const [checkingIdx, setCheckingIdx] = useState<number | null>(null);
  // 推流模式检测：检查 ZLM 是否正在接收本房间推流
  const [pushChecking, setPushChecking] = useState(false);
  const [pushResult, setPushResult] = useState<{ online?: boolean; videoCodec?: string; fps?: number; message?: string; error?: string } | null>(null);
  const src = room.source;
  // 多源 failover（FR-15 / 5-1）前端化：从 room.source 派生初始表单值（兼容旧单 url 数据）
  const initialSrc: Partial<RoomSource> & { urls: string[]; failover: { enabled: boolean; strategy: string; autoRevert: boolean } } = {
    mode: src?.mode || 'push',
    type: src?.type || 'rtmp',
    autoRetry: src?.autoRetry ?? true,
    urls: src?.urls?.length ? [...src.urls] : (src?.url ? [src.url] : ['']),
    failover: {
      enabled: src?.failover?.enabled ?? false,
      strategy: src?.failover?.strategy || 'auto',
      autoRevert: src?.failover?.autoRevert ?? true,
    },
  };
  // 实时监听 urls / failover.enabled，控制热备开关可用性（需 ≥2 个地址）
  const urlsWatch = Form.useWatch('urls', form) as (string | undefined)[] | undefined;
  const failoverEnabled = Form.useWatch(['failover', 'enabled'], form) as boolean | undefined;
  const canFailover = (urlsWatch?.filter((u) => u && String(u).trim()).length || 0) > 1;
  const resolvePushUrl = useConfigStore((s) => s.resolvePushUrl);
  const stream = room.stream || room.id || 'livestream';
  const pushUrl = resolvePushUrl({ app: 'live', stream, pgm: !!room.filler });
  const copy = (text: string) => { if (copyText(text)) message.success('已复制'); };

  return (
    <Card title={<Space size={4}><ApiOutlined />内容源</Space>} className="lp-content-card" extra={src && <Tag color={src.mode === 'push' ? 'blue' : 'cyan'}>{src.mode === 'push' ? '推流' : '拉流'}</Tag>}>
      {!editing && src ? (
        <>
          <Descriptions column={1} size="small" bordered>
            <Descriptions.Item label="模式">{src.mode === 'push' ? '推流模式（外部推入）' : '拉流模式（主动拉取）'}</Descriptions.Item>
            {src.mode === 'push' && <Descriptions.Item label="推流地址">
              <Space>
                <code style={{ background: 'var(--lp-bg-soft)', padding: '2px 8px', borderRadius: 4 }}>{pushUrl}</code>
                <Button size="small" type="link" icon={<CopyOutlined />} onClick={() => copy(pushUrl)}>复制</Button>
                <Button size="small" type="primary" ghost icon={<ApiOutlined />} loading={pushChecking} onClick={async () => {
                  setPushChecking(true);
                  try { const r = await api.rooms.checkPush(room.id); setPushResult(r.data); }
                  catch (e) { const err = e as { response?: { data?: { error?: string } }; message?: string }; setPushResult({ online: false, error: err.response?.data?.error || err.message }); }
                  finally { setPushChecking(false); }
                }}>检测推流</Button>
                {pushResult && <Tag color={pushResult.online ? 'green' : 'red'}>{pushResult.online ? `在线${pushResult.videoCodec ? ` (${pushResult.videoCodec}${pushResult.fps ? ` ${pushResult.fps}fps` : ''})` : ''}` : (pushResult.message || pushResult.error || '未检测到推流')}</Tag>}
              </Space>
            </Descriptions.Item>}
            {src.mode === 'pull' && (
              <Descriptions.Item label="拉流地址">
                {(() => {
                  const us = src.urls?.length ? src.urls : (src.url ? [src.url] : []);
                  if (!us.length) return <span style={{ color: 'var(--lp-text-dim)' }}>(未设置)</span>;
                  return us.map((u: string, i: number) => (
                    <div key={i} style={{ marginBottom: i < us.length - 1 ? 4 : 0 }}>
                      <code style={{ background: 'var(--lp-bg-soft)', padding: '2px 8px', borderRadius: 4 }}>{u}</code>
                      {i > 0 && <Tag color="orange" style={{ marginLeft: 6 }}>备{i}</Tag>}
                      {i === 0 && src.failover?.enabled && us.length > 1 && <Tag color="blue" style={{ marginLeft: 6 }}>{failoverLabel(src.failover.strategy)}</Tag>}
                    </div>
                  ));
                })()}
              </Descriptions.Item>
            )}
            {src.type && <Descriptions.Item label="协议"><Tag>{src.type.toUpperCase()}</Tag></Descriptions.Item>}
            {src.mode === 'pull' && src.failover?.enabled && (src.urls?.length || 0) > 1 && (
              <Descriptions.Item label="多源热备">
                <Space size={4}>
                  <Tag color="blue">{failoverLabel(src.failover.strategy)}</Tag>
                  {src.failover.autoRevert && <Tag color="green">主源恢复自动回切</Tag>}
                  {src.usingBackup && <Tag color="orange">当前使用备源</Tag>}
                </Space>
              </Descriptions.Item>
            )}
          </Descriptions>
          <Button style={{ marginTop: 8 }} onClick={() => { form.setFieldsValue(initialSrc); setEditing(true); setCheckMap({}); }}>编辑</Button>
        </>
      ) : (
        <Form form={form} layout="vertical" initialValues={initialSrc}>
          <Form.Item name="mode" label="接入模式">
            <Select onChange={() => setCheckMap({})} options={[
              { value: 'push', label: '推流模式（系统分配地址，等外部推入）' },
              { value: 'pull', label: '拉流模式（系统主动拉取外部流）' },
            ]} />
          </Form.Item>
          {form.getFieldValue('mode') === 'pull' && (
            <>
              <Form.Item name="type" label="拉流协议" tooltip="支持 RTSP/RTMP/HLS/UDP">
                <Select options={[{ value: 'rtsp', label: 'RTSP（摄像头）' }, { value: 'rtmp', label: 'RTMP' }, { value: 'hls', label: 'HLS' }, { value: 'udp', label: 'UDP 单播' }, { value: 'udp_multicast', label: 'UDP 组播' }]} />
              </Form.Item>
              <Form.Item label="拉流地址（多源热备）" required tooltip="第一项为主源，后续为备源；主源异常自动切换到备源">
                <Form.List name="urls" rules={[{ validator: async (_, urls) => {
                  const valid = Array.isArray(urls) && urls.some((u) => u && String(u).trim());
                  if (!valid) throw new Error('请至少填写一个拉流地址');
                } }]}>
                  {(fields, { add, remove }, { errors }) => (
                    <>
                      {fields.map((field, idx) => (
                        <Space key={field.key} align="baseline" style={{ display: 'flex', marginBottom: 8 }}>
                          <Tag color={idx === 0 ? 'blue' : 'orange'} style={{ minWidth: 44, textAlign: 'center' }}>{idx === 0 ? '主源' : `备${idx}`}</Tag>
                          <Form.Item {...field} rules={[{ required: true, whitespace: true, message: '请输入拉流地址' }]} noStyle>
                            <Input placeholder="rtsp://user:pwd@192.168.1.64:554/stream" style={{ width: 380 }} />
                          </Form.Item>
                          <Button size="small" icon={<CheckCircleOutlined />} loading={checkingIdx === field.name} onClick={async () => {
                            const u = form.getFieldValue(['urls', field.name]);
                            if (!u || !u.trim()) { message.warning('请先输入地址'); return; }
                            setCheckingIdx(field.name);
                            try {
                              const res = await api.rooms.checkSource(u);
                              setCheckMap((m) => ({ ...m, [field.name]: res.data }));
                            } catch {
                              setCheckMap((m) => ({ ...m, [field.name]: { valid: false, error: '检测失败' } }));
                            } finally { setCheckingIdx(null); }
                          }}>检测</Button>
                          {(() => { const cm = checkMap[field.name]; return cm && <Tag color={cm.valid ? 'green' : 'red'}>{cm.valid ? `有效${cm.info?.video ? ` (${cm.info.video.width}x${cm.info.video.height})` : ''}` : cm.error || '无法连接'}</Tag>; })()}
                          {fields.length > 1 && <Button size="small" danger type="link" icon={<DeleteOutlined />} onClick={() => remove(field.name)}>删除</Button>}
                        </Space>
                      ))}
                      <Button type="dashed" onClick={() => add('')} icon={<PlusOutlined />} style={{ marginBottom: 8 }}>添加备源</Button>
                      {errors.length > 0 && <div style={{ color: 'var(--lp-danger)', marginBottom: 8 }}>{errors[0]}</div>}
                    </>
                  )}
                </Form.List>
              </Form.Item>
              <Form.Item label="多源热备（failover）" tooltip={canFailover ? '主源异常时自动切换到备源' : '需配置 2 个及以上拉流地址才能启用热备'}>
                <Form.Item name={['failover', 'enabled']} valuePropName="checked" noStyle>
                  <Switch checkedChildren="启用" unCheckedChildren="停用" disabled={!canFailover} />
                </Form.Item>
                {!canFailover && <span style={{ marginLeft: 8, color: 'var(--lp-text-dim)', fontSize: 12 }}>（需 ≥2 个地址）</span>}
              </Form.Item>
              <Form.Item label="切换策略" tooltip="auto：软切为主、原生兜底；native：依赖 ZLM 原生多源；soft：仅软切备源">
                <Form.Item name={['failover', 'strategy']} noStyle>
                  <Select disabled={!failoverEnabled} options={[
                    { value: 'auto', label: 'auto（软切为主，原生兜底）' },
                    { value: 'native', label: 'native（ZLM 原生多源）' },
                    { value: 'soft', label: 'soft（仅软切备源）' },
                  ]} />
                </Form.Item>
              </Form.Item>
              <Form.Item label="主源恢复自动回切" tooltip="主源恢复后自动切回主源（soft/auto 策略生效）">
                <Form.Item name={['failover', 'autoRevert']} valuePropName="checked" noStyle>
                  <Switch checkedChildren="开启" unCheckedChildren="关闭" disabled={!failoverEnabled} />
                </Form.Item>
              </Form.Item>
              <Form.Item name="autoRetry" label="断流自动重连" valuePropName="checked" tooltip="断流后自动重试拉流">
                <Switch checkedChildren="开启" unCheckedChildren="关闭" />
              </Form.Item>
            </>
          )}
          {form.getFieldValue('mode') === 'push' && (
            <Alert type="info" showIcon
              message={<Space>推流地址：<code>{pushUrl}</code><Button size="small" type="link" icon={<CopyOutlined />} onClick={() => copy(pushUrl)}>复制</Button></Space>}
              description="用 OBS / ffmpeg 将直播流推到上述地址。系统自动检测是否已有推流接入。" />
          )}
          <div style={{ marginTop: 12 }}>
            <Space>
              <Button type="primary" onClick={async () => {
                try {
                  const v = await form.validateFields();
                  await onSave('source', buildSourceConfig(v));
                  setEditing(false);
                } catch { message.error('请填写完整'); }
              }}>保存</Button>
              {src && <Button onClick={() => setEditing(false)}>取消</Button>}
            </Space>
          </div>
        </Form>
      )}
    </Card>
  );
}

// ============ 垫片 ============
function FillerTab({ room, media, onSave }: { room: RoomView; media: MediaData; onSave: (f: string, c: object) => void }) {
  const [editing, setEditing] = useState(!room.filler);
  const [form] = Form.useForm();
  const fl = room.filler;
  return (
    <Card title="垫片（预直播预告画面）" className="lp-content-card" extra={fl && <Tag color="blue">{fl.type}</Tag>}>
      <RoomPreview stream={`${room.stream}_filler`} playable={!!room.filler} />
      {!editing && fl ? (
        <>
          <Descriptions column={1} size="small" bordered>
            <Descriptions.Item label="类型">{fl.type === 'image' ? '图片（带水印）' : '视频（循环）'}</Descriptions.Item>
            <Descriptions.Item label="素材"><code>{fl.file}</code></Descriptions.Item>
            {fl.text && <Descriptions.Item label="水印文字">{fl.text}</Descriptions.Item>}
          </Descriptions>
          <Button style={{ marginTop: 8 }} onClick={() => { form.setFieldsValue(fl); setEditing(true); }}>编辑</Button>
        </>
      ) : (
        <Form form={form} layout="vertical" initialValues={fl || { type: 'video' }}>
          <Form.Item name="type" label="垫片类型"><Select options={[{ value: 'video', label: '宣传片视频（循环播放）' }, { value: 'image', label: '图片（带文字水印）' }]} /></Form.Item>
          <Form.Item name="file" label="素材" rules={[{ required: true, message: '请选择素材' }]}>
            <MediaPicker mediaData={media} filter="all" placeholder="从素材库选择视频或图片" />
          </Form.Item>
          <Form.Item name="text" label="水印文字（仅图片）"><Input placeholder="如：即将开始，敬请期待" /></Form.Item>
          <Space>
            <Button type="primary" onClick={async () => { await onSave('filler', await form.validateFields()); setEditing(false); }}>保存</Button>
            {fl && <Button onClick={() => setEditing(false)}>取消</Button>}
          </Space>
        </Form>
      )}
    </Card>
  );
}

// ============ 插播（广告/短片插入）============
function InsertTab({ room, media, onSave }: { room: RoomView; media: MediaData; onSave: (f: string, c: object) => void }) {
  const [editing, setEditing] = useState(!room.insert);
  const [form] = Form.useForm();
  const ins = room.insert;
  const modeLabel: Record<string, string> = { manual: '手动触发', auto: '随直播自动', schedule: '定时插播' };
  return (
    <Card title={<Space size={4}><ApiOutlined />插播（广告/短片插入）</Space>} className="lp-content-card" extra={ins && <Tag color={ins.active ? 'green' : 'default'}>{ins.active ? '启用' : '停用'}</Tag>}>
      <RoomPreview stream={room.stream} playable={room.status === 'live' || (room.status === 'ready' && !!room.filler)} />
      {!editing && ins ? (
        <>
          <Descriptions column={1} size="small" bordered>
            <Descriptions.Item label="插播素材"><code>{ins.adFile}</code></Descriptions.Item>
            <Descriptions.Item label="模式">{modeLabel[ins.mode || 'manual'] || ins.mode || '手动触发'}</Descriptions.Item>
            {ins.schedule && <Descriptions.Item label="定时">{ins.schedule}</Descriptions.Item>}
            <Descriptions.Item label="状态"><Tag color={ins.active ? 'green' : 'default'}>{ins.active ? '启用' : '停用'}</Tag></Descriptions.Item>
          </Descriptions>
          <Button style={{ marginTop: 8 }} onClick={() => { form.setFieldsValue(ins); setEditing(true); }}>编辑</Button>
        </>
      ) : (
        <Form form={form} layout="vertical" initialValues={ins || { mode: 'manual', active: false }}>
          <Form.Item name="adFile" label="插播素材" rules={[{ required: true, message: '请选择插播视频' }]}>
            <MediaPicker mediaData={media} filter="video" placeholder="从素材库选择插播视频（mp4 等）" />
          </Form.Item>
          <Form.Item name="mode" label="插播模式" tooltip="manual：手动触发；auto：随直播自动插入；schedule：按定时插入">
            <Select options={[{ value: 'manual', label: '手动触发' }, { value: 'auto', label: '随直播自动' }, { value: 'schedule', label: '定时插播' }]} />
          </Form.Item>
          <Form.Item name="schedule" label="定时（Cron）" tooltip="mode=schedule 时生效，到点自动插播">
            <CronTimePicker />
          </Form.Item>
          <Form.Item name="active" label="启用插播" valuePropName="checked" tooltip="开启后该房间直播时插入此素材">
            <Switch checkedChildren="启用" unCheckedChildren="停用" />
          </Form.Item>
          <Space>
            <Button type="primary" onClick={async () => { await onSave('insert', await form.validateFields()); setEditing(false); }}>保存</Button>
            {ins && <Button onClick={() => setEditing(false)}>取消</Button>}
          </Space>
        </Form>
      )}
    </Card>
  );
}

// ============ 角标 ============
function OverlayTab({ room, overlayList, onSave }: { room: RoomView; overlayList: RoomOverlay[]; onSave: (f: string, c: object) => void }) {
  const enabled = room.overlays || [];
  const toggle = async (ov: RoomOverlay, on: boolean) => {
    const next = on ? [...enabled, { id: ov.id, type: ov.type, name: ov.name, config: ov.config }] : enabled.filter((e: RoomOverlay) => e.id !== ov.id);
    await onSave('overlays', next);
  };
  return (
    <div>
      <RoomPreview stream={room.stream} playable={room.status === 'live' || (room.status === 'ready' && !!room.filler)} />
      <Alert message="在「系统设置→角标库」创建角标模板，这里选用启用。支持台标Logo、滚动字幕、文字条、提示标四种。" type="info" style={{ marginBottom: 16 }} />
      <Card title="已启用角标" size="small" style={{ marginBottom: 16 }}>
        {enabled.length === 0 ? <Empty description="未启用角标" /> : enabled.map((e: RoomOverlay) => <Tag key={e.id} color="blue">{e.name}</Tag>)}
      </Card>
      <Card title="角标库（选用）">
        <List dataSource={overlayList} locale={{ emptyText: '角标库为空，请先创建' }} renderItem={(ov: RoomOverlay) => (
          <List.Item actions={[<Switch key="s" checked={enabled.some((e: RoomOverlay) => e.id === ov.id)} onChange={(v) => toggle(ov, v)} />]}>
            <List.Item.Meta title={`${ov.name} (${ov.type})`} description={JSON.stringify(ov.config).slice(0, 80)} />
          </List.Item>
        )} />
      </Card>
    </div>
  );
}

// ============ EPG ============
function EpgTab({ roomId }: { roomId: string }) {
  const [epgData, setEpgData] = useState<RoomEpg | null>(null);
  const [mediaData, setMediaData] = useState<MediaData>({});
  const [modalOpen, setModalOpen] = useState(false);
  const [editingProgram, setEditingProgram] = useState<RoomEpgProgram | null>(null);
  const load = async () => {
    const [e, m] = await Promise.all([api.epg.get(roomId), api.media.list('videos')]);
    setEpgData(e.data); setMediaData(m.data);
  };
  useEffect(() => { load(); }, [roomId]); // eslint-disable-line react-hooks/exhaustive-deps -- load 为数据获取回调，依赖 roomId 触发
  if (!epgData) return <Spin />;
  const programs = epgData.programs || [];
  const sortedPrograms = [...programs].sort((a: RoomEpgProgram, b: RoomEpgProgram) => (a.startTime || '').localeCompare(b.startTime || ''));
  const cols: ColumnsType<RoomEpgProgram> = [
    { title: '时段', width: 140, render: (_v, r) => <Tag color="blue">{r.startTime} - {r.endTime}</Tag> },
    { title: '节目名', dataIndex: 'name', render: (n: string) => <strong>{n}</strong> },
    { title: '素材', dataIndex: 'file', ellipsis: true, render: (f: string) => f?.split('/').pop() },
    { title: '操作', width: 120, render: (_v, r) => (
      <Space size="small">
        <Button size="small" type="link" onClick={() => { setEditingProgram(r); setModalOpen(true); }}>编辑</Button>
        <Popconfirm title="删除该节目？" onConfirm={async () => { await api.epg.set(roomId, { ...epgData, programs: programs.filter((p: RoomEpgProgram) => p.id !== r.id) }); load(); }}>
          <Button size="small" type="link" danger>删除</Button>
        </Popconfirm>
      </Space>
    )},
  ];
  return (
    <Card title={<Space size={4}><CalendarOutlined />编排播出（EPG 节目表）</Space>} className="lp-content-card"
      extra={<Space>
        <Select value={epgData.loop} style={{ width: 110 }} onChange={async (v) => { await api.epg.set(roomId, { ...epgData, loop: v }); load(); }}
          options={[{ value: 'none', label: '不循环' }, { value: 'daily', label: '按天循环' }, { value: 'weekly', label: '按周循环' }, { value: 'monthly', label: '按月循环' }]} />
        <Button type="primary" icon={<PlusOutlined />} onClick={() => { setEditingProgram(null); setModalOpen(true); }}>添加节目</Button>
      </Space>}>
      <RoomPreview stream={roomId} />
      {programs.length === 0 ? (
        <Empty description="暂无节目编排">
          <Button type="primary" icon={<PlusOutlined />} onClick={() => { setEditingProgram(null); setModalOpen(true); }}>添加第一个节目</Button>
        </Empty>
      ) : (
        <Table size="small" rowKey="id" dataSource={sortedPrograms} columns={cols} pagination={false} />
      )}
      <ProgramModal open={modalOpen} editing={editingProgram} mediaData={mediaData}
        onClose={() => setModalOpen(false)}
        onSave={async (p: RoomEpgProgram) => {
          const newPrograms = editingProgram ? programs.map((x: RoomEpgProgram) => x.id === p.id ? p : x) : [...programs, p];
          await api.epg.set(roomId, { ...epgData, programs: newPrograms });
          setModalOpen(false); load();
        }} />
    </Card>
  );
}
function ProgramModal({ open, editing, mediaData, onClose, onSave }: { open: boolean; editing: RoomEpgProgram | null; mediaData: MediaData; onClose: () => void; onSave: (p: RoomEpgProgram) => void }) {
  const [form] = Form.useForm();
  useEffect(() => {
    if (open) {
      if (editing) form.setFieldsValue(editing);
      else form.resetFields();
    }
  }, [open, editing, form]);
  const submit = async () => {
    const v = await form.validateFields();
    // 校验结束时间大于开始时间
    if (v.startTime && v.endTime && v.startTime >= v.endTime) {
      return; // TimePicker 已限制，兜底
    }
    onSave({ id: editing?.id || Date.now().toString(), ...v });
  };
  return (
    <Modal title={editing ? '编辑节目' : '添加节目'} open={open} onOk={submit} onCancel={onClose} width={520} okText="保存">
      <Form form={form} layout="vertical" style={{ marginTop: 16 }}>
        <Form.Item name="name" label="节目名称" rules={[{ required: true, message: '请输入节目名' }]}>
          <Input placeholder="如：晚间新闻" size="large" />
        </Form.Item>
        <Space style={{ display: 'flex' }}>
          <Form.Item name="startTime" label="开始时间" rules={[{ required: true, message: '请选择' }]}>
            <TimePickerSS />
          </Form.Item>
          <Form.Item name="endTime" label="结束时间" rules={[{ required: true, message: '请选择' }]}>
            <TimePickerSS />
          </Form.Item>
        </Space>
        <Form.Item name="file" label="节目素材" rules={[{ required: true, message: '请选择素材' }]}>
          <MediaPicker mediaData={mediaData} filter="video" placeholder="从素材库选择视频文件" />
        </Form.Item>
      </Form>
    </Modal>
  );
}

// ============ 转推（关联转码 + 格式）============
function ForwardsTab({ room, onSave }: { room: RoomView; onSave: (f: string, c: object) => void }) {
  const [editing, setEditing] = useState(false);
  const [targets, setTargets] = useState<RoomForward[]>(room.forwards || []);
  const fwdCount = room.forwards?.length ?? 0;
  return (
    <Card title="转推（一源多推）" className="lp-content-card" extra={fwdCount > 0 && <Tag color="blue">{fwdCount}个目标</Tag>}>
      {!editing ? (
        <>
          <List size="small" bordered dataSource={room.forwards} locale={{ emptyText: '未配置' }} renderItem={(f: RoomForward) => <List.Item><Tag>{f.schema?.toUpperCase()}</Tag> {f.useTranscode && <Tag color="orange">转码</Tag>} <code>{f.url}</code></List.Item>} />
          <Button style={{ marginTop: 8 }} onClick={() => { setTargets(room.forwards || []); setEditing(true); }}>{room.forwards?.length ? '编辑' : '添加'}</Button>
        </>
      ) : (
        <>
          <List dataSource={targets} renderItem={(t: RoomForward, i: number) => (
            <List.Item>
              <Space wrap>
                <Input value={t.name} placeholder="名称" style={{ width: 100 }} onChange={(e) => { const a = [...targets]; a[i].name = e.target.value; setTargets(a); }} />
                <Select value={t.schema || 'rtmp'} style={{ width: 90 }} onChange={(v) => { const a = [...targets]; a[i].schema = v; setTargets(a); }} options={[{ value: 'rtmp', label: 'RTMP' }, { value: 'rtsp', label: 'RTSP' }, { value: 'srt', label: 'SRT' }]} />
                <Input value={t.url} placeholder="目标地址" style={{ width: 280 }} onChange={(e) => { const a = [...targets]; a[i].url = e.target.value; setTargets(a); }} />
                <Switch checkedChildren="转码" unCheckedChildren="原画" checked={t.useTranscode} onChange={(v) => { const a = [...targets]; a[i].useTranscode = v; setTargets(a); }} />
                <Button danger icon={<DeleteOutlined />} onClick={() => setTargets(targets.filter((_u, idx: number) => idx !== i))} />
              </Space>
            </List.Item>
          )} />
          <Space style={{ marginTop: 8 }}>
            <Button icon={<PlusOutlined />} onClick={() => setTargets([...targets, { name: `目标${targets.length + 1}`, url: '', schema: 'rtmp', useTranscode: false }])}>添加</Button>
            <Button type="primary" onClick={async () => { await onSave('forwards', targets); setEditing(false); }}>保存</Button>
            <Button onClick={() => setEditing(false)}>取消</Button>
          </Space>
        </>
      )}
    </Card>
  );
}

// ============ 录制（模式 + 重命名）============
function RecordTab({ room, onSave }: { room: RoomView; onSave: (f: string, c: object) => void }) {
  const [editing, setEditing] = useState(!room.record);
  const [form] = Form.useForm();
  const [mode, setMode] = useState(room.record?.mode || 'manual');
  const rec = room.record;
  const modeLabel: Record<string, string> = { manual: '手动', live: '跟随直播', daily: '按天', weekly: '按周', single: '单次' };
  return (
    <Card title={<Space size={4}><SaveOutlined />录制</Space>} className="lp-content-card" extra={rec && <Tag color="orange">{modeLabel[rec.mode || 'manual'] || rec.mode}</Tag>}>
      {!editing && rec ? (
        <>
          <Descriptions column={1} size="small" bordered>
            <Descriptions.Item label="模式">{RECORD_MODES.find((m) => m.value === rec.mode)?.desc || rec.mode}</Descriptions.Item>
            {rec.rename && <Descriptions.Item label="文件名模板"><code>{rec.rename}</code></Descriptions.Item>}
            {rec.useTranscode && <Descriptions.Item label="录制对象"><Tag color="geekblue">转码流</Tag></Descriptions.Item>}
            {rec.startCron && <Descriptions.Item label="定时开始">{rec.startCron}</Descriptions.Item>}
            {rec.stopCron && <Descriptions.Item label="定时结束">{rec.stopCron}</Descriptions.Item>}
          </Descriptions>
          <Button style={{ marginTop: 8 }} onClick={() => { form.setFieldsValue(rec); setMode(rec.mode || 'manual'); setEditing(true); }}>编辑</Button>
        </>
      ) : (
        <Form form={form} layout="vertical" initialValues={rec || { mode: 'manual', rename: '{stream}_{date}_{time}' }}>
          <Form.Item name="mode" label="录制模式">
            <Select value={mode} onChange={(v) => setMode(v)} options={RECORD_MODES.map((m) => ({ value: m.value, label: `${m.label} — ${m.desc}` }))} />
          </Form.Item>
          <Form.Item name="rename" label="文件名模板" tooltip="可用变量：{stream}流名 {date}日期 {time}时间">
            <Input placeholder="{stream}_{date}_{time}" />
          </Form.Item>
          <Form.Item name="useTranscode" label="录制对象" valuePropName="checked" tooltip="开启则录制转码后的流，否则录原始流">
            <Switch checkedChildren="转码流" unCheckedChildren="原始流" />
          </Form.Item>
          {(mode === 'daily' || mode === 'weekly' || mode === 'single') && (
            <>
              <Form.Item name="startCron" label="开始录制时间"><CronTimePicker /></Form.Item>
              <Form.Item name="stopCron" label="停止录制时间"><CronTimePicker /></Form.Item>
            </>
          )}
          <Space><Button type="primary" onClick={async () => { await onSave('record', await form.validateFields()); setEditing(false); }}>保存</Button>{rec && <Button onClick={() => setEditing(false)}>取消</Button>}</Space>
        </Form>
      )}
    </Card>
  );
}

// ============ 转码（完整参数）============
function TranscodeTab({ room, onSave }: { room: RoomView; onSave: (f: string, c: object) => void }) {
  const [editing, setEditing] = useState(!room.transcode);
  const [form] = Form.useForm();
  const tc = room.transcode;
  // 应用预设
  const applyPreset = (p: Record<string, unknown>) => { form.setFieldsValue(p); };
  return (
    <Card title={<Space size={4}><SettingOutlined />转码（多码率）</Space>} className="lp-content-card" extra={tc && <Tag color={tc.active ? 'green' : 'default'}>{tc.resolution} · {tc.vbitrate}kbps</Tag>}>
      {!editing && tc ? (
        <>
          <Descriptions column={2} size="small" bordered>
            <Descriptions.Item label="编码器">{tc.codec === 'libx264' ? 'H.264' : 'H.265'}</Descriptions.Item>
            <Descriptions.Item label="Profile">{tc.profile}</Descriptions.Item>
            <Descriptions.Item label="分辨率">{tc.resolution}</Descriptions.Item>
            <Descriptions.Item label="码率">{tc.vbitrate} kbps</Descriptions.Item>
            <Descriptions.Item label="帧率">{tc.fps} fps</Descriptions.Item>
            <Descriptions.Item label="GOP">{tc.gop}</Descriptions.Item>
            <Descriptions.Item label="音频">{tc.acodec} @ {tc.ar}Hz</Descriptions.Item>
            <Descriptions.Item label="编码速度">{tc.preset}</Descriptions.Item>
            {tc.customArgs && <Descriptions.Item label="自定义参数" span={2}><code>{tc.customArgs}</code></Descriptions.Item>}
          </Descriptions>
          <Button style={{ marginTop: 8 }} onClick={() => { form.setFieldsValue(tc); setEditing(true); }}>编辑</Button>
        </>
      ) : (
        <Form form={form} layout="vertical" initialValues={tc || { codec: 'libx264', profile: 'main', resolution: '1280x720', vbitrate: 1500, fps: 25, gop: 50, acodec: 'aac', ar: 44100, preset: 'veryfast' }}>
          {/* 预设快选 */}
          <Form.Item label="质量预设（一键填充）">
            <Space>
              {TRANSCODE_PRESETS.map((p) => (
                <Button key={p.name} size="small" onClick={() => applyPreset(p)}>{p.name}</Button>
              ))}
            </Space>
          </Form.Item>
          <Space wrap>
            <Form.Item name="codec" label="视频编码器"><Select style={{ width: 130 }} options={[{ value: 'libx264', label: 'H.264 (x264)' }, { value: 'libx265', label: 'H.265 (x265)' }]} /></Form.Item>
            <Form.Item name="profile" label="Profile"><Select style={{ width: 100 }} options={['baseline', 'main', 'high'].map((p: string) => ({ value: p, label: p }))} /></Form.Item>
            <Form.Item name="resolution" label="分辨率"><Select style={{ width: 120 }} options={['640x360', '854x480', '1280x720', '1920x1080'].map((r) => ({ value: r, label: r }))} /></Form.Item>
          </Space>
          <Space wrap>
            <Form.Item name="vbitrate" label="视频码率(kbps)"><InputNumber min={100} max={10000} step={100} addonAfter="kbps" /></Form.Item>
            <Form.Item name="fps" label="帧率"><InputNumber min={10} max={60} step={5} addonAfter="fps" /></Form.Item>
            <Form.Item name="gop" label="GOP(关键帧)" tooltip="通常 = 帧率×2"><InputNumber min={10} max={120} step={5} /></Form.Item>
            <Form.Item name="preset" label="编码速度" tooltip="越快画质越低但CPU占用少"><Select style={{ width: 110 }} options={['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium'].map((p: string) => ({ value: p, label: p }))} /></Form.Item>
          </Space>
          <Space wrap>
            <Form.Item name="acodec" label="音频编码"><Select style={{ width: 130 }} options={[{ value: 'aac', label: 'AAC' }, { value: 'libmp3lame', label: 'MP3' }]} /></Form.Item>
            <Form.Item name="ar" label="采样率"><Select style={{ width: 100 }} options={[{ value: 44100, label: '44100 Hz' }, { value: 48000, label: '48000 Hz' }]} /></Form.Item>
          </Space>
          <Form.Item name="customArgs" label="自定义 ffmpeg 参数（高级）" tooltip="追加到 ffmpeg 命令的额外参数"><Input placeholder="-tune zerolatency -bf 0" /></Form.Item>
          <Space><Button type="primary" onClick={async () => { await onSave('transcode', await form.validateFields()); setEditing(false); }}>保存</Button>{tc && <Button onClick={() => setEditing(false)}>取消</Button>}</Space>
        </Form>
      )}
    </Card>
  );
}

// ============ 延时播出 ============
function DelayTab({ roomId, stream, delay }: { roomId: string; stream?: string; delay?: RoomDelay }) {
  const [secs, setSecs] = useState(delay?.delaySec || 30);
  const [loading, setLoading] = useState(false);
  const { message } = App.useApp();
  const start = async () => {
    setLoading(true);
    try { await api.delay.start(roomId, secs); message.success(`延时 ${secs}秒 已启动（输出 ${stream}_delay）`); }
    catch (e) {
      const err = e as ApiError;
      message.error(err.response?.data?.error || '启动失败');
    }
    finally { setLoading(false); }
  };
  return (
    <Card title="直播延时播出（Timeshift）" className="lp-content-card" extra={delay?.active && <Tag color="processing">延时 {delay.delaySec}秒</Tag>}>
      <Alert type="info" message="原理：源流先落盘为 HLS 滑动窗口，延时 N 秒后重新推流到 {流名}_delay" style={{ marginBottom: 16 }} />
      <Space>
        <span>延时秒数：</span>
        <InputNumber min={4} max={600} value={secs} onChange={(v: number | null) => setSecs(v ?? 30)} addonAfter="秒" />
        {delay?.active ? (
          <>
            <Button loading={loading} onClick={async () => { setLoading(true); try { await api.delay.adjust(roomId, secs); message.success('已调整'); } finally { setLoading(false); } }}>调整延时</Button>
            <Button danger loading={loading} onClick={async () => { setLoading(true); try { await api.delay.stop(roomId); message.success('已停止'); } finally { setLoading(false); } }}>停止延时</Button>
          </>
        ) : (
          <Button type="primary" loading={loading} onClick={start}>启动延时</Button>
        )}
      </Space>
      {delay?.active && (
        <Descriptions column={1} size="small" bordered style={{ marginTop: 16 }}>
          <Descriptions.Item label="输出流"><Tag color="blue">{stream}_delay</Tag></Descriptions.Item>
          <Descriptions.Item label="HLS分段">{delay.hlsTime}秒 × {delay.listSize}段</Descriptions.Item>
        </Descriptions>
      )}
    </Card>
  );
}

// ============ 音频处理（归一化 + 电平表）============
function AudioTab({ roomId, stream, audio }: { roomId: string; stream?: string; audio?: RoomAudio }) {
  const [mode, setMode] = useState(audio?.config?.mode || 'loudnorm');
  const [Iv, setIv] = useState(audio?.config?.I ?? -23);
  const [loading, setLoading] = useState(false);
  const [levels, setLevels] = useState<{ m: number; s: number } | null>(null);
  const { message } = App.useApp();

  useEffect(() => {
    const es = new EventSource(api.audio.monitorUrl(roomId));
    es.onmessage = (ev: MessageEvent) => {
      const d = JSON.parse(ev.data);
      if (d.type === 'level') setLevels({ m: d.momentary, s: d.shortterm });
    };
    return () => es.close();
  }, [roomId]);

  const start = async () => {
    setLoading(true);
    try {
      const cfg: Record<string, unknown> = { mode };
      if (mode === 'loudnorm') { cfg.I = Iv; cfg.TP = -1; cfg.LRA = 7; }
      await api.audio.start(roomId, cfg);
      message.success(`音频归一化已启动（输出 ${stream}_audio）`);
    } catch (e) {
      const err = e as ApiError;
      message.error(err.response?.data?.error || '启动失败');
    }
    finally { setLoading(false); }
  };

  const Bar = ({ label, val }: { label: string; val: number }) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 8 }}>
      <span style={{ width: 60 }}>{label}:</span>
      <div style={{ width: 300, height: 20, background: 'var(--lp-border)', borderRadius: 4, position: 'relative' }}>
        <div style={{ width: `${Math.max(0, Math.min(100, (val + 40) / 40 * 100))}%`, height: '100%', background: val > -9 ? 'var(--lp-danger)' : val > -23 ? 'var(--lp-success)' : 'var(--lp-primary)', borderRadius: 4, transition: 'width 0.3s' }} />
        <span style={{ position: 'absolute', left: 8, top: 1, color: '#fff', fontSize: 12 }}>{val.toFixed(1)} LUFS</span>
      </div>
    </div>
  );

  return (
    <Card title="音频处理" className="lp-content-card" extra={audio?.active && <Tag color="green">归一化中</Tag>}>
      <Card type="inner" title="音频归一化（自动音量）" size="small" style={{ marginBottom: 16 }}>
        <Space wrap style={{ marginBottom: 8 }}>
          <Select value={mode} onChange={setMode} style={{ width: 220 }} options={[
            { value: 'loudnorm', label: 'loudnorm（EBU R128 广电标准）' },
            { value: 'dynaudnorm', label: 'dynaudnorm（动态归一化）' },
            { value: 'compand', label: 'compand（压缩器）' },
          ]} />
          {mode === 'loudnorm' && <><span>目标响度:</span><InputNumber min={-40} max={0} value={Iv} onChange={(v: number | null) => setIv(v ?? -23)} addonAfter="LUFS" /></>}
        </Space>
        <div>
          {audio?.active ? (
            <Button danger loading={loading} onClick={async () => { setLoading(true); try { await api.audio.stop(roomId); message.success('已停止'); } finally { setLoading(false); } }}>停止归一化</Button>
          ) : (
            <Button type="primary" loading={loading} onClick={start}>启动归一化</Button>
          )}
        </div>
      </Card>
      <Card type="inner" title="实时音频电平表" size="small">
        {levels ? (<><Bar label="瞬时M" val={levels.m} /><Bar label="短期S" val={levels.s} />
          <div style={{ marginTop: 8, color: 'var(--lp-text-secondary)', fontSize: 12 }}>标准：-23 LUFS（广电）/ -16（流媒体）｜ 范围 -40~0 LUFS</div></>
        ) : <Tag>需房间有活跃流</Tag>}
      </Card>
    </Card>
  );
}

// ============ 紧急切播控制台 ============
function SwitcherTab({ roomId, stream, switcher, pgm }: { roomId: string; stream?: string; switcher?: RoomSwitcher; pgm?: boolean }) {
  const resolvePushUrl = useConfigStore((s) => s.resolvePushUrl);
  const defaultPush = resolvePushUrl({ app: 'live', stream, pgm });
  // 默认主路地址不再硬编码 docker 内网主机名（rtmp://zlm:1935），改用后端解析的推流基址（UX-DR-01）
  const [mainUrl, setMainUrl] = useState(switcher?.mainUrl || defaultPush);
  const [backupUrl, setBackupUrl] = useState(switcher?.backupUrl || '');
  const [slateText, setSlateText] = useState(switcher?.slateText || '信号中断 SIGNAL LOST');
  const [autoFailover, setAutoFailover] = useState(switcher?.autoFailover ?? true);
  const [current, setCurrent] = useState(switcher?.current ?? null);
  const [loading, setLoading] = useState(false);
  const { message } = App.useApp();
  // 编辑态暂停轮询覆盖（UX-DR-02 / F-06）：用户正在输入某字段时，
  // 父级轮询刷新带来的 switcher prop 变化不覆盖该字段的当前输入，避免打字被打断。
  const editingRef = useRef<{ main?: boolean; backup?: boolean }>({});

  // switcher prop 变化时同步状态（轮询更新），但跳过正在编辑的字段
  useEffect(() => {
    if (switcher) {
      setCurrent(switcher.current ?? null);
      if (!editingRef.current.main && switcher.mainUrl) setMainUrl(switcher.mainUrl);
      if (!editingRef.current.backup && switcher.backupUrl !== undefined) setBackupUrl(switcher.backupUrl || '');
    }
  }, [switcher]);

  const start = async () => {
    setLoading(true);
    try { await api.switcher.start(roomId, { mainUrl, backupUrl: backupUrl || undefined, slateText, autoFailover }); message.success(`切播已启动（输出 ${stream}_pgm）`); }
    catch (e) {
      const err = e as ApiError;
      message.error(err.response?.data?.error || '启动失败');
    }
    finally { setLoading(false); }
  };
  const cut = async (target: number) => {
    setLoading(true);
    try { const r = await api.switcher.cut(roomId, target); setCurrent(r.data.current ?? null); message.success(`已切到 ${['主路', '备路', '垫片'][target]}`); }
    catch (e) {
      const err = e as ApiError;
      message.error(err.response?.data?.error || '切换失败');
    }
    finally { setLoading(false); }
  };
  const btnStyle = (t: number): CSSProperties => ({ width: 120, height: 60, fontSize: 16, border: current === t ? '3px solid var(--lp-primary)' : undefined });

  return (
        <Card title="紧急切播控制台" className="lp-content-card" extra={switcher && <Tag color="processing">输出 {stream}_pgm</Tag>}>
          <RoomPreview stream={stream} playable={!!switcher} />
      {!switcher ? (
        <>
          <Alert type="info" message="常驻 ffmpeg 同时接收主路/备路/垫片，一键切换。主路断开自动切备路/垫片。" style={{ marginBottom: 16 }} />
          <Form layout="vertical">
            <Form.Item label="主路地址"><Input value={mainUrl} onChange={(e) => setMainUrl(e.target.value)} onFocus={() => { editingRef.current.main = true; }} onBlur={() => { editingRef.current.main = false; }} /></Form.Item>
            <Form.Item label="备路地址（可选）"><Input value={backupUrl} onChange={(e) => setBackupUrl(e.target.value)} onFocus={() => { editingRef.current.backup = true; }} onBlur={() => { editingRef.current.backup = false; }} placeholder="留空则故障直接切垫片" /></Form.Item>
            <Form.Item label="垫片文字"><Input value={slateText} onChange={(e) => setSlateText(e.target.value)} /></Form.Item>
            <Form.Item label="自动故障切换"><Switch checked={autoFailover} onChange={setAutoFailover} /></Form.Item>
            <Button type="primary" size="large" loading={loading} onClick={start}>启动切播控制台</Button>
          </Form>
        </>
      ) : (
        <>
          {/* 切播按钮组 */}
          <div style={{ textAlign: 'center', marginBottom: 24, padding: 20, background: 'var(--lp-bg-soft)', borderRadius: 10 }}>
            <div style={{ marginBottom: 12, color: 'var(--lp-text-secondary)', fontSize: 13 }}>当前信号：<Tag color={['green', 'blue', 'red'][current ?? 0] || 'default'} style={{ fontSize: 14 }}>{['主路', '备路', '垫片'][current ?? 0] || '未知'}</Tag></div>
            <Space size="large">
              <Button type={current === 0 ? 'primary' : 'default'} style={btnStyle(0)} loading={loading} onClick={() => cut(0)}><VideoCameraOutlined /> 主路</Button>
              <Button type={current === 1 ? 'primary' : 'default'} style={btnStyle(1)} loading={loading} disabled={!backupUrl && !switcher.backupUrl} onClick={() => cut(1)}><DesktopOutlined /> 备路</Button>
              <Button type={current === 2 ? 'primary' : 'default'} style={btnStyle(2)} loading={loading} danger onClick={() => cut(2)}><AlertOutlined /> 垫片</Button>
            </Space>
          </div>

          {/* 信号源配置（可编辑，改后重启生效） */}
          <Card type="inner" title={<Space size={4}><ApiOutlined />信号源配置</Space>} size="small" style={{ marginBottom: 16 }}>
            <Form layout="vertical">
              <Form.Item label="主路地址">
                <Input value={mainUrl} onChange={(e) => setMainUrl(e.target.value)} onFocus={() => { editingRef.current.main = true; }} onBlur={() => { editingRef.current.main = false; }} placeholder="rtmp://主信号地址" />
              </Form.Item>
              <Form.Item label={<>备路地址 <Tag color="orange" style={{ marginLeft: 4 }}>故障自动切换</Tag></>}>
                <Input value={backupUrl} onChange={(e) => setBackupUrl(e.target.value)} onFocus={() => { editingRef.current.backup = true; }} onBlur={() => { editingRef.current.backup = false; }} placeholder="留空则故障直接切垫片（如 rtmp://备信号地址）" />
              </Form.Item>
              <Form.Item label="垫片文字">
                <Input value={slateText} onChange={(e) => setSlateText(e.target.value)} placeholder="信号中断 SIGNAL LOST" />
              </Form.Item>
              <Form.Item label="自动故障切换">
                <Switch checked={autoFailover} onChange={setAutoFailover} /> <span style={{ color: 'var(--lp-text-secondary)', marginLeft: 8 }}>主路断开自动切备路/垫片</span>
              </Form.Item>
              <Button type="primary" loading={loading} onClick={async () => {
                setLoading(true);
                try {
                  await api.switcher.stop(roomId);
                  await new Promise((r) => setTimeout(r, 500));
                  await api.switcher.start(roomId, { mainUrl, backupUrl: backupUrl || undefined, slateText, autoFailover });
                  message.success('信号源已更新，切播已重启');
                } catch (e) {
                  const err = e as ApiError;
                  message.error(err.response?.data?.error || '更新失败');
                }
                finally { setLoading(false); }
              }}>应用更改（重启切播）</Button>
            </Form>
          </Card>

          <Descriptions column={1} size="small" bordered>
            <Descriptions.Item label="节目输出"><Tag color="blue">{stream}_pgm</Tag></Descriptions.Item>
            <Descriptions.Item label="自动切换"><Tag color={switcher.autoFailover ? 'green' : 'default'}>{switcher.autoFailover ? '开启' : '关闭'}</Tag></Descriptions.Item>
          </Descriptions>
          <Popconfirm title="停止切播？" description="将停止主备信号切换并切回垫片" okText="停止" okButtonProps={{ danger: true }} onConfirm={async () => { setLoading(true); try { await api.switcher.stop(roomId); message.success('已停止'); } finally { setLoading(false); } }}>
            <Button danger style={{ marginTop: 16 }} loading={loading}>停止切播</Button>
          </Popconfirm>
        </>
      )}
    </Card>
  );
}
