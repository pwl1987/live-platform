# 部署指南

## 1. 一键启动（生产）

```bash
cd /home/ubuntu/live-platform
sudo docker compose up -d --build
```

构建并后台启动 `zlm`、`web` 两运行服务（外加 `ffmpeg` build-only 基础镜像、`docker-socket-proxy`）。访问 `http://<SERVER_IP>:3000`，默认密码 `admin123`（存于 `config/password.json`）。

## 2. 环境变量（`.env` / `.env.example`）

首次启动前在 `.env`（或环境）设置：

| 变量 | 说明 |
|----|----|
| `SERVER_IP` | 三态：公网 IP / 域名 / 内网 IP（决定生成的拉流地址） |
| `WEB_PORT` | Web 服务端口（默认 3000） |
| `WEB_PASSWORD` | 控制台密码（默认 admin123，建议改） |
| `ZLM_*` | ZLM 各协议端口（rtmp/rtsp/hls/http-flv/webrtc/srt 等） |
| `STORE_DRIVER` | `json`（默认）或 `sqlite` |
| `SQLITE_PATH` | sqlite 文件路径（默认 `/app/data/store.db`） |
| `MEDIA_PATH` / `CONFIG_PATH` / `RECORD_PATH` / `BACKUP_DIR` | 容器内路径 |
| `HOST_ROOT` + `HOST_MEDIA_PATH` / `HOST_RECORD_PATH` / `HOST_CONFIG_PATH` | **宿主机绝对路径**（docker.sock 创建容器必须；默认 `/home/ubuntu/live-platform`） |
| `DOCKER_NETWORK` / `PROXY` / `FFMPEG_*` | Docker 编排相关 |
| `CSRF_ENABLED` / `ENV_MODE` | 安全开关 |

> `.env` 已被 `.gitignore` 忽略（含真实口令/ZLM secret）；`.env.example` 为白名单保留的模板，不含真实密钥。

## 3. 网络与挂载（`docker-compose.yml`）

- 服务：`zlm`（流媒体内核）、`web`（API+静态托管，挂载 `docker.sock`）、`ffmpeg`（build-only 基础镜像）、`docker-socket-proxy`（收敛 docker socket 暴露面）。
- 挂载卷：`media/`、`record/`、`config/`、`zlm/conf/config.ini` 以宿主机路径经 `HOST_*` 挂载进 `lp-` 前缀 ffmpeg 容器。
- 网络：compose 网络，ffmpeg 容器经其访问 `zlm`。

## 4. 上线前必做（运营动作）

- **启用 GitHub 分支保护**：仓库 `Settings → Branches` 为 `main` 添加规则，将 CI 的 `gate` job 设为 **required status check**，合并门禁才真正阻断（Epic 6 / 6-5）。
- 修改默认口令（`/api/change-password` 或 `config/password.json`）。
- 确认 `CSRF_ENABLED` 开启；`docker-socket-proxy` 已收敛只读/受限 API。

## 5. 备份与恢复

```bash
./scripts/backup-now.sh                    # 打包 config/ media/ record/ zlm-config.ini → backups/*.tar.gz
# 恢复：控制台 Settings → 上传备份（RSA 签名校验 + 路径穿越防护）
```

定时备份由 `backup.js` 的 `scheduleBackups()` 在 `index.js` 启动时装载。

## 6. 存储后端切换

- `STORE_DRIVER=sqlite`：启用 `node:sqlite`（需 Node 24 + `--experimental-sqlite`）。迁移用 `scripts/migrate-json-to-sqlite.sh`。
- 切换对业务透明，无需改调用点。

## 7. 故障排查

- Web API 失败：检查 `web` 容器能否读取挂载的 `zlm-config.ini`（secret 动态）。
- 编排容器无法访问素材：确认 `HOST_MEDIA_PATH` 等宿主机路径正确且可读。
- 门禁红灯：本地 `npm run ci` 复现；区分真 bug 与环境性假红（测试已隔离 `CONFIG_PATH`）。
