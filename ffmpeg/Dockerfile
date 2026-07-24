# 通用 ffmpeg 容器（用于假直播/插播/转码）
# 由 web 容器通过 docker.sock 按需创建/销毁
# 用 Ubuntu 基础镜像 + 阿里云 apt 源（http 避免 cert 问题，国内构建快）
FROM ubuntu:24.04

# 换阿里云源（用 http 避免 ca-certificates 未安装时的证书问题）
RUN sed -i 's|http://archive.ubuntu.com|http://mirrors.aliyun.com|g; s|http://security.ubuntu.com|http://mirrors.aliyun.com|g' /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null; \
    sed -i 's|http://archive.ubuntu.com|http://mirrors.aliyun.com|g; s|http://security.ubuntu.com|http://mirrors.aliyun.com|g' /etc/apt/sources.list 2>/dev/null; \
    apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*

# 默认空命令，由 docker-orchestrator 动态传入 ffmpeg 参数
ENTRYPOINT ["ffmpeg"]
