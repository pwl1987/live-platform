import { useEffect, useState, lazy, Suspense } from 'react';
import { Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Layout, Menu, theme, Button, Avatar, Dropdown, Spin, Form, Input, Card, Alert, App as AntdApp, ConfigProvider, Space } from 'antd';
import {
  DashboardOutlined, SettingOutlined,
  LogoutOutlined, ThunderboltOutlined, SafetyOutlined, PlayCircleOutlined,
  LinkOutlined, AuditOutlined, SunOutlined, MoonOutlined,
  AppstoreOutlined, VideoCameraOutlined, FileImageOutlined,
} from '@ant-design/icons';
import api from './api';
import type { ApiError } from './types';
import { useConfigStore } from './stores/configStore';
import { useAuthStore } from './stores/authStore';
import { useUiStore } from './stores/uiStore';
import { useRoomStore } from './stores/roomStore';
import ProgramBar from './components/ProgramBar';
import Login from './pages/Login';

// 路由懒加载（UX-DR-04）：页面组件按需分割，降低首屏包体
const Dashboard = lazy(() => import('./pages/Dashboard'));
const Rooms = lazy(() => import('./pages/Rooms'));
const RoomDetail = lazy(() => import('./pages/RoomDetail'));
const Player = lazy(() => import('./pages/Player'));
const UrlGenerator = lazy(() => import('./pages/UrlGenerator'));
const Media = lazy(() => import('./pages/Media'));
const Settings = lazy(() => import('./pages/Settings'));
const Auth = lazy(() => import('./pages/Auth'));
const Audit = lazy(() => import('./pages/Audit'));
const Monitor = lazy(() => import('./pages/Monitor'));

const { Header, Sider, Content } = Layout;

// 分组导航（Story 4-5）：运营 / 监看 / 资源 / 系统 四组，信息层级清晰
const menuItems = [
  { type: 'group' as const, key: 'g-ops', label: '运营', children: [
    { key: '/dashboard', icon: <DashboardOutlined />, label: '仪表盘' },
    { key: '/rooms', icon: <AppstoreOutlined />, label: '直播间管理' },
  ]},
  { type: 'group' as const, key: 'g-mon', label: '监看', children: [
    { key: '/monitor', icon: <VideoCameraOutlined />, label: '监看墙' },
  ]},
  { type: 'group' as const, key: 'g-tool', label: '资源', children: [
    { key: '/player', icon: <PlayCircleOutlined />, label: '播放器' },
    { key: '/urls', icon: <LinkOutlined />, label: '地址生成器' },
    { key: '/media', icon: <FileImageOutlined />, label: '素材库' },
  ]},
  { type: 'group' as const, key: 'g-sys', label: '系统', children: [
    { key: '/auth', icon: <SafetyOutlined />, label: '鉴权配置' },
    { key: '/audit', icon: <AuditOutlined />, label: '审计日志' },
    { key: '/settings', icon: <SettingOutlined />, label: '系统设置' },
  ]},
];

const ROUTE_NAMES: Record<string, string> = {
  '/dashboard': '仪表盘', '/rooms': '直播间管理', '/monitor': '监看墙', '/player': '播放器',
  '/urls': '地址生成器', '/media': '素材库', '/auth': '鉴权配置', '/audit': '审计日志', '/settings': '系统设置',
};

function MainLayout() {
  const location = useLocation();
  const navigate = useNavigate();
  const [collapsed, setCollapsed] = useState(false);
  const dark = useUiStore((s) => s.dark);
  const toggleDark = useUiStore((s) => s.toggleDark);

  // 全局房间轮询（Story 4-5）：为节目条 / 监看墙提供实时房间状态，5s 刷新
  const setRooms = useRoomStore((s) => s.setRooms);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const data = await api.rooms.list();
        if (alive) setRooms(data.data);
      } catch {
        /* 瞬时错误忽略，下次轮询重试 */
      }
    };
    tick();
    const t = window.setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [setRooms]);

  const logout = async () => {
    await api.logout();
    navigate('/login');
    setTimeout(() => window.location.reload(), 100);
  };

  const selectedKey = location.pathname.startsWith('/rooms') ? '/rooms'
    : '/' + (location.pathname.split('/')[1] || 'dashboard');
  const currentName = ROUTE_NAMES[selectedKey] || '';

  return (
    <Layout style={{ minHeight: '100vh' }}>
      {/* 侧边栏 - 浅色 */}
      <Sider collapsible collapsed={collapsed} onCollapse={setCollapsed} theme={dark ? 'dark' : 'light'} width={180}
        breakpoint="lg" collapsedWidth={0}
        style={{ overflow: 'auto', height: '100vh', position: 'sticky', top: 0, borderRight: '1px solid var(--lp-card-border)', background: 'var(--lp-sider-bg)' }}>
        <div className="lp-logo">
          <ThunderboltOutlined className="lp-logo-icon" />
          {!collapsed && <span className="lp-logo-text">直播中台</span>}
        </div>
        <Menu mode="inline" theme={dark ? 'dark' : 'light'} selectedKeys={[selectedKey]} items={menuItems}
          onClick={({ key }) => navigate(key)} style={{ borderRight: 0, fontSize: 13 }} />
      </Sider>

      <Layout>
        {/* 顶栏 - 浅色 */}
        <Header style={{ padding: '0 20px', height: 48, lineHeight: '48px', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          borderBottom: '1px solid var(--lp-card-border)', position: 'sticky', top: 0, zIndex: 10, background: 'var(--lp-bg-soft)', backdropFilter: 'blur(12px)' }}>
          <span style={{ fontWeight: 600, fontSize: 14 }}>{currentName}</span>
          <Space>
            <Dropdown menu={{ items: [{ key: 'logout', icon: <LogoutOutlined />, label: '退出登录', onClick: logout }] }}>
            <Button type="text" style={{ height: 36 }}>
              <Avatar size="small" style={{ background: 'linear-gradient(135deg, var(--lp-primary), var(--lp-accent))' }}>管</Avatar>
            </Button>
          </Dropdown>
            <Button type="text" icon={dark ? <SunOutlined /> : <MoonOutlined />} onClick={toggleDark} title={dark ? '切换浅色' : '切换暗色'} />
          </Space>
        </Header>

        {/* 内容区 */}
        <Content style={{ margin: 12, minHeight: 360 }}>
          <ProgramBar />
          <div key={location.pathname} className="lp-page-enter">
            <Routes>
              <Route path="/dashboard" element={<Dashboard />} />
              <Route path="/rooms" element={<Rooms />} />
              <Route path="/rooms/:id" element={<RoomDetail />} />
              <Route path="/monitor" element={<Monitor />} />
              <Route path="/player" element={<Player />} />
              <Route path="/urls" element={<UrlGenerator />} />
              <Route path="/media" element={<Media />} />
              <Route path="/auth" element={<Auth />} />
              <Route path="/audit" element={<Audit />} />
              <Route path="/settings" element={<Settings />} />
              <Route path="*" element={<Navigate to="/dashboard" />} />
            </Routes>
          </div>
        </Content>
      </Layout>
    </Layout>
  );
}

