# 组件清单（前端，web/client）

前端为 React 18 + Vite + TS + Ant Design 5 SPA，状态用 `zustand`，图表 `echarts`，播放器 `flv.js`/`hls.js`。

## 1. 页面（`src/pages/`）

| 页面 | 文件 | 职责 | 关联后端 |
|----|----|----|----|
| 登录 | `Login.tsx` | 密码登录、获取 CSRF token | `/api/login`、`/api/csrf-token` |
| 鉴权 | `Auth.tsx` | token / IP 白名单配置 | `/api/auth` |
| 房间列表 | `Rooms.tsx` | 房间 CRUD、分页列表、状态机操作 | `/api/rooms*` |
| 房间详情 | `RoomDetail.tsx` | 单房间全部子功能编排面板 | `/api/rooms/:id/*` |
| 媒体库 | `Media.tsx` | 素材上传、播放列表、威胁复核 | `/api/media*` |
| 监看墙 | `Monitor.tsx` | 多画面监看 | `/api/dashboard`、`/api/ffmpeg-containers` |
| 仪表盘 | `Dashboard.tsx` | 系统指标可视化（echarts） | `/api/dashboard` |
| 播放器 | `Player.tsx` | flv.js / hls.js 拉流 | `/api/urls` 生成地址 |
| 地址生成 | `UrlGenerator.tsx` | 推拉流地址生成 | `/api/urls` |
| 审计 | `Audit.tsx` | 操作审计日志查询 | `/api/audit` |
| 设置 | `Settings.tsx` | 运维配置、调优旋钮、备份 | `/api/settings/*`、`/api/backup/*` |

## 2. 全局状态（`src/stores/`）

| Store | 职责 |
|----|----|
| `authStore.ts` | 登录态、CSRF token、当前用户 |
| `roomStore.ts` | 房间列表/详情/状态机 |
| `configStore.ts` | 全局配置/环境变量展示 |
| `monitorStore.ts` | 仪表盘/监看指标 |
| `uiStore.ts` | UI 偏好（主题/布局等） |

## 3. 通信层

- `src/api/index.ts`：统一请求封装，`baseURL=/api`，携带 cookie；写操作自动附加 CSRF double-submit token。
- 唯一 SSE：`/api/rooms/:id/audio/monitor`（音频电平）。其余 REST。

## 4. 第三方库

- `antd` v5：表单/表格/布局组件。
- `zustand`：轻量全局状态。
- `echarts`：仪表盘图表。
- `flv.js` / `hls.js`：低延迟/自适应拉流播放。
- `react-router`：页面路由（配置于 `App.tsx`）。

## 5. 复用组件（`src/components/`，如有）

项目以页面 + store + antd 为主，通用组件（如房间卡片、流预览、状态徽标）可在 `src/components/` 查找；本扫描未穷举其内部实现，按需补充。
