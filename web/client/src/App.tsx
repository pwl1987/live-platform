import { useEffect, useState, lazy, Suspense } from 'react';
import { Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Layout, Menu, theme, Button, Avatar, Dropdown, Spin } from 'antd';
import {
  DashboardOutlined, HomeOutlined, FolderOpenOutlined, SettingOutlined,
  LogoutOutlined, ThunderboltOutlined, SafetyOutlined, PlayCircleOutlined,
  LinkOutlined,
} from '@ant-design/icons';
import api from './api';
import { useConfigStore } from './stores/configStore';
import { useAuthStore } from './stores/authStore';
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

const { Header, Sider, Content } = Layout;

// 菜单分组（type: 'group' 实现分组标题）
const menuItems = [
  { type: 'group' as const, key: 'g-main', label: '播出管理', children: [
    { key: '/dashboard', icon: <DashboardOutlined />, label: '仪表盘' },
    { key: '/rooms', icon: <HomeOutlined />, label: '直播间管理' },
  ]},
  { type: 'group' as const, key: 'g-tool', label: '工具', children: [
    { key: '/player', icon: <PlayCircleOutlined />, label: '播放器' },
    { key: '/urls', icon: <LinkOutlined />, label: '地址生成器' },
    { key: '/media', icon: <FolderOpenOutlined />, label: '素材库' },
  ]},
  { type: 'group' as const, key: 'g-sys', label: '系统', children: [
    { key: '/auth', icon: <SafetyOutlined />, label: '鉴权配置' },
    { key: '/settings', icon: <SettingOutlined />, label: '系统设置' },
  ]},
];

const ROUTE_NAMES: any = {
  '/dashboard': '仪表盘', '/rooms': '直播间管理', '/player': '播放器',
  '/urls': '地址生成器', '/media': '素材库', '/auth': '鉴权配置', '/settings': '系统设置',
};

function MainLayout() {
  const location = useLocation();
  const navigate = useNavigate();
  const [collapsed, setCollapsed] = useState(false);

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
      <Sider collapsible collapsed={collapsed} onCollapse={setCollapsed} theme="light" width={180}
        style={{ overflow: 'auto', height: '100vh', position: 'sticky', top: 0, borderRight: '1px solid var(--lp-card-border)', background: '#fff' }}>
        <div className="lp-logo">
          <ThunderboltOutlined className="lp-logo-icon" />
          {!collapsed && <span className="lp-logo-text">直播中台</span>}
        </div>
        <Menu mode="inline" theme="light" selectedKeys={[selectedKey]} items={menuItems}
          onClick={({ key }) => navigate(key)} style={{ borderRight: 0, fontSize: 13 }} />
      </Sider>

      <Layout>
        {/* 顶栏 - 浅色 */}
        <Header style={{ padding: '0 20px', height: 48, lineHeight: '48px', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          borderBottom: '1px solid var(--lp-card-border)', position: 'sticky', top: 0, zIndex: 10, background: 'rgba(255,255,255,0.9)', backdropFilter: 'blur(12px)' }}>
          <span style={{ fontWeight: 600, fontSize: 14 }}>{currentName}</span>
          <Dropdown menu={{ items: [{ key: 'logout', icon: <LogoutOutlined />, label: '退出登录', onClick: logout }] }}>
            <Button type="text" style={{ height: 36 }}>
              <Avatar size="small" style={{ background: 'linear-gradient(135deg, #3b82f6, #8b5cf6)' }}>管</Avatar>
            </Button>
          </Dropdown>
        </Header>

        {/* 内容区 */}
        <Content style={{ margin: 12, minHeight: 360 }}>
          <div key={location.pathname} className="lp-page-enter">
            <Routes>
              <Route path="/dashboard" element={<Dashboard />} />
              <Route path="/rooms" element={<Rooms />} />
              <Route path="/rooms/:id" element={<RoomDetail />} />
              <Route path="/player" element={<Player />} />
              <Route path="/urls" element={<UrlGenerator />} />
              <Route path="/media" element={<Media />} />
              <Route path="/auth" element={<Auth />} />
              <Route path="/settings" element={<Settings />} />
              <Route path="*" element={<Navigate to="/dashboard" />} />
            </Routes>
          </div>
        </Content>
      </Layout>
    </Layout>
  );
}

export default function App() {
  // 登录态收口到 authStore（AD-17 / UX-DR-05），role 由后端 /api/me 返回，不再前端硬编码
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const setForceChangePwd = useAuthStore((s) => s.setForceChangePwd);
  const [loading, setLoading] = useState(true);
  const navigate = useNavigate();

  const init = async () => {
    try {
      const r: any = await api.me();
      setUser(r.user); // role 来自后端会话，去除硬编码（UX-DR-05）
      setForceChangePwd(!!r.user?.mustChangePassword);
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
  }, []);

  // 登录成功后重新拉取会话（含 role），再跳转
  const onLogin = async () => {
    await init();
    navigate('/dashboard');
  };

  if (loading) return <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}><Spin size="large" /></div>;
  if (!user) return <Login onOk={onLogin} />;
  return (
    <Suspense fallback={<div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}><Spin size="large" /></div>}>
      <MainLayout />
    </Suspense>
  );
}
