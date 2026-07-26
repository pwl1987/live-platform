# 开发指南

## 0. 前置条件

- Node ≥ 22.5（推荐 Node 24 LTS，原生 `node:sqlite` 需 `--experimental-sqlite`；`web/Dockerfile` 已设 `NODE_OPTIONS`）。
- Docker + docker compose（本地联调 ZLM / ffmpeg 编排需要）。
- 包管理：npm（锁文件 `package-lock.json` 已同步，`npm ci` 可重现）。

## 1. 后端本地开发（`web/server`）

```bash
cd web/server
npm install
npm run dev          # node --watch index.js，热重载，监听 3000
```

- 关键环境变量：`ZLM_HOST`（默认 `zlm`）、`ZLM_API_PORT`、`MEDIA_PATH`、`CONFIG_PATH`、`RECORD_PATH`、`STORE_DRIVER`（json|sqlite）、`SQLITE_PATH`、`HOST_MEDIA_PATH/HOST_RECORD_PATH/HOST_CONFIG_PATH`（经 `host-paths.js` 解析，默认 `/home/ubuntu/live-platform`）。
- 脱离 Docker 时需手动挂载 ZLM `config.ini` 或设置 `ZLM_SECRET`。

## 2. 前端本地开发（`web/client`）

```bash
cd web/client
npm install
npm run dev          # Vite 跑 5173，/api 代理到 localhost:3000
```

- 类型/构建检查：`npm run build`（`tsc -b && vite build`）——即前端 CI 门禁。
- 联调：后端 `npm run dev` 跑 3000，前端Vite 代理 `/api` → 直接联调。

## 3. 测试与 Lint（后端）

```bash
cd web/server
npm test             # node --test，全量单测（CONFIG_PATH 隔离，无真实写入）
npm run lint         # eslint . --max-warnings 0（warning 也阻断）
npm run ci           # lint && test（合并门禁本地等价）
```

- 测试隔离模式：导入即写 `config/` 的模块，测试用 `before` 钩子设临时 `CONFIG_PATH` + 动态 import。
- 前端目前无 eslint 门禁（Epic 6 AI-1 待办）。

## 4. 构建生产镜像

```bash
sudo docker compose up -d --build    # 构建 zlm + web（多阶段：先 build 前端）
```

`web/Dockerfile` 多阶段：先 `npm run build` 前端 → 产物进 `/app/client/dist` → 后端 `index.js` 以 SPA fallback 托管。

## 5. 手动回归（无自动化 e2e）

后端改动用 `curl` 打接口：

```bash
curl -c cj -X POST localhost:3000/api/login -H 'Content-Type: application/json' -d '{"password":"admin123"}'
curl -b cj localhost:3000/api/rooms
```

ZLM 调用可在 `web` 容器内验证：

```bash
curl http://zlm:80/index/api/getServerConfig?secret=<secret>
```

## 6. 调试要点

- ZLM secret 动态：改 `zlm/conf/config.ini` 后，`web` 容器须能读挂载文件，否则 API 失败。
- 容器编排必须挂**宿主机绝对路径**（`HOST_*`），不可用容器内路径。
- 存储切换（json↔sqlite）对业务透明；迁移用 `scripts/migrate-json-to-sqlite.sh`。
