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
FROM node:24-alpine AS runtime
WORKDIR /app

# 安装后端依赖
COPY server/package.json server/package-lock.json* ./
RUN npm install --production

# 复制后端代码
COPY server/ ./

# 复制前端构建产物（server/index.js 会从 ../client/dist 读取，这里放到对应位置）
# 后端 index.js 用 path.join(__dirname, '..', 'client', 'dist') 定位
# 而 __dirname = /app/server，所以前端产物放 /app/client/dist
COPY --from=client-builder /client/dist /app/client/dist

ENV NODE_ENV=production
ENV PORT=3000
# Node 24 的 node:sqlite 仍标记 experimental，需要显式启用
ENV NODE_OPTIONS=--experimental-sqlite
EXPOSE 3000

CMD ["node", "index.js"]
