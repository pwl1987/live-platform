# 项目概览：直播中台（Live Platform）

基于 **ZLMediaKit (ZLM)** 的直播运营中台，提供全功能 Web 控制台。编排层（Node.js / Express）封装 ZLM 的 REST API，并通过 Docker socket 动态编排 ffmpeg 容器，实现 ZLM 原生不支持的场景：**假直播、插播、转码、角标合成、延时、切播**。

## 定位

- **面向**：直播运营人员（控制台操作，无需命令行）。
- **核心价值**：把 ZLM 的底层流能力 + ffmpeg 的任意合成能力，收敛成一个可编排、可监控、可审计的播出中台。
- **技术基调**：单体后端同时托管前端 + 编排 ffmpeg；配置驱动（json/sqlite）；强安全（CSP/CSRF/限流/审计/RSA 备份签名）。

## 技术栈

| 层 | 技术 |
|----|----|
| 流媒体内核 | ZLMediaKit（RTMP/RTSP/HLS/HTTP-FLV/WebRTC/SRT） |
| 后端 | Node ≥24 + Express 4 + ESM + pino + node-cron + multer + helmet |
| 前端 | React 18 + Vite + TypeScript + Ant Design 5 + zustand + echarts + flv.js/hls.js |
| 编排 | Docker（docker.sock / docker-socket-proxy）+ ffmpeg 容器 |
| 存储 | json 文件 或 Node 原生 `node:sqlite`（`STORE_DRIVER` 切换） |
| 部署 | docker-compose 多服务 |

## 部件一览

1. **zlm**：流媒体内核服务。
2. **web**：后端 API + 前端静态托管 + ffmpeg 编排。
3. **ffmpeg**：build-only 基础镜像（被 web 引用创建 `lp-*` 容器）。
4. **infra**：`docker-compose.yml`、`scripts/`（备份/迁移）、`zlm/`、`ffmpeg/`。

## 核心能力

- 房间四状态机播出（`pending→ready→live→ended`）。
- 子功能编排：源/垫片/转码/录制/插播/角标/EPG/延时/切播/音频归一化。
- 质量巡检（ffprobe）、监看墙、仪表盘、地址生成。
- 操作审计、备份恢复（RSA 签名）、登录限流、CSRF 保护。

## 文档导航

| 文档 | 内容 |
|----|----|
| `architecture-server.md` | 后端架构、中间件链、路由、存储抽象、模块归类 |
| `architecture-client.md` | 前端架构、页面、store、通信 |
| `api-contracts.md` | 全量 ~62 端点契约 + 2 SSE |
| `data-models.md` | config JSON 结构 + SQLite 表 |
| `source-tree-analysis.md` | 目录树与模块归类 |
| `component-inventory.md` | 前端页面/store 清单 |
| `development-guide.md` | 本地开发、测试、lint |
| `deployment-guide.md` | 部署、环境变量、分支保护 |
| `integration-architecture.md` | 多部件协同、数据流、安全边界 |

> 本套文档由 `bmad-document-project`（exhaustive 扫描）于 2026-07-26 生成。根目录 `CODEBUDDY.md` 为 AI 编码指引，与本集互补。
