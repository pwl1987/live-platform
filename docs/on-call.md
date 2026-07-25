# 直播中台 On-Call 运维手册（Epic 2 / 2-6）

> 目标：值班同学拿到告警后能 5 分钟内定位、15 分钟内止血。本文档与 Epic 2 落地的可观测/韧性能力对齐。

## 1. 监控与告警面板

| 观测面 | 入口 | 说明 |
|---|---|---|
| 存活探针 | `GET /api/healthz` | K8s/docker liveness，进程在跑即 `200`，无外部依赖 |
| 就绪探针 | `GET /api/health` | 返回 `200`/`503` + `checks.zlm` / `checks.docker` 明细（ZLM 可达性、docker socket 可达性） |
| 仪表盘 | `GET /api/monitor` | host / 容器 / ZLM 三块指标（CPU、内存、容器状态、ZLM 流数） |
| 音频电平 | `GET /api/rooms/:id/audio/monitor` (SSE) | 实时音量监控，判断某路是否静音/爆音 |
| 访问日志 | stdout（pino JSON） | 每条请求含顶层 `reqId`，与响应头 `X-Request-Id` 同源，用于链路关联 |
| 错误响应 | `4xx/5xx` body | `errorEnvelope` 含 `requestId`，排查时以此为锚点查日志 |

**日志查询范式**（结构化 JSON，可按字段 grep）：
```bash
# 按 requestId 串联一次请求的全链路
kubectl logs deploy/live-web | grep '"reqId":"<X-Request-Id>"'

# 仅看错误与告警
kubectl logs deploy/live-web | grep '"level":50\|"level":40'

# 看优雅关闭/容器清理
kubectl logs deploy/live-web | grep '\[shutdown\]'
```

## 2. 告警阈值建议（参考）

| 指标 | 告警 | 严重 | 动作 |
|---|---|---|---|
| `/api/health` 连续 503 > 1m | 页面 | — | 查 ZLM / docker socket（见 3.2 / 3.3） |
| `checks.docker.ok == false` | 页面 | — | ffmpeg 编排能力丧失，转码/插播/延时停摆 |
| `checks.zlm.ok == false` | 页面 | 致命 | 全平台推拉流中断 |
| 容器 CPU > 80% 持续 5m | 页面 | — | 查是否流数突增或某 ffmpeg 容器失控 |
| web 容器内存 > 80% | 页面 | — | 可能内存泄漏，准备滚动重启 |
| 某路 `audio/monitor` 持续静音 | 页面 | — | 源断流或音量异常（见 3.4） |

## 3. 故障场景 Runbook

### 3.1 web 控制台无响应 / 502
1. `GET /api/healthz`：若非 `200` → 进程崩溃，看容器状态与最近日志（崩溃前有 `level:50` 错误）。
2. 容器是否 OOM（`docker inspect` / kubectl describe 看 `OOMKilled`）：是则滚重新部署（2-1 已限制 1G，确认宿主机余量）。
3. 进程卡死但存活探针正常：看 `GET /api/monitor` 的 host 指标，必要时 `kill -TERM <pid>` 走优雅关闭（SIGTERM → 停收新连接 → 清理 `lp-*` 容器 → 退出，退出码 0）。

### 3.2 ZLM 不可达（checks.zlm.ok == false）
1. 查 zlm 容器状态：`docker ps | grep zlm`；`docker logs zlm --tail 50`。
2. 看 ZLM `secret` 是否正常（web 从挂载的 `zlm-config.ini` 读取；配置文件损坏会导致全部 API 失败）。
3. 重启 zlm 服务；若 secret 变化，确认 web 容器能读到更新后的 ini（否则 web 需重启以重读）。

### 3.3 docker socket 不可达（checks.docker.ok == false）
- 表现：所有依赖 ffmpeg 编排的功能（假直播/插播/转码/延时/切播）失效；`lp-*` 容器无法创建或清理。
1. 查 `DOCKER_PROXY_URL` 是否可达、docker daemon 是否存活。
2. 确认 `docker.sock` 正确挂载到 web 容器。
3. 宿主机磁盘满也会导致 docker 无响应：查 `df -h`。

### 3.4 某路直播异常（黑屏/无音/卡顿）
1. 用 `GET /api/rooms/:id/audio/monitor` (SSE) 看音量：持续 0 → 源断流或静音。
2. 查房间状态：`GET /api/rooms/:id`，看 `source`/`filler`/`forwards` 子配置。
3. 源断流 60s 自动 `ended`：确认上游推流是否恢复；必要时 `reset` 重新准备垫片与功能。
4. 流卡顿：查 ZLM 与网络，必要时切备源（switcher）。

### 3.5 关闭/重启 web 服务
- **务必发 SIGTERM（不是 SIGKILL）**：优雅关闭会清理本实例创建的 `lp-*` 容器，避免孤儿 ffmpeg 容器残留占用资源。
- `docker compose down` / k8s 滚动更新默认发 SIGTERM，已配置 `SHUTDOWN_TIMEOUT_MS`（默认 15s）兜底；超时则强制断开在途连接。
- 极端 hang 才会由 hardTimer 强制退出（进程退出码 1，需排查）。

## 4. 应急逃生阀

| 场景 | 变量 / 手段 | 说明 |
|---|---|---|
| CSRF 误拦截合法写请求 | `CSRF_ENABLED=false` | 关闭 CSRF（仅应急，恢复后必须翻回） |
| 备份导入验签失败（紧急恢复） | `BACKUP_ALLOW_UNSIGNED_IMPORT=true` | 允许导入未签名备份（应急，恢复后关闭） |
| 登录被锁定 | 重启 web / 等 15m 限流窗口 | IP 级限流，短时多次失败锁定 |
| 密钥丢失 | 用 `config/backup-public.pem` 重新验签；私钥 `backup-private.pem` 必须离线保管 | 签名验签机制依赖密钥对 |

## 5. 备份与恢复

- 定时备份由 `lib/backup.js` 调度；手动 `GET /api/backup/export` 导出 tar.gz。
- 恢复：`POST /api/backup/import`（上传 tar.gz，解压到 `/`）。生产环境默认强制验签（`BACKUP_ALLOW_UNSIGNED_IMPORT=false`）。
- 备份前确认 RSA 公钥 `config/backup-public.pem` 与离线私钥一致，避免恢复时验签失败。

## 6. 值班检查清单（每班）

- [ ] `/api/health` 返回 `200` 且 `checks.zlm` / `checks.docker` 均为 ok
- [ ] `/api/monitor` 三块指标无持续异常
- [ ] 最近 24h 无 `level:50` 错误与未处理的优雅关闭异常
- [ ] 备份任务最近一次成功（export 产出存在）
- [ ] 私钥 `backup-private.pem` 离线保管且可用
