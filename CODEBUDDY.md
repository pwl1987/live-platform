# CODEBUDDY.md This file provides guidance to CodeBuddy when working with code in this repository.

## 项目概览

直播中台（Live Platform）：基于 **ZLMediaKit (ZLM)** 的直播运营中台，提供全功能 Web 控制台。编排层（Node.js/Express）封装 ZLM 的 REST API，并通过 Docker socket 动态编排 ffmpeg 容器实现 ZLM 原生不支持的场景（假直播、插播、转码、角标合成、延时、切播）。

## 常用命令

### 启动全部服务（生产）
```bash
cd /home/ubuntu/live-platform
sudo docker compose up -d --build
```
构建并后台启动 `zlm` 与 `web` 两个服务。访问 `http://<SERVER_IP>:3000`，默认密码 `admin123`（存于 `config/password.json`）。首次启动前需在 `.env`/环境中设置 `SERVER_IP`、`WEB_PASSWORD`、`WEB_PORT` 及各 `ZLM_*` 端口变量。

### 后端本地开发（热重载）
```bash
cd web/server && npm install && npm run dev
```
`npm run dev` 使用 `node --watch index.js` 自动重启。后端监听 3000，依赖环境变量 `ZLM_HOST`(默认 `zlm`)、`ZLM_API_PORT`、`MEDIA_PATH`、`CONFIG_PATH`、`RECORD_PATH` 等。本地脱离 Docker 时需手动挂载 ZLM config.ini 或设置 `ZLM_SECRET`。

### 前端本地开发（Vite）
```bash
cd web/client && npm install && npm run dev
```
Vite 跑在 5173，已配置 `/api` 代理到 `localhost:3000`，可直接联调后端。前端类型/构建检查：`npm run build`（`tsc -b && vite build`）。

### 前端构建（生产镜像用）
```bash
cd web/client && npm run build
```
产物输出到 `web/client/dist`，由后端 `index.js` 以静态文件 serve（SPA fallback）。Dockerfile 多阶段构建：先构建前端再到 Node 运行时。

### 手动备份 / 迁移脚本
```bash
./scripts/backup-now.sh              # 打包 config/ media/ record/ zlm-config.ini
./scripts/migrate-json-to-sqlite.sh  # 在 json/sqlite 存储后端间迁移
```
备份脚本产出 tar.gz 到 `backups/`，可通过 `/api/backup/import` 上传恢复（解压到 `/`）。

### 测试与 Lint（重要）
本仓库**未配置任何测试框架或 lint 工具**（无 jest/vitest/eslint，package.json 仅有 `start`/`dev`）。新增验证请用 `curl` 直接打接口，例如：
```bash
curl -c cj -X POST localhost:3000/api/login -H 'Content-Type: application/json' -d '{"password":"admin123"}'
curl -b cj localhost:3000/api/rooms
```
对 ZLM 的调用可在 `web` 容器内用 `curl http://zlm:80/index/api/getServerConfig?secret=<secret>` 验证。

## 架构

### 整体拓扑
- `zlm` 服务：ZLMediaKit 流媒体内核，处理 RTMP/RTSP/HLS/HTTP-FLV/WebRTC/SRT 推拉流。启动后把随机 `secret` 写回挂载的 `zlm/conf/config.ini`。
- `web` 服务：单体 Express 应用，**同时承担后端 API 与前端静态托管**。挂载了 `docker.sock`，用于按需创建 ffmpeg 容器。
- `ffmpeg` 服务：`build-only` 基础镜像（`live-platform-ffmpeg:latest`），不运行，仅被 `docker-orchestrator` 通过 socket 引用。
- 数据流：推流 → ZLM →（可选 ffmpeg 编排）→ 各类拉流协议对外。ZLM 通过配置的 hook 回调地址把事件（on_publish/on_play/on_stream_changed 等）POST 到 `web:3000/api/hook/*`。

### 后端入口与路由
`web/server/index.js` 是唯一起点：装载安全响应头、CORS、JSON body、session、审计日志中间件，挂载 `/api` 与 `/api/v1`（等价）。所有业务路由集中在 `web/server/routes/index.js`（单文件、无子路由拆分）。路由内联调用各 `lib/*` 模块，鉴权用 `auth` 中间件（`req.session.user`），但 `/hook/*` 除外（ZLM 回调免登录）。

### 存储抽象（lib/store.js 门面 + lib/drivers/{json,sqlite}-driver.js + lib/sqlite-connection.js + lib/cache.js）
业务代码统一从 `store.js` 导入 `createCrudStore/readJSON/writeJSON/ensureStore/readRuntimeJSON/writeRuntimeJSON/deleteRuntimeJSON` 等（S0 Epic 1 统一门面，原 `store-factory.js`/`sqlite-store.js` 已删除）。`STORE_DRIVER` 环境变量切换 `json`（默认，写 `config/*.json` + `config/runtime/*.json`，原子写 + `.bak` 损坏回退）与 `sqlite`（`better-sqlite3`，按路径连接单例 + WAL，生产推荐启用）；切换对业务透明，无需改调用点。底层实现下沉 `lib/drivers/{json,sqlite}-driver.js`，连接单例在 `lib/sqlite-connection.js`，可插拔缓存后端在 `lib/cache.js`（`MemoryCacheBackend` 默认 / `RedisCacheBackend` 预留）。配置文件落在 `config/`，运行时状态在 `config/runtime/`。**修改存储逻辑时 json/sqlite 两套驱动实现都要保持同步（同一 `StoreDriver` 接口契约，详见 Epic 1 Story 1.4）。**

