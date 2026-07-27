# ====== 阶段1: 构建 React 前端 ======
FROM node:24-alpine AS client-builder
WORKDIR /client
# 先复制依赖文件，利用缓存
COPY client/package.json client/package-lock.json* ./
RUN npm install
# 复制源码并构建
COPY client/ ./
RUN npm run build

# ====== 阶段2: Node.js 运行时（后端 + serve 前端）======
# 用 node:24-slim（Debian/glibc）而非 alpine：better-sqlite3 官方预编译二进制面向 glibc，
# alpine(musl) 上会从源码编译，需额外构建工具；slim 直接走预编译，构建更稳更快。
FROM node:24-slim AS runtime
WORKDIR /app

# better-sqlite3 在 Node 24 暂无官方预编译二进制，npm 会回退到从源码编译，
# 需要 python3 + 构建工具链；安装依赖并在编译完成后清理，避免污染运行时镜像。
RUN apt-get update && apt-get install -y --no-install-recommends build-essential python3 \
    && rm -rf /var/lib/apt/lists/*

# 安装后端依赖
COPY server/package.json server/package-lock.json* ./
RUN npm install --production \
    && apt-get purge -y --auto-remove build-essential python3 \
    && rm -rf /var/lib/apt/lists/*

# 复制后端代码
COPY server/ ./

# 复制前端构建产物（server/index.js 会从 ../client/dist 读取，这里放到对应位置）
# 后端 index.js 用 path.join(__dirname, '..', 'client', 'dist') 定位
# 而 __dirname = /app/server，所以前端产物放 /app/client/dist
COPY --from=client-builder /client/dist /app/client/dist

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

CMD ["node", "index.js"]
