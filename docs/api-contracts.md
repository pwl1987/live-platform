# API 契约（web/server）

> 共约 **62 个端点**（不含 SPA fallback），2 个 SSE。鉴权约定：
> - **公开**：无需登录。
> - **auth**：需 `req.session.user`（登录态）。
> - **hook**：ZLM 回调免登录，内部校验 ZLM `secret`，不可外泄。
>
> `/api` 与 `/api/v1` 等价。CSRF 保护作用于已认证的写操作（`/login`、`/csrf-token`、`/csp-report`、`/hook/*`、`/healthz`、`/health` 免校验）。

## 内联端点（index.js）

| Method | Path | 鉴权 | 说明 | 调用 |
|----|----|----|----|----|
| POST | `/api/csp-report` | 公开 | CSP 违规上报 | `createCspReportHandler()` |
| GET | `/api/csrf-token` | auth | 签发 CSRF double-submit token | `issueCsrfToken()` |
| GET | `/media/<sub>/<file>` | 公开 | 媒体静态文件（白名单扩展名） | `express.static(MEDIA_DIR)` |

## health（`routes/health.js`）

| Method | Path | 鉴权 | 说明 | 调用 |
|----|----|----|----|----|
| GET | `/api/healthz` | 公开 | 存活探针（不依赖外部） | — |
| GET | `/api/health` | 公开 | 就绪探针（ZLM + docker 可达性，不可达 503） | `zlm.getServerConfig` / `pingDocker` |

## auth（`routes/auth.js`）

| Method | Path | 鉴权 | 说明 | 调用 |
|----|----|----|----|----|
| POST | `/api/login` | 公开 | 登录（密码校验 + IP 限流锁定） | `password.checkPassword` + `rate-limit` |
| POST | `/api/logout` | 公开 | 登出（销毁 session） | `req.session.destroy` |
| GET | `/api/me` | auth | 当前用户（写审计） | session |
| POST | `/api/change-password` | auth | 改密 | `password.setPassword` |

## rooms（`routes/rooms.js`，全部 auth）

| Method | Path | 说明 | 调用 |
|----|----|----|----|
| GET | `/api/rooms?page&limit` | 房间列表（支持分页，limit 上限 100） | `room-manager.rooms.list` |
| POST | `/api/rooms` | 新建房间 | `rooms.add` |
| GET | `/api/rooms/:id` | 房间详情 | `rooms.get` |
| PUT | `/api/rooms/:id` | 更新（含 `schedule` 触发 cron） | `rooms.update` + `scheduler.scheduleRoom` |
| DELETE | `/api/rooms/:id` | 删除（先 `unscheduleAll`） | `rooms.remove` |
| POST | `/api/rooms/:id/ready` | 状态机 `ready`（推垫片） | `rooms.ready` |
| POST | `/api/rooms/:id/start` | `start`（启各功能） | `rooms.start` |
| POST | `/api/rooms/:id/stop` | `stop`（清理） | `rooms.stop` |
| POST | `/api/rooms/:id/reset` | `reset`（重准备） | `rooms.reset` |
| POST | `/api/rooms/:id/:feature` | 设置子功能（source/filler/epg/forwards/record/insert/transcode/overlays/schedule） | `room-manager.setFeature` |
| GET | `/api/rooms/:id/quality` | 质检报告 | `quality-checker.getQualityBundle` |
| GET | `/api/rooms/:id/quality/history` | 质检历史 | `getQualityBundle` |
| GET | `/api/rooms/:id/quality/stream` | **SSE** 实时质检进度 | `runQualityCheck` |
| POST | `/api/rooms/quality/batch` | 批量巡检（默认全 live） | `runQualityBatch` |
| POST | `/api/rooms/:id/quality/run` | 单次质检 | `runQualityCheck` |

### 角标 / EPG / 延时 / 音频 / 切播（rooms 子功能，均 auth）

