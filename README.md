# 直播中台（Live Platform）

基于 **ZLMediaKit** 的直播运营中台，提供全功能 Web 控制台。

## 🎯 特性

- **全协议推拉流**：RTMP / RTSP / HLS / HTTP-FLV / WebRTC / SRT
- **多房间管理**：逻辑房间（流名隔离）
- **内容接入**：RTSP/RTMP/HLS/UDP 拉源（ZLM 内置 addStreamProxy）
- **资源监控**：宿主机 + 容器 + 流级，实时图表 + 告警
- **内嵌播放器**：HTTP-FLV / HLS / WebRTC
- **地址生成器**：一键生成推/拉流地址
- **素材库**：视频/图片上传管理

## 🚀 快速开始

```bash
cd /home/ubuntu/live-platform

# 启动全部服务
sudo docker compose up -d --build

# 防火墙放行端口
sudo ufw allow 1935,8092,3000/tcp
sudo ufw allow 8000,10080/udp
```

访问 Web 控制台：`http://<服务器IP>:3000`（默认密码：`admin123`）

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

## 🏗️ 技术栈

| 层 | 技术 |
|----|------|
| 流媒体内核 | ZLMediaKit 开源版（MIT，可商用）|
| 前端 | React 18 + Vite + TypeScript + Ant Design 5 |
| 后端 | Node.js 20 + Express |
| 部署 | Docker Compose |