### 核心业务引擎
- `lib/room-manager.js`：**四状态机播出引擎** `pending → ready → live → ended`。`rooms` 对象封装状态转换（`ready` 推垫片、`start` 停垫片并启各功能、`stop` 清理、`reset` 重准备）。每个房间持有 `source/filler/forwards/transcode/record/insert/overlays/epg/schedule` 等子配置，状态变更会触发对应的 ZLM 调用与容器编排。含源断开监控（`getMediaInfo` 探测，无流 60s 自动 `ended`）。
- `lib/zlm-client.js`：ZLM REST 客户端封装。关键设计：`secret` 不从环境变量硬编码，而是从挂载的 `/app/config/zlm-config.ini` 正则读取（ZLM 随机生成）。所有 `get/post` 自动带 secret 并处理 `{code:0}` 约定。核心能力：流代理（`addStreamProxy`）、转推（`addStreamPusherProxy`）、ffmpeg 拉源兜底（`addFFmpegSource`）、录制（`startRecord/stopRecord`）、截图。
- `lib/docker-orchestrator.js`：通过 `docker.sock` 用 HTTP API 动态创建/停止/删除 `lp-` 前缀的 ffmpeg 容器（假直播、插播、转码、角标合成、延时、切播均在此运行）。容器挂载宿主机 `media/record/config` 路径（注意：docker.sock 创建容器必须用**宿主机绝对路径**，由 `HOST_MEDIA_PATH` 等环境变量传入），加入 compose 网络以访问 `zlm`。

### 编排功能模块（均基于 docker-orchestrator 或 zlm-client）
- `delay-manager.js`（延时播出）、`audio-manager.js`（音频归一化 + SSE 电平监控）、`switcher-manager.js`（主备/垫片紧急切播）、`overlay-manager.js`（角标水印 filter 构建）、`epg-manager.js`、`forward-manager.js`、`transcode-manager.js`、`insert-manager.js`、`record-scheduler.js`、`scheduler.js`（房间定时 cron）、`source-manager.js`、`stream-checker.js`、`playlist-manager.js`、`monitor.js`（仪表盘 host/容器/ZLM 三块指标）、`url-generator.js`。

### 安全与运维模块
- `lib/auth-manager.js` + `lib/password.js`：登录鉴权，默认 `admin123`，支持改密与强制改密标记。
- `lib/rate-limit.js`：登录 IP 限流锁定。
- `lib/audit.js`：操作审计日志（写操作 + `/api/me`，自动脱敏密码/token 字段）。
- `lib/backup.js`：定时备份调度 + 手动导出/导入。
- `index.js` 启动时调用 `scheduleBackups()` 与 `restoreSwitchers()`。

### 前端（web/client）
React 18 + Vite + TypeScript + Ant Design 5；状态用 `zustand`（`stores/`），图表用 `echarts`，播放器用 `flv.js`/`hls.js`。`src/api/index.ts` 是统一请求封装（baseURL `/api`，带 cookie）；`src/pages/` 对应各控制台页面（Rooms/RoomDetail/Media/Dashboard/Player/UrlGenerator/Settings/Login）。前端仅通过 REST + 一个 SSE 接口（`/api/rooms/:id/audio/monitor`）与后端通信。

### 关键约定与坑
- ZLM `secret` 动态：改 conf 后 web 容器需能读到挂载的 `zlm-config.ini`，否则 API 调用失败。
- 容器编排必须用宿主机路径挂载（`HOST_*` 环境变量），不能用容器内路径。
- 后端已有 `node --test` 单测（253+）与 CI `backend`/`frontend`/`gate` 门禁，改动务必跑 `npm test`；前端已加 `eslint`（flat config）+ CI `frontend` 门禁（Epic 6 复盘 AI-1）。服务端改动不应再以"手动 curl 回归"替代单测。
- `docs/建议.md` 是一份安全评审（指出弱口令、缺 CSRF/限流/审计等），其中的接口路径与当前代码有出入，以 `routes/index.js` 为准。
- **测试隔离约定（Epic 6 AI-5）**：新增「导入即写 / 写 `config`」的模块，其测试**必须**采用 6-1 模式——`before` 钩子设隔离 `CONFIG_PATH` + `HOST_CONFIG_PATH` 临时目录、`process.env` 注入后**动态 import**，确保零真实 `config/` 写入、无跨测试污染。禁止在单测中直接读写仓库内 `config/`。
- **编辑后核对纪律（Epic 6 AI-6）**：本仓库曾出现 `replace_in_file` 报告成功但实际未落盘（并行编辑错位假性成功）。**任何文件编辑后必须 grep/读取核对落盘**，尤其是单文件内多次编辑或并行编辑时；追踪产物（`_bmad-output/`，已被 gitignore）的状态变更不随 commit 入库，评审时勿以 git 推断正确性，需直接核对文件。
