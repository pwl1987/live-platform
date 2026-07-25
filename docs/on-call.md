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

> **生产落盘采集（Epic 2 收尾 B3）**：设 `LOG_FILE`（如 `/app/data/logs/web.log`）后，日志经 `pino/file` 写入宿主机挂载卷，可由 filebeat/fluentd 采集；与 stdout JSON 并行，字段（`reqId`/`level`）完全一致，查询范式同上。`LOG_FILE` 未设时仅 stdout。Epic 3 启动前建议以 `/api/monitor` 指标 + 落盘日志建立性能基线（码率/首屏/延迟），命名约定 `perf.<scope>.<metric>`。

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

### 5.1 签名机制（防篡改 / 来源可信）

备份采用 **RSA-SHA256 分离签名**：

- 私钥 `BACKUP_PRIVATE_KEY`（离线保管，绝不上传、绝不进备份包）对导出 tar.gz 生成 `*.tar.gz.sig` 分离签名。
- 公钥 `config/backup-public.pem` 部署在 web 容器内，导入时校验签名，确保备份包未被篡改且来源可信。
- 生产环境默认 **强制验签**（`BACKUP_ALLOW_UNSIGNED_IMPORT=false`）；只有显式开启 `BACKUP_ALLOW_UNSIGNED_IMPORT=true`（应急逃生阀，见 4）才允许导入未签名包。
- 导入还内置硬防护：**拒绝解压字节超限 / 条目数超限（防 tar 炸弹）**、**拒绝备份内含 `*.pem/*.key` 等密钥文件（KEYFILE_PROTECTED）**、**必须是 gzip**。对应拒绝原因为 `SIZE_LIMIT` / `ENTRY_LIMIT` / `KEYFILE_PROTECTED`。

### 5.2 导出（自动签名）

- 定时备份由 `lib/backup.js` 调度；配置 `BACKUP_PRIVATE_KEY` 指向私钥文件后，每次 `GET /api/backup/export` 导出都会自动生成配套 `.sig`。
- 手动导出：`GET /api/backup/export`（建议导出后立即 `sha256sum` 留痕，与 `.sig` 一并离线归档）。

### 5.3 导入（验签 → 恢复）

1. 确认目标环境 `config/backup-public.pem` 与签名所用私钥匹配（不一致则历史签名包验签失败）。
2. `POST /api/backup/import` 上传 `file=backup.tar.gz` + `signature=backup.tar.gz.sig`。
3. 流程：gzip 校验 → 用公钥验签（`SIGNATURE_INVALID` 即拒绝）→ 安全解压到 `/`（路径越权/密钥文件/超限额均拦截）→ 清理临时文件。
4. 验签失败常见原因：包被篡改、公钥私钥不匹配、签名文件与包不对应。

### 5.4 密钥恢复操作（关键）

| 场景 | 操作 | 说明 |
|---|---|---|
| **私钥可用，需重新签名** | `node bin/backup-sign.js <包.tar.gz> <私钥.pem>` | 用离线私钥对任意 tar.gz 生成 `.sig`，再用该 `.sig` 导入。日常恢复首选此路。 |
| **公钥轮换** | 替换 `config/backup-public.pem` 为新公钥 | 旧私钥签的包将验签失败；需改用新私钥重新签名，或临时回退旧公钥。轮换后务必用新私钥对归档包重新签名。 |
| **私钥丢失** | ① 若仅是忘了哪把私钥：用各候选私钥对归档包重新签名逐一试 `verify`；② 紧急恢复：开 `BACKUP_ALLOW_UNSIGNED_IMPORT=true` 导入（仅应急，恢复后关闭）；③ 但更稳妥是从最近一次带签名的可用备份恢复 | 私钥丢失无法"凭公钥伪造签名"，只能绕过验签或换源恢复。 |
| **公钥损坏/缺失** | 重新下发离线保管的 `backup-public.pem` | 缺失公钥时导入会因 `NO_PUBLIC_KEY` 无法验签（路由层表现为 400）。恢复公钥即恢复验签能力。 |
| **签名校验不过但确认包可信** | 临时 `BACKUP_ALLOW_UNSIGNED_IMPORT=true`（见 4） | 应急逃生阀，导入完成后必须关回，且需人工确认包完整性（如比对 sha256 与离线留痕）。 |

> 红线：**私钥 `*.pem` 不得进入备份包本身**（会被 `KEYFILE_PROTECTED` 拒绝），且不得落到 web 容器可写路径。`config/backup-public.pem` 是公钥，可随部署分发。

### 5.5 媒体文件完整性复核（Epic 1 收尾 B4 / 1-6b）

媒体文件经 `GET /media/<type>/<file>` 静态路由对外取用；路由**仅放行上传白名单扩展名**（`getUploadConfig().mediaExt`，与上传校验一致），其余返回 `403`，响应带 `X-Content-Type-Options: nosniff`。SPA fallback 已排除 `/media`，缺文件返回 `404`（不回 SPA index.html）。

