# 通用 ffmpeg 容器（用于假直播/插播/转码）
# 同时承载 ffmpeg-as-a-Service：常驻 job 接收进程（compose 以 entrypoint 覆盖为 node 服务）
# 用 Ubuntu 基础镜像 + 阿里云 apt 源（http 避免 cert 问题，国内构建快）
FROM ubuntu:24.04

# 换阿里云源（用 http 避免 ca-certificates 未安装时的证书问题）
RUN sed -i 's|http://archive.ubuntu.com|http://mirrors.aliyun.com|g; s|http://security.ubuntu.com|http://mirrors.aliyun.com|g' /etc/apt/sources.list.d/ubuntu.sources 2>/dev/null; \
    sed -i 's|http://archive.ubuntu.com|http://mirrors.aliyun.com|g; s|http://security.ubuntu.com|http://mirrors.aliyun.com|g' /etc/apt/sources.list 2>/dev/null; \
    apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates nodejs cpulimit util-linux && rm -rf /var/lib/apt/lists/*

# 非 root 用户（uid 1000 匹配常见宿主 ubuntu 用户，便于写宿主挂载的 /record；详见 Story 2.2 AC4 / FR-16）
# ubuntu:24.04 基础镜像已内置 uid 1000 的 ubuntu 用户，故仅在 uid 1000 空闲时创建名为 ffmpeg 的用户，
# 否则直接复用既有 uid 1000 用户（compose 以 user:"1000:1000" 按 uid 运行，用户名无所谓）。
RUN id -u 1000 >/dev/null 2>&1 && echo "uid 1000 已存在，复用" || useradd -m -u 1000 -s /usr/sbin/nologin ffmpeg

# 确保 node 运行时存在：Ubuntu 的 nodejs 包只提供 nodejs 二进制，而 ffmpeg 服务/临时容器
# 可能以 node 调用；仅当 node 缺失时软链，避免覆盖既有二进制或产生自环软链。
RUN if ! command -v node >/dev/null 2>&1; then \
      NB="$(command -v nodejs)"; \
      if [ -z "$NB" ]; then echo "FATAL: nodejs 未安装，无法建立 node 软链" >&2; exit 1; fi; \
      ln -sf "$NB" /usr/bin/node; \
    fi

# 让 ffmpeg 服务（以 uid 1000 运行）能在 ffmpeg_sock 命名卷中创建 unix socket：
# 该卷挂载点默认 root:root 0755，uid 1000 无写权限会导致 socket 创建失败，
# 进而 /api/health 的 ffmpeg 探活返回 503。此处将镜像内 /run/ffmpeg 设为 0777（world-writable），
# 命名卷首次挂载会从镜像复制该目录权限，确保 uid 1000 可写入 socket（详见 FR-16 / NFR-SEC-01）。
RUN mkdir -p /run/ffmpeg && chmod 0777 /run/ffmpeg

# PGM 零断流切换包装脚本（替换直调 ffmpeg 的切播任务）
COPY pgm-wrapper.sh /usr/local/bin/pgm-wrapper.sh
RUN chmod 0755 /usr/local/bin/pgm-wrapper.sh

# 拷贝 ffmpeg-as-a-Service 应用（compose 的 ffmpeg 服务以 entrypoint 覆盖运行它）
COPY service/ /app/service/
# 修正 service/ 权限：源文件在宿主机可能为 660（group ubuntu 私有），COPY 后 owner 变 root 且
# others 无任何权限；容器以 uid 1000 运行 sh 解释执行 entrypoint、node 读取 server.js 时均会
# "Permission denied" 重启循环。为整个目录开放 others 的读/执行位（目录需 x 才能进入，脚本需 x，
# .js 仅需 r），entrypoint 再显式置为 0755。
RUN chmod -R a+rX /app/service && chmod 0755 /app/service/entrypoint.sh

# 默认 ENTRYPOINT 维持 ffmpeg：docker-orchestrator 创建的临时容器仍依赖之（M3 迁移安全）
ENTRYPOINT ["ffmpeg"]
