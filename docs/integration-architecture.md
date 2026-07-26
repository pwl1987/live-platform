# 集成架构（多部件协同）

直播中台由 4 个可独立构建的部件 + 基础设施组成，运行时通过 Docker 网络与 docker.sock 协同。

## 1. 部件与职责

| 部件 | 构建 | 运行时角色 |
|----|----|----|
| `zlm` | `zlmediakit/zlmediakit:master` + 挂载 `zlm/conf/config.ini` | 流媒体内核：RTMP/RTSP/HLS/HTTP-FLV/WebRTC/SRT 推拉流 |
| `web` | 多阶段（先 build 前端再 Node 运行时） | 单体 Express：REST API + 前端托管 + 经 docker.sock 编排 ffmpeg |
| `ffmpeg` | `live-platform-ffmpeg:latest`（build-only） | 基础镜像，不运行，被 `docker-orchestrator` 引用创建 `lp-` 容器 |
| `docker-socket-proxy` | TCP 代理 | 收敛 docker socket 暴露面（仅放行编排所需 API） |

## 2. 数据流

```
推流端 ──RTMP/RTSP──▶ ZLM ──▶ [可选 ffmpeg 编排容器]
                                  │ (假直播/插播/转码/角标/延时/切播)
                                  ▼
                              ZLM 各输出协议 ──▶ 拉流端 (flv.js/hls.js/WebRTC)

ZLM ──hook 回调(on_publish/on_play/...)──▶ web /api/hook/* (免登录, 校验 secret)
web ──REST(index/api)──▶ ZLM REST API (secret 从 zlm-config.ini 读取)
web ──docker.sock──▶ 创建/停止 lp-* ffmpeg 容器 (宿主机路径挂载 HOST_*)
```

## 3. 关键集成点

- **ZLM secret 动态**：ZLM 首次启动随机生成 secret 并写回 `zlm/conf/config.ini`。`web` 容器通过挂载读该文件（正则），所有 ZLM REST 调用自动带 secret。改 conf 后 `web` 必须能读挂载文件。
- **Hook 回调**：ZLM 配置 hook 地址指向 `web:3000/api/hook/*`；`web` 内部校验 secret，免登录处理流生命周期事件，驱动房间状态机（`pending→ready→live→ended`）。
- **docker 编排**：`docker-orchestrator.js` 经 `docker-socket-proxy` 调 Docker HTTP API，用**宿主机绝对路径**（`HOST_*` 经 `host-paths.js`）挂载 `media/record/config`，容器加入 compose 网络访问 `zlm`。
- **前端托管**：`web` 静态托管 `web/client/dist`（SPA fallback），前端仅通过 `/api` REST + 一个 SSE（`/api/rooms/:id/audio/monitor`）与后端通信，不直接触 ZLM/docker。

## 4. 存储驱动切换对集成的影响

- `json` ↔ `sqlite` 仅改变业务配置落盘方式，**不影响** ZLM/docker 集成。
- `sqlite` 模式审计日志独立写入 `audit_log` 表；`json` 模式审计可能降级（以源码为准）。

## 5. 安全边界

- `docker-socket-proxy` 限制 `web` 对 docker 的能力（仅编排所需）。
- 备份导入用 RSA 分离签名校验 + 路径穿越防护（`backup.js`）。
- CSRF double-submit 保护已认证写操作；登录 IP 限流（`rate-limit.js`）。
- 公开端点仅：`/api/login`、`/api/healthz`、`/api/health`、`/api/csp-report`、`/media/*`、`/api/hook/*`（校验 secret）。

## 6. 可观测性

- 仪表盘：`/api/dashboard` 聚合 host / 容器 / ZLM 三块指标（`monitor.js`）。
- 审计：`/api/audit` 查询操作日志（`audit.js`，脱敏 password/token/secret）。
- 质量巡检：ffprobe 产物落 `HOST_CONFIG_PATH/runtime/quality`，经 `/api/rooms/:id/quality*` 与 SSE 暴露。
