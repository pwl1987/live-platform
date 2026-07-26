# 服务端架构（web/server）

直播中台后端是单体 Express 应用，**同时承担后端 REST API 与前端静态托管**。Node ≥24 + Express 4 + ESM，使用 `pino` 日志、`node-cron` 定时、`multer` 上传、`helmet` 安全头，原生 `node:sqlite`（需 `--experimental-sqlite`）。

## 1. 进程入口与中间件链（`index.js`）

装载顺序（自上而下）：

1. **请求 ID**：为每个请求分配 `X-Request-Id`。
2. **访问日志**：`pino-http` 记录请求/响应。
3. **安全响应头**：`helmet` + 自定义 CSP / HSTS。
4. **`POST /api/csp-report`**：CSP 违规上报（公开端点，内联于 index.js）。
5. **CORS**：白名单来源。
6. **Body 解析**：JSON / urlencoded，默认 1mb 上限。
7. **Cookie / Session**：`cookie-parser` + `express-session`（登录态）。
8. **审计日志中间件**：所有写操作 + `/api/me` 自动记录（脱敏 `password/token/secret`）。
9. **CSRF 保护**：仅对 `/api`、`/api/v1` 下「已认证 + 非安全方法」生效；double-submit token。免校验路径：`/login`、`/csrf-token`、`/csp-report`、`/hook/*`、`/healthz`、`/health`。
10. **挂载路由**：`/api` 与 `/api/v1` **等价**挂载同一组子路由。

## 2. 路由装配（8 子路由）

`routes/index.js` 聚合 8 个子路由文件（CODEBUDDY.md 描述的「单文件路由」已演进为多文件）：

| 子路由 | 文件 | 鉴权 |
|----|----|----|
| health | `routes/health.js` | 免登录 |
| auth | `routes/auth.js` | 登录/登出/改密公开，其余 `auth` |
| rooms | `routes/rooms.js` | 全部 `auth` |
| media | `routes/media.js` | 全部 `auth` |
| hook | `routes/hook.js` | **免登录**（ZLM 回调，内部校验 secret） |
| streams | `routes/streams.js` | 全部 `auth` |
| backup | `routes/backup.js` | 全部 `auth` |
| settings | `routes/settings.js` | 全部 `auth` |

共享 `auth` 中间件（`routes/_shared.js`）：校验 `req.session.user`，`/hook/*` 放行。

## 3. 存储抽象层（透明切换 json / sqlite）

业务代码一律从 `store-factory.js` 导入 `createCrudStore / readJSON / writeJSON / ensureStore`，不直接碰文件或 DB。`STORE_DRIVER` 环境变量切换：

- **json（默认）**：写 `config/*.json`，原子写 + `.bak` 损坏回退。
- **sqlite**：Node 24 原生 `node:sqlite`，WAL 模式。

切换对业务透明，调用点不变。两类实现（`store.js` / `sqlite-store.js`）API 完全兼容：
- `kv_store` 表：业务集合（rooms/overlays/...）。
- `runtime_kv` 表：运行时状态（config/runtime/ 命名空间）。
- `audit_log` 表：审计日志（独立，仅 SQLite 模式生效）。

分页（Story 6-2）：`store.list({page,limit})` 支持分页，`limit` 默认 50、硬上限 100；无参时返回完整数组（监控/节目栏内部视图依赖此向后兼容行为）。

## 4. 核心业务引擎

- **`room-manager.js`**：四状态机播出引擎 `pending → ready → live → ended`。`rooms` 对象封装 `ready`（推垫片）、`start`（停垫片并启各功能）、`stop`（清理）、`reset`（重准备）。每个房间持有 `source/filler/forwards/transcode/record/insert/overlays/epg/schedule` 子配置；含源断开监控（无流 60s 自动 `ended`）。
- **`zlm-client.js`**：ZLMediaKit REST 客户端。`secret` 从挂载的 `zlm-config.ini` 正则读取（ZLM 随机生成，不硬编码）；自动带 secret、`{code:0}` 约定封装；能力：流代理、转推、ffmpeg 拉源兜底、录制、截图。

## 5. 编排功能模块（基于 docker-orchestrator 或 zlm-client）

`delay-manager`（延时）、`audio-manager`（音频归一化 + SSE 电平）、`switcher-manager`（主备/垫片紧急切播）、`overlay-manager`（角标水印 filter）、`epg-manager`、`forward-manager`、`transcode-manager`、`insert-manager`、`record-scheduler`、`scheduler`（房间 cron）、`source-manager`、`stream-checker`、`playlist-manager`、`monitor`（仪表盘指标）、`url-generator`。

- **`docker-orchestrator.js`**：经 `docker.sock`（HTTP API）动态创建/停止/删除 `lp-` 前缀 ffmpeg 容器。挂载**宿主机绝对路径**（由 `HOST_*` 环境变量经 `host-paths.js` 解析）。
- **`host-paths.js`**：集中解析 `HOST_MEDIA_PATH/HOST_RECORD_PATH/HOST_CONFIG_PATH`，单一 `HOST_ROOT` 默认回退（Story 6-4）。
- **`quality-checker.js`**：ffprobe 质量巡检，产物落 `HOST_CONFIG_PATH/runtime/quality`。

## 6. 安全与运维模块

`auth-manager.js` + `password.js`（登录/改密/强制改密）、`rate-limit.js`（登录 IP 限流锁定）、`audit.js`（操作审计）、`backup.js`（定时备份 + 导入恢复，RSA 签名校验 + 路径穿越防护）、`cron-utils.js`（cron 校验单一真相源 `node-cron.validate`，Story 6-3）、`proc-utils.js`（进程工具）。

## 7. 关键约定与坑

- ZLM `secret` 动态：改 conf 后 web 容器必须能读挂载的 `zlm-config.ini`，否则 API 失败。
- 容器编排必须用宿主机路径（`HOST_*`），不能用容器内路径。
- `npm run ci` = `eslint . --max-warnings 0` + `node --test`；合并门禁为 CI 的 `gate` job。
- 服务端无前端无关依赖；前端为独立 Vite 工程，构建后由本服务静态托管。
