# 直播中台（Live Platform）

基于 **ZLMediaKit** 的直播运营中台，提供全功能 Web 控制台。

![CI](https://github.com/pwl1987/live-platform/actions/workflows/ci.yml/badge.svg)

## 🎯 特性

- **全协议推拉流**：RTMP / RTSP / HLS / HTTP-FLV / WebRTC / SRT
- **多房间管理**：逻辑房间（流名隔离）
- **内容接入**：RTSP/RTMP/HLS/UDP 拉源（ZLM 内置 addStreamProxy）
- **资源监控**：宿主机 + 容器 + 流级，实时图表 + 告警
- **内嵌播放器**：HTTP-FLV / HLS / WebRTC
- **地址生成器**：一键生成推/拉流地址
- **素材库**：视频/图片上传管理

## 🧰 环境要求

- **Node.js 24**（构建与本地开发统一版本；`.nvmrc` 已锁定，可 `nvm use` 自动切换）。
- Docker + Docker Compose（生产部署与端到端冒烟需要）。
- ffmpeg（本地媒体级冒烟：向 ZLM 推流验证 HLS）。

## 🚀 快速开始

```bash
cd /home/ubuntu/live-platform

# 启动全部服务
sudo docker compose up -d --build

# 防火墙放行端口
sudo ufw allow 1935,8092,3000/tcp
sudo ufw allow 8000,10080/udp
```

访问 Web 控制台：`http://<服务器IP>:3000`（默认密码：`admin123`，**请登录后立即修改**，详见下方「安全与鉴权」）

## 📦 容器镜像（GHCR）

本仓库通过 GitHub Actions（`.github/workflows/publish.yml`）在推送 `v*` 标签时**自动构建并推送**以下镜像到 GitHub Container Registry，无需本地构建即可部署：

| 镜像 | 说明 |
|------|------|
| `ghcr.io/pwl1987/live-platform/web:VERSION` | Web 控制台（React + Node.js 合一） |
| `ghcr.io/pwl1987/live-platform/ffmpeg:VERSION` | ffmpeg 常驻服务（ffmpeg-as-a-Service） |
| `ghcr.io/pwl1987/live-platform/zlm:VERSION` | ZLMediaKit 流媒体内核 |

每个镜像均同时打 `:VERSION` 与 `:latest` 标签（`VERSION` 见 [Releases](https://github.com/pwl1987/live-platform/releases)）。

**使用预构建镜像部署**（跳过本地构建，加快上线）：

```bash
# 直接拉取
docker pull ghcr.io/pwl1987/live-platform/web:latest
docker pull ghcr.io/pwl1987/live-platform/ffmpeg:latest
docker pull ghcr.io/pwl1987/live-platform/zlm:latest

# 或在 compose 覆盖文件中指定 image（示例 compose.override.yml）
# services:
#   web:    { image: ghcr.io/pwl1987/live-platform/web:latest }
#   ffmpeg: { image: ghcr.io/pwl1987/live-platform/ffmpeg:latest }
#   zlm:    { image: ghcr.io/pwl1987/live-platform/zlm:latest }
```

> 默认 `docker compose up -d --build` 仍走本地构建；生产环境建议固定 `:VERSION` 而非 `:latest`，保证可复现。

## 🔌 端口

| 端口 | 协议 | 用途 |
|------|------|------|
| 1935 | TCP | RTMP 推/拉流 |
| 8092 | TCP | HTTP (HLS/FLV/API) |
| 8554 | TCP | RTSP |
| 8000 | UDP | WebRTC |
| 10080 | UDP | SRT |
| 3000 | TCP | Web 控制台 |

## 📝 测试推流

```bash
# 推流测试
ffmpeg -re -i test.mp4 -c copy -f flv rtmp://localhost:1935/live/test

# 拉流地址
# HTTP-FLV: http://<IP>:8092/live/test.flv
# HLS:      http://<IP>:8092/live/test/hls.m3u8
```

## 🔐 安全与鉴权

- **默认密码**：首次部署默认 `admin123`，**请登录后立即在「系统设置 → 修改密码」改为 ≥12 位强口令**（含大小写 + 数字）。环境变量 `WEB_PASSWORD` 仅当 ≥12 位时生效，弱值会被忽略（fail-safe，不会以弱口令启动）。
- **两步验证（2FA）**：在「系统设置 → 两步验证」启用 TOTP（兼容 Google / Microsoft Authenticator）。注意：2FA 仅在密码已由文件管理（改过强口令）后可启用；启用后登录需「密码 + 动态验证码」，并提供一次性恢复码（仅存哈希，用过即废）。
- **审计日志**：「审计日志」页可查看操作审计，支持按用户 / IP / 时间检索；生产环境 `STORE_DRIVER=sqlite` 时持久化。
- **其他加固**：SPA fallback 对敏感探测路径（如 `.git` / `.env`）返回 404；登录 IP 限流锁定；写操作审计自动脱敏密码 / token。

## 🤖 CI 与本地开发

CI（`.github/workflows/ci.yml`）门禁：

- **后端**：`eslint .`（warning 仅暴露技术债、不阻断）+ `node --test`（单测）
- **前端**：`eslint .` + `tsc -b && vite build`

本地等价命令：

```bash
cd web/server && npm install && npm run lint && npm test
cd web/client && npm install && npm run lint && npm run build
```

## 🏗️ 技术栈

| 层 | 技术 |
|----|------|
| 流媒体内核 | ZLMediaKit 开源版（MIT，可商用）|
| 前端 | React 18 + Vite + TypeScript + Ant Design 5 |
| 后端 | Node.js 24 + Express |
| 部署 | Docker Compose |