// 强制改密（F-08）：mustChangePassword 时不可关闭，必须改密后才能进入
function ForceChangePassword({ onChanged }: { onChanged: () => void }) {
  const { message } = AntdApp.useApp();
  const [form] = Form.useForm();
  const [submitting, setSubmitting] = useState(false);
  const onOk = async () => {
    const v = await form.validateFields();
    if (v.newPassword !== v.confirm) { message.error('两次输入的新密码不一致'); return; }
    setSubmitting(true);
    try {
      await api.auth.changePassword(v.newPassword);
      message.success('密码已修改，即将进入系统');
      onChanged(); // 重新拉取会话，forceChangePwd 置否
    } catch (e) {
      const err = e as ApiError;
      message.error(err.response?.data?.error || '修改失败');
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '100vh', background: 'var(--lp-bg)' }}>
      <Card style={{ width: 380, boxShadow: '0 8px 24px rgba(0,0,0,0.08)' }} title="首次登录需修改密码">
        <Alert type="info" showIcon style={{ marginBottom: 16 }} message="检测到使用初始/弱密码，请先设置新密码后再使用系统。" />
        <Form form={form} layout="vertical">
          <Form.Item name="newPassword" label="新密码" rules={[
            { required: true, message: '请输入新密码' },
            { min: 12, message: '密码至少 12 位' },
            { pattern: /[a-z]/, message: '需含小写字母' },
            { pattern: /[A-Z]/, message: '需含大写字母' },
            { pattern: /[0-9]/, message: '需含数字' },
          ]}>
            <Input.Password placeholder="至少 12 位，含大小写字母与数字" />
          </Form.Item>
          <Form.Item name="confirm" label="确认新密码" rules={[{ required: true, message: '请再次输入' }]}>
            <Input.Password placeholder="再次输入新密码" />
          </Form.Item>
          <Button type="primary" block loading={submitting} onClick={onOk}>确认修改</Button>
        </Form>
      </Card>
    </div>
  );
}

export default function App() {
  // 登录态收口到 authStore（AD-17 / UX-DR-05），role 由后端 /api/me 返回，不再前端硬编码
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const setForceChangePwd = useAuthStore((s) => s.setForceChangePwd);
  const forceChangePwd = useAuthStore((s) => s.forceChangePwd);
  const dark = useUiStore((s) => s.dark);
  const [loading, setLoading] = useState(true);
  const navigate = useNavigate();

  // 主题切换同步到 <html data-theme>，驱动 index.css 的暗色令牌变体
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  }, [dark]);

  const init = async () => {
    try {
      const r = await api.me();
      setUser(r.data.user); // role 来自后端会话，去除硬编码（UX-DR-05）
      setForceChangePwd(!!r.data.user?.mustChangePassword);
    } catch {
      /* 未登录 */
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    init();
    // 启动即拉取播放/推流基址配置（AD-17-P1 / Story 4.1 地址统一收口）
    useConfigStore.getState().loadConfig();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- 仅挂载时初始化，init 身份每次渲染重建，故意不加入依赖

  // 登录成功后重新拉取会话（含 role），再跳转
  const onLogin = async () => {
    await init();
    navigate('/dashboard');
  };

  if (loading) return <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}><Spin size="large" /></div>;
  // 暗色模式（UX-DR-07）：主题算法由 uiStore.dark 驱动，覆盖全部界面
  const themeCfg = { algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm, token: { colorPrimary: dark ? '#60a5fa' : '#3b82f6', borderRadius: 8 } };
  return (
    <ConfigProvider theme={themeCfg}>
      {!user ? (
        <Login onOk={onLogin} />
      ) : forceChangePwd ? (
        // 强制改密 gate（F-08）：mustChangePassword 时阻断进主界面
        <ForceChangePassword onChanged={init} />
      ) : (
        <Suspense fallback={<div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}><Spin size="large" /></div>}>
          <MainLayout />
        </Suspense>
      )}
    </ConfigProvider>
  );
}