- **落盘二次签名复核**：`GET /api/media/verify` 调用 `scanMediaThreats`，遍历 `videos/images/overlays/batch/misc` 子目录，依次做【扩展名白名单 + 魔术字节复核】；命中可执行伪装（ELF/PE 伪装的 `.mp4`、`.sh` 等）即记为 `threat`。
  - 仅报告：`curl -b cj localhost:3000/api/media/verify` → `{ ok, scanned, threats:[...] }`
  - 隔离处置：`curl -b cj 'localhost:3000/api/media/verify?quarantine=1'` → 命中项移至 `<media>/<type>/.quarantine/`

## 6. 值班检查清单（每班）

- [ ] `/api/health` 返回 `200` 且 `checks.zlm` / `checks.docker` 均为 ok
- [ ] `/api/monitor` 三块指标无持续异常
- [ ] 最近 24h 无 `level:50` 错误与未处理的优雅关闭异常
- [ ] 备份任务最近一次成功（export 产出 **及 `.sig` 签名文件**存在）
- [ ] `config/backup-public.pem` 与离线私钥匹配（可抽验一次历史包验签）
- [ ] 私钥 `backup-private.pem` 离线保管且可用

## 7. 性能调优旋钮（Epic 3 / 3-5）

统一经 env 注入、restart 生效；只读查看：`GET /api/settings/tuning`（含 `schema`：默认值/推荐值/说明）。性能度量以 §2.7 的 `perf.<scope>.<metric>` 基线为对照。

| 命名空间 | 变量 | 默认 | 推荐 | 说明 |
|---|---|---|---|---|
| transcode | `TRANSCODE_PRESET` | veryfast | veryfast | x264 预设 |
| transcode | `TRANSCODE_VBITRATE` | 1000 (kbps) | 按源 | 默认视频码率 |
| transcode | `TRANSCODE_ABITRATE` | 64 (kbps) | 64 | 默认音频码率 |
| transcode | `TRANSCODE_RESOLUTION` | 1280x720 | 按源 | 默认输出分辨率 |
| transcode | `TRANSCODE_FPS` | 25 | 25 | 默认帧率 |
| transcode | `TRANSCODE_GOP_MULT` | 2 | 2 | GOP = fps × GOP_MULT |
| transcode | `TRANSCODE_TUNE` | zerolatency | zerolatency | 超低延迟 |
| transcode | `TRANSCODE_MAXRATE` | 0 (自动) | — | VBV 上限，0=1.2×vbitrate |
| transcode | `TRANSCODE_BUFSIZE` | 0 (自动) | — | VBV 缓冲，0=2×vbitrate |
| transcode | `TRANSCODE_HWACCEL` | auto | auto | auto/vaapi/nvenc/none |
| transcode | `TRANSCODE_THREADS` | 0 (自动) | — | 编码线程，0=跟随 FFMPEG_CPU_LIMIT |
| transcode | `TRANSCODE_CRF` | 0 (关闭) | 0 | CRF 恒定质量模式，0=用码率模式（3-1） |
| hls | `HLS_SEGMENT_MS` | 2000 | 1000–1500 | 切片时长 (ms) |
| hls | `HLS_SEG_NUM` | 3 | 3 | 播放列表窗口切片数 |
| hls | `HLS_FAST_START` | on | on | 分片 MP4 faststart |
| hls | `HLS_LOW_LATENCY` | on | on | 低延迟 HLS |
| cache | `CACHE_ROOMS_TTL` | 3 (s) | 3 | rooms 配置缓存 TTL，0=不缓存 |
| cache | `CACHE_RUNTIME_TTL` | 2 (s) | 2 | runtime 缓存 TTL |
| cache | `SQLITE_WAL` | on | on | SQLite WAL 模式 |
| cache | `SQLITE_BUSY_TIMEOUT` | 5000 (ms) | 5000 | busy_timeout |
| cache | `SQLITE_SYNCHRONOUS` | NORMAL | NORMAL | OFF/NORMAL/FULL |
| cdn | `CDN_BASE_URL` | （空） | — | 回源基址，空=源站直出 |
| cdn | `CDN_NODES` | （空） | — | 边缘节点（逗号分隔） |
| cdn | `CDN_AUTH_PARAM` | （空） | — | 回源鉴权 query 参数名 |

> 调优流程：先在预发拨测 `perf.*` 基线 → 经 env 灰度调参 → `GET /api/settings/tuning` 核对生效 → 观察 §2.7 指标。3-1/3-2/3-3/3-4 分别消费 transcode / hls / cdn / cache 命名空间；`url-generator` 据此生成源站与 CDN 两套地址（`GET /api/streams/urls`）。