| Method | Path | 说明 | 调用 |
|----|----|----|----|
| GET | `/api/overlays` | 角标库列表 | `overlay-manager` |
| POST | `/api/overlays` | 新增角标 | `overlay-manager` |
| GET | `/api/overlays/:id` | 角标详情 | `overlay-manager` |
| PUT | `/api/overlays/:id` | 更新角标 | `overlay-manager` |
| DELETE | `/api/overlays/:id` | 删除角标 | `overlay-manager` |
| GET | `/api/epg/:roomId` | EPG 读取 | `epg-manager` |
| POST | `/api/epg/:roomId` | EPG 写入 | `epg-manager` |
| GET | `/api/epg/:roomId/current` | 当前节目 | `epg-manager` |
| POST | `/api/rooms/:id/delay/start` | 延时播出开始 | `delay-manager` |
| POST | `/api/rooms/:id/delay/stop` | 延时播出停止 | `delay-manager` |
| PUT | `/api/rooms/:id/delay/adjust` | 调整延时量 | `delay-manager` |
| POST | `/api/rooms/:id/audio/start` | 音频归一化开始 | `audio-manager` |
| POST | `/api/rooms/:id/audio/stop` | 音频归一化停止 | `audio-manager` |
| GET | `/api/rooms/:id/audio/monitor` | **SSE** 音频电平监控 | `audio-manager` |
| GET | `/api/rooms/:id/audio/monitor/status` | 音频监控状态 | `audio-manager` |
| POST | `/api/rooms/:id/switcher/start` | 紧急切播开始 | `switcher-manager` |
| POST | `/api/rooms/:id/switcher/stop` | 紧急切播停止 | `switcher-manager` |
| POST | `/api/rooms/:id/switcher/cut` | 切播切换 | `switcher-manager` |
| GET | `/api/rooms/:id/switcher/state` | 切播状态 | `switcher-manager` |

## media（`routes/media.js`，auth）

| Method | Path | 说明 | 调用 |
|----|----|----|----|
| POST | `/api/media/upload` | 素材上传（威胁/病毒扫描 + 卫生校验） | `media-upload` + `media-scan` + `upload-hygiene` |
| GET | `/api/media` | 素材库列表（videos/images/overlays） | `fs` |
| GET | `/api/media/verify` | 存量素材威胁复核（可 quarantine） | `media-scan` |

## hook（`routes/hook.js`，全部免登录，校验 ZLM secret）

| Method | Path | 说明 | 调用 |
|----|----|----|----|
| POST | `/api/hook/on_publish` | 推流开始回调 | `hook-handler` |
| POST | `/api/hook/on_play` | 拉流开始回调 | `hook-handler` |
| POST | `/api/hook/on_stream_changed` | 流状态变化 | `hook-handler` |
| POST | `/api/hook/on_stream_not_found` | 流未找到 | `hook-handler` |
| POST | `/api/hook/on_stream_none_reader` | 无观众 | `hook-handler` |
| POST | `/api/hook/on_record_mp4` | MP4 录制事件 | `hook-handler` |
| POST | `/api/hook/on_server_started` | ZLM 启动 | `hook-handler` |
| POST | `/api/hook/on_server_keepalive` | 心跳 | `hook-handler` |
| POST | `/api/hook/on_flow_report` | 流量上报 | `hook-handler` |

## streams（`routes/streams.js`，auth）

| Method | Path | 说明 | 调用 |
|----|----|----|----|
| GET | `/api/streams` | ZLM 流列表 | `zlm.getMediaList` |
| POST | `/api/source/check` | 拉流地址探测 | `stream-checker.checkStream` |
| GET | `/api/urls` | 推拉流地址生成 | `url-generator.generateUrls` |

## backup（`routes/backup.js`，auth）

| Method | Path | 说明 | 调用 |
|----|----|----|----|
| GET | `/api/backup/list` | 备份列表 | `backup.listBackups` |
| POST | `/api/backup/run` | 手动备份 | `backup.runBackup` |
| GET | `/api/backup/export` | 下载备份 tar.gz | `fs` |
| POST | `/api/backup/import` | 上传恢复（multipart，RSA 签名校验 + 路径穿越防护） | `backup-restore` |

## settings（`routes/settings.js`，auth）

| Method | Path | 说明 | 调用 |
|----|----|----|----|
| GET | `/api/health` | ZLM 健康（同 health，单例） | `zlm.healthCheck` |
| GET | `/api/dashboard` | 仪表盘指标（host/容器/ZLM） | `monitor.getDashboard` |
| GET | `/api/ffmpeg-containers` | 受管 ffmpeg 容器列表 | `docker-orchestrator.listManagedContainers` |
| GET | `/api/auth` | token / IP 白名单配置读取 | `auth-manager` |
| PUT | `/api/auth` | token / IP 白名单配置写入 | `auth-manager` |
| GET | `/api/settings/tuning` | 调优旋钮 schema | `tuning` |
| GET | `/api/audit` | 审计日志查询 | `audit.listAudit` |
| POST | `/api/audit/clear` | 清理审计日志 | `audit.clearAudit` |

## 备注

- 端点总数约 62，实际以 `routes/*.js` 源码为准（若新增功能会扩展）。
- 所有写操作需附带 CSRF double-submit token（见 `architecture-server.md` 中间件链）。
- 房间状态机：`pending → ready → live → ended`；`ready/start/stop/reset` 触发对应容器编排与 ZLM 调用。
