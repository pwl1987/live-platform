# 通用 ffmpeg 容器（用于假直播/插播/转码）
# 同时承载 ffmpeg-as-a-Service：常驻 job 接收进程（compose 以 entrypoint 覆盖为 node 服务）
# 用 Ubuntu 基础镜像 + 阿里云 apt 源（http 避免 cert 问题，国内构建快）
FROM ubuntu:24.04

# 换阿里云源（用 http 避免 ca-certificates 未安装时的证书问题）
RUN sed -i 's|http://archive.ubuntu.com|http://mirrors.aliyun.com|g; s|http://security.ubuntu.com|http://mirrors.aliyun.com|g' /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null; \
    sed -i 's|http://archive.ubuntu.com|http://mirrors.aliyun.com|g; s|http://security.ubuntu.com|http://mirrors.aliyun.com|g' /etc/apt/sources.list 2>/dev/null; \
    apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates nodejs cpulimit util-linux && rm -rf /var/lib/apt/lists/*

# 非 root 用户（uid 1000 匹配常见宿主 ubuntu 用户，便于写宿主挂载的 /record；详见 Story 2.2 AC4 / FR-16）
RUN useradd -m -u 1000 -s /usr/sbin/nologin ffmpeg

# 拷贝 ffmpeg-as-a-Service 应用（compose 的 ffmpeg 服务以 entrypoint 覆盖运行它）
COPY service/ /app/service/

# 默认 ENTRYPOINT 维持 ffmpeg：docker-orchestrator 创建的临时容器仍依赖之（M3 迁移安全）
ENTRYPOINT ["ffmpeg"]
