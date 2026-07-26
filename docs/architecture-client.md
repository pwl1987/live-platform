# 前端架构（web/client）

React 18 + Vite + TypeScript + Ant Design 5 单页应用（SPA）。状态用 `zustand`，图表用 `echarts`，播放器用 `flv.js` / `hls.js`。构建产物 `web/client/dist` 由后端以 SPA fallback 静态托管。

## 1. 工程结构

```
web/client/
  src/
    api/index.ts      统一请求封装（baseURL /api，带 cookie）
    pages/            控制台页面
    stores/           zustand 全局状态
    components/       复用组件（如有）
    App.tsx           根组件 + 路由
  vite.config.ts      /api 代理到 localhost:3000（本地联调）
  package.json        scripts: dev / build(=tsc -b && vite build) / preview
```

## 2. 页面（`src/pages/`）

| 页面 | 文件 | 职责 |
|----|----|----|
| 登录 | `Login.tsx` | 密码登录，获取 CSRF token |
| 鉴权 | `Auth.tsx` | token / IP 白名单配置 |
| 房间列表 | `Rooms.tsx` | 房间 CRUD、状态机操作、分页列表 |
| 房间详情 | `RoomDetail.tsx` | 单房间全部子功能编排（源/垫片/转码/录制/插播/角标/EPG/延时/切播/音频） |
| 媒体库 | `Media.tsx` | 素材上传、播放列表、威胁扫描复核 |
| 监看墙 | `Monitor.tsx` | 多画面监看（host/容器/ZLM 指标） |
| 仪表盘 | `Dashboard.tsx` | 系统指标可视化（echarts） |
| 播放器 | `Player.tsx` | flv.js / hls.js 拉流播放 |
| 地址生成 | `UrlGenerator.tsx` | 推拉流地址生成 |
| 审计 | `Audit.tsx` | 操作审计日志查询 |
| 设置 | `Settings.tsx` | 运维配置读写、调优旋钮、备份 |

> 注：`CODEBUDDY.md` 列出的页面集合与当前一致；路由配置位于 `App.tsx`（react-router）。

## 3. 状态管理（`src/stores/`）

| Store | 职责 |
|----|----|
| `authStore.ts` | 登录态、CSRF token、当前用户 |
| `roomStore.ts` | 房间列表/详情/状态机 |
| `configStore.ts` | 全局配置/环境变量展示 |
| `monitorStore.ts` | 仪表盘/监看指标 |
| `uiStore.ts` | UI 偏好（主题/布局等） |

## 4. 服务端通信

- **`api/index.ts`**：统一 `axios`/`fetch` 封装，`baseURL = /api`，携带 cookie（含 session）。写操作自动附带 CSRF double-submit token（从 `/api/csrf-token` 获取）。
- **唯一 SSE 接口**：`/api/rooms/:id/audio/monitor`（音频电平实时推送）。其余均为 REST。
- 前端仅通过 REST + 该 SSE 与后端通信，不直接访问 ZLM 或 docker。

## 5. 构建与联调

- 本地：`cd web/client && npm run dev` → Vite 跑 5173，`/api` 代理到 `localhost:3000`。
- 生产：`npm run build`（`tsc -b && vite build`）→ 产物进 `dist`，由后端托管。
- 类型/构建检查即前端 CI 门禁（`npm run build`，未引入 eslint 门禁，见 Epic 6 复盘 AI-1）。
