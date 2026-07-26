# 源码树分析

> 基于 exhaustive 扫描；以实际文件结构为准。根目录另有 `CODEBUDDY.md`（AI 指引）、`docs/建议.md`（安全评审）、`README.md`、`docker-compose.yml`、`.env.example`。

## 顶层结构

```
live-platform/
  web/
    client/                # 前端 SPA（React18+Vite+TS+AntD5）
      src/
        api/index.ts       统一请求封装（/api, 带 cookie + CSRF）
        pages/             11 个控制台页面
        stores/            5 个 zustand store
        components/        复用组件
        App.tsx            根 + 路由
      vite.config.ts       /api 代理 localhost:3000
      package.json
    server/                # 后端单体 Express
      index.js             入口（中间件链 + 内联端点）
      routes/              8 子路由 + _shared.js(auth)
      lib/                 业务引擎 / 编排模块 / 安全运维 / 存储抽象 / 工具
        __tests__/         node:test 单测
      eslint.config.js     flat config（--max-warnings 0）
      package.json         scripts: start/dev/test/lint/ci
    Dockerfile             多阶段（先 build 前端再拷 dist）
  ffmpeg/                  # ffmpeg 编排基础镜像（build-only）
    Dockerfile             Ubuntu24.04 + ffmpeg（阿里云源）
  zlm/                     # ZLMediaKit 内核
    conf/config.ini        挂载配置（secret 动态写回）
    Dockerfile
  config/                  # 业务配置（json 驱动）
    *.json                 rooms/overlays/epg/forwards/transcodes/sources/password
    runtime/               运行时状态（quality/容器ID/流状态）
  scripts/                 # 运维脚本
    backup-now.sh          打包 config/media/record/zlm-config.ini
    migrate-json-to-sqlite.sh  json<->sqlite 迁移
    *.sh
  docker-compose.yml       zlm / web / ffmpeg(build-only) / docker-socket-proxy
  .env.example             部署变量模板
  .env                     本地变量（被 gitignore，含真实口令，勿提交）
```

## 后端 lib 模块归类（`web/server/lib/`）

| 归类 | 模块 |
|----|----|
| 核心业务引擎 | `room-manager.js`（四状态机）、`zlm-client.js`（REST 封装） |
| 编排功能模块 | `docker-orchestrator.js`、`delay-manager.js`、`audio-manager.js`、`switcher-manager.js`、`overlay-manager.js`、`epg-manager.js`、`forward-manager.js`、`transcode-manager.js`、`insert-manager.js`、`record-scheduler.js`、`scheduler.js`（cron）、`source-manager.js`、`stream-checker.js`、`playlist-manager.js`、`monitor.js`、`url-generator.js`、`quality-checker.js` |
| 安全与运维 | `auth-manager.js`、`password.js`、`rate-limit.js`、`audit.js`、`backup.js`、`cron-utils.js` |
| 存储抽象 | `store-factory.js`、`store.js`（json）、`sqlite-store.js`（sqlite） |
| 工具 | `host-paths.js`（HOST_* 集中）、`proc-utils.js` |

## 测试与质量

- `web/server/lib/__tests__/`：纯函数/单元单测，覆盖 room-manager、docker-orchestrator、transcode-manager、quality-checker、host-paths、cron-utils、store-pagination、sqlite-store 等。
- 测试隔离模式：`before` 钩子设隔离 `CONFIG_PATH` 临时目录 + 动态 import，避免污染真实 `config/`（Story 6-1 确立，6-5 推广）。
- 门禁：`npm run ci` = `eslint . --max-warnings 0 && node --test`；CI 单一 `gate` job 阻断合并（Epic 6）。

## 关键文件速查

| 需求 | 文件 |
|----|----|
| 路由总装 | `web/server/routes/index.js` |
| 房间状态机 | `web/server/lib/room-manager.js` |
| ZLM 调用 | `web/server/lib/zlm-client.js` |
| 容器编排 | `web/server/lib/docker-orchestrator.js` |
| 宿主机路径 | `web/server/lib/host-paths.js` |
| 存储切换 | `web/server/lib/store-factory.js` |
| 部署编排 | `docker-compose.yml` |
| 部署变量 | `.env.example` |
