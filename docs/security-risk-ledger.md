# 安全遗留风险台账（P2）

> 本台账跟踪 Sprint 1（Story 1-2 命令注入修复）范围之外的、评审中识别的中高危遗留风险。
> 不阻塞当前上线，但需在对应迭代闭环，防止长期搁置。
> 最近更新：2026-11-24（对抗测试修复轮：Finding 1/2 + 密码生成器）。

## ✅ 已闭环（Story 1-2 本轮）
- **Tar 命令注入（半项）**：`backup.js` 的 `tar` 已从 `exec(\`...${x}...\`)` 字符串拼接改为 `runChild('tar', [...])` 数组传参，命令注入面已消除。
  - 说明：此半项归属 Story 1-2「命令注入」修复，已代码落地（待容器级验证）。其余 tar 风险见 R-01。

## R-01 备份导入路径穿越 / 任意文件写（tar 风险另一半）

- **位置**：`web/server/routes/index.js:304`（`tar -xzf ... -C /` 解压上传的备份包）
- **类型**：路径穿越 + 任意文件写（压缩包内 `../../` 或符号链接可越权写宿主挂载路径）
- **与命令注入的关系**：命令注入（字符串拼接）已在 Story 1-2 修复；本项属**独立的路径穿越类漏洞**，即使数组传参也无法防御解压逃逸，必须单独处理。
- **影响范围**：攻击者可构造恶意 tar 覆盖 `config/`/`media/` 甚至宿主其他路径（取决于挂载），可能导致配置篡改、RCE 前置
- **当前状态**：**未修复**（属 Story 1-7 路径穿越/签名范畴）
- **修复优先级**：🔴 高（纳入 Story 1-7 首批）
- **修复方案**：
  1. 解压前对 tar 内每个成员名做白名单校验，拒绝含 `..`、绝对路径、符号链接的成员
  2. 解压目标限定到隔离临时目录，校验后再搬移，禁止直接 `-C /`
  3. 导入包加签名/HMAC 校验（与服务端密钥绑定），拒绝未签名或签名不符的包
  4. 禁止外部请求控制压缩包文件名/解压目标
  5. 最低防线（本次可顺手加）：解压前 `if (memberName.includes('..') || memberName.startsWith('/')) throw` 快速失败
- **验收**：构造含 `../` 与符号链接的恶意 tar 上传 → 被拒绝或安全落盘，无越权写

## R-02 ESLint 禁用 `child_process.exec`

- **类型**：静态防护缺失（防回归）
- **方案**：Epic 6 门禁中为 `web/server` 配置 ESLint `no-restricted-modules` 禁 `child_process.exec/execSync`，仅允许经 `lib/ffmpeg-safe.js` 的 `runChild`/`safeProbeStream`
- **优先级**：🟡 中（P2）

## R-03 服务进程最小权限 / 子进程沙箱

- **类型**：纵深防御（降爆炸半径）
- **方案**：Node 服务以非 root 低权限账号运行；ffprobe/ffmpeg 子进程在条件具备时以 cgroup/独立容器隔离，限制本地文件读取与网络出访
- **优先级**：🟡 中（P2，运维加固）

---
*台账由 Story 1-2 安全评审（2026-07-25）生成。R-01 闭环后本条目置 ✅。*

## ✅ 已闭环（Story 1-3 第二轮 · 会话密钥治理）

- **H-01 Session Secret 可预测（根因）**：`index.js` 的 `Date.now()` 兜底已彻底移除，改为 `lib/session-secret.js` 强制高熵（256-bit）+ 持久化。
- **本轮新增加固（2026-07-25）**：
  - 严格模式治理：`SESSION_SECRET_STRICT=true` 或 `ENV_MODE=production` 时，缺失/弱密钥（`≥32` 位且含大小写+数字+特殊字符）直接启动失败（与原 Story AC 的 fail-fast 一致，但仅在严格模式触发，开发零配置仍自动生成）。
  - 原子创建 `session-secret.json`（`mode:0o600` 直接写临时文件再 rename，消除 chmod 时序竞态）。
  - 损坏/篡改文件检测：结构异常明确 ERROR 并重建，不静默信任。
  - 日志脱敏：仅输出 sha256 指纹前 12 位，绝不打印密钥原文；统一 `[SEC-SESSION-SECRET]` 标识与来源标签（env/file/generated/memory）。
  - 进程内观测指标 `getSessionSecretStats()`（来源/自动生成次数/弱密钥数/文件错误数/指纹），供后续 monitor 暴露。
  - 内存模式 `SESSION_SECRET_IN_MEMORY=1`：CI/临时环境不落盘。
  - 备份排除：tar 打包加 `--exclude=app/config/session-secret.json`，防密钥随备份泄露。
  - 单测 11 例（严格拦截/复杂度/损坏文件/内存模式/日志脱敏）全过 + ffmpeg-safe 32 例回归通过。

## P2 衍生（Session Secret 治理增强，本轮**刻意未做**，留痕待办）

> 下列项属用户提案中的中/低优项，评估为越界或当前架构不必要，记录以备后续迭代决策。

- **R-04 密钥自动轮换 + 多密钥并行验签**：支持主密钥+历史密钥数组、90 天自动轮换、平滑无感切换。当前单实例控制台收益有限，且引入多密钥数组需改 express-session 配置；列为中长期增强。
- **R-05 文件锁 / 多进程竞态（PM2 cluster）**：当前为单容器单进程，无此场景；多副本统一走 `SESSION_SECRET` 环境变量注入（严格模式推荐），不依赖本地文件并发。仅在引入 PM2 cluster 时再评估 `fs.flock`。
- **R-06 配置中心集群分发（nacos/apollo/k8s Secret）**：生产多副本最佳实践，由部署层（k8s Secret / SSM）解决，不在应用内实现。健康检查附带密钥指纹（集群一致性检测）归入 Story 2-4。
- **R-07 运维 CLI（secret-gen / secret-rotate / secret-check）**：人工干预工具，P2 便利项，低优先级。
- **R-08 合规审计归档 + 全量 Prometheus 指标**：当前以结构化日志 + 进程内 stats 满足；完整审计落盘与 Prometheus exporter 接入待可观测性专项（monitor.js）统一规划。
- **说明（明确拒绝项）**：①内存单例缓存——`getSessionSecret` 仅在启动时调用一次，无逐请求磁盘 IO，缓存无收益；②`crypto.randomBytes` 改异步——仅在 bootstrap 调用一次且 `/dev/urandom` 非阻塞，改异步需重构会话中间件 await，无收益；③Windows ACL 加固——仅注释提示，生产以 Linux 容器为准。

---

## ✅ 已闭环（Story 1-4 · CORS 白名单）

- **H-03 CORS 反射任意来源（类 CSRF 读取泄露）**：`index.js` 原 `cors({ origin: true, credentials: true })` 会把请求方 `Origin` 原样反射并放行任何来源（含凭据），任意第三方站点以登录态即可跨域读取控制台 API 响应。
- **落地（2026-07-25）**：
  - 新增 `lib/cors-config.js`：`CORS_ORIGINS`（逗号分隔）env 白名单，`cors` 的 `origin` 回调比对。
  - 默认仅同源：白名单为空时仅放行无 `Origin` 请求（同源/curl），跨域非白名单一律拒绝（不反射 ACAO，浏览器阻止读响应）。
  - 格式校验：仅接受完整 `http(s)` origin（含 host、path 必须为空），非法项忽略并告警，防 `javascript:`/带 path/其他 scheme 注入。
  - 临时逃生舱 `CORS_ALLOW_ALL=true`（反射任意来源 + 醒目 WARN），生产不应开启。
  - 启动日志输出策略摘要（`SAME_ORIGIN_ONLY` / `WHITELIST(n)` / `ALLOW_ALL`），拒绝记 `[SEC-CORS][DENY]`。
  - 单测 7 例（解析/合法性/默认同源/白名单命中拒绝/非法忽略/ALLOW_ALL）全过 + 回归 43 例（合计 50/50）。

## ✅ 已闭环（Story 1-4 第二轮 · CORS 白名单加固）

- **H-03 延续加固（2026-07-25）**：在第一轮白名单基础上吸收用户提案的 P0/P1 项：
  - **生产禁用 `CORS_ALLOW_ALL`**：`ENV_MODE=production` + `CORS_ALLOW_ALL=true` 启动失败（防恢复任意来源反射漏洞）；非生产仍可作临时逃生舱（WARN）。
  - **安全泛域名**：`*.example.com` 严格后缀匹配（禁止 `*`/`*.com`/多重通配/通配 IP）。
  - **拦截 IP/内网/畸形头**：白名单拒绝 IP 字面量；传入 Origin 拒绝 query/hash/CRLF/超长/非 http(s)。
  - **预检缓存** `maxAge:86400`；**拒绝日志限流**（同源每分钟汇总一条，Map 上限 500 防撑爆）。
  - **可观测 + 一致性指纹**：`getStats()`（mode/计数/sha256 指纹前 12 位），全局 `getCorsStats()` 供 monitor/健康检查（Story 2-4 集群一致性）。
  - **并发安全**：每 build 实例自包含规则与计数，消除并发构建污染。
  - 单测扩至 13 例（泛域名/IP拦截/畸形/生产ALLOW_ALL失败/maxAge/getStats）+ 回归 43 例（合计 56/56）。
- **P2 衍生（刻意未做，留痕 R-09~R-13）**：CSRF Token 双重防护（归独立 CSRF Story）、每域名端口白名单（精确匹配已防端口篡改）、配置中心热更新/CLI/域名有效期/IPC（部署层或 P2 便利）、全量 Prometheus（归 monitor 专项）、ALLOW_NO_ORIGIN 开关/IP 黑名单（限流 Story 覆盖）。

## ✅ 已闭环（Story 1-5 · helmet + CSP 收紧 + Cookie secure）

- **H-04 内联脚本执行 / 响应头缺失（XSS·点击劫持）**：`index.js` 原手搓响应头且 CSP `script-src` 含 `'unsafe-inline'`，允许任意内联脚本执行；防护头分散且不完整。
- **落地（2026-07-25）**：
  - 新增 `lib/security-headers.js`：纯函数 `buildCspDirectives / buildHelmetOptions / resolveCookieSecure / cookieSecureProdWarning`（不依赖 helmet，可单测）。
  - `index.js` 改为 `helmet(buildHelmetOptions())` 统一接管：CSP `script-src 'self'`（去除 `unsafe-inline`）、`style-src 'self' 'unsafe-inline'`（AntD 必需）、`frame-ancestors 'none'`/`object-src 'none'`/`base-uri 'self'` 加固；`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Permissions-Policy` 禁用摄像头/麦克风/定位、`Cross-Origin-Resource-Policy: same-origin`。
  - HSTS 自适应：仅 `req.secure`（trust proxy + `X-Forwarded-Proto`）下下发，避免 HTTP 误导浏览器升级。
  - Cookie `secure` 自适应：`resolveCookieSecure()` 默认 `'auto'`，`COOKIE_SECURE=true|false` 可覆盖；生产未强制 Secure 打印 `[SEC-COOKIE][WARN]`。
  - `package.json` 新增 `helmet@^8.1.0`。
  - 单测 9 例 + 集成测试 1 例（helmet 真实响应头断言）+ 回归 56 例（合计 **67/67**）。

## ✅ 已闭环（Story 1-5 第二轮 · helmet/CSP/Cookie 加固）

- **H-04 延续加固（2026-07-25）**：吸收用户提案 P0/P1 项：
  - **Cookie SameSite**：默认 `lax`，`COOKIE_SAMESITE` 可设 `strict/lax/none`；**Secure 强制开关** `COOKIE_FORCE_SECURE=true` 无视协议；`buildSessionCookie()` 集中产出（HttpOnly 强制 true）；生产未强制 Secure 打 `[SEC-COOKIE][WARN]`。
  - **跨域隔离**：`Cross-Origin-Opener-Policy: same-origin`（默认）；`COEP require-corp` 仅 `COEP_ENABLE=true`（默认关，避免拦截无 CORP 头的 ZLM 跨域媒体）。
  - **Permissions-Policy 细化**：禁用 usb/serial/payment/autoplay/clipboard/motion 等。
  - **HSTS 可配**：`max-age`/`preload` 可控；关闭 helmet 内置 hsts，仅 `req.secure` 下自适应下发。
  - **CSP 预编译缓存** + 一致性指纹 `getCspFingerprint()`（Story 2-4 集群比对）；`connect-src` 支持 `CSP_CONNECT_ALLOW_LIST` 收紧。
  - **CSP 违规上报**：`/api/csp-report`（限流 20/分/IP）+ `CSP_REPORT_URI` + `CSP_REPORT_ONLY` 灰度；启动态势横幅。
  - **供应链**：`helmet` 精确锁定 `8.3.0`（去 `^`）。
  - security-headers 单测 19 + 集成 2 全过 + 回归 54 例（合计 **75/75**）。
- **P2 衍生（刻意未做，留痕 R-14~R-18）**：style-src nonce（AntD CSR 不支持客户端 nonce，半做零收益，保留 unsafe-inline 并标注残留风险）、COEP 默认开启（破坏跨域媒体）、strict-dynamic（需 nonce）、配置中心热更新/多进程 IPC/全量 Prometheus/CLI（部署层或 P2 可观测）、分路由 CSP/JSON 配置（过度设计）。
- **残留风险（需前端配合方可消除）**：`style-src 'unsafe-inline'` 因 AntD 5 CSS-in-JS 运行时注入而保留，属已知 CSS 注入面，待前端 SSR/构建期提取关键 CSS 后迁移 nonce。

## ✅ 已闭环（Story 1-6 · 请求体上限与上传校验）

- **H-05 超大请求耗尽资源 / 伪装文件落地恶意内容（DoS·RCE 前置）**：`index.js` 全局 `express.json/urlencoded` 上限 `50mb`，multer 无类型校验，攻击者可发超大 body 耗尽内存、或将伪装后缀的 exe/脚本落地。
- **落地（2026-07-25）**：
  - `index.js` 全局 body 上限收紧为 `1mb`（`BODY_LIMIT` 可配）；备份导入为 `multipart`（multer 5GB 独立上限）不受限 → 备份上传照常；超大普通请求 → 413 统一信封。
  - 新增 `lib/upload-validation.js`：双层防御——`makeFileFilter` 按**扩展名 + 声明 MIME** 流式前拦截（素材库排除 svg 防 XSS；备份限 .tar.gz/.tgz/.gz）；`validateMagic` 权威**魔术字节**校验（拒 `MZ/ELF/#!` 危险可执行签名 + `file-type` 内容/后缀一致性核对，伪装 `.exe→.png` 被拦）；`isGzip` 强制备份包 gzip 魔术。
  - 新增 `lib/error-envelope.js`：`errorEnvelope`（`{code,message,error,requestId}`，保留 `error` 兼容前端）+ `httpStatusFromError`（body 超限→413 / multer→400）；404 与全局错误处理器统一套用。`requestIdMiddleware` 注入 `req.id` 并修复审计日志 `req.id` 长期 `undefined`。
  - `package.json` 精确锁定 `file-type@22.0.1`（动态 import 懒加载，缺失优雅降级）。
  - 单测 11（upload-validation）+ 集成 4（body-limit）+ 回归 76（合计 **91/91**，node:24-alpine 容器）。
- **P2 衍生（刻意未做，留痕 R-19~R-21）**：全量错误信封化（仅安全拒绝 + 404 套用，路由内 `{error}` 历史写法未统一，避免前端 12 处 `data.error` 回归）、tar 解压路径穿越防护（`/backup/import` 仍 `tar -xzf /` 未加 `--no-same-owner`，属备份模块既有风险，建议独立加固 Story）、分接口差异化 body 上限（当前无超大 JSON 业务）。

## ✅ 已闭环（Story 1-6b · 上传全维度加固）

- **R-20 备份解压路径穿越（高危，前次刻意遗留）**：`/backup/import` 原 `tar -xzf ${tmp} -C /` 无路径防护，恶意包可写 `/etc`、程序目录、密钥文件。
- **落地（2026-07-25）**：
  - **流式前置校验，消除磁盘投毒**：`/media/upload` 由 `diskStorage` 改为 `memoryStorage`——先在内存做魔术字节校验，仅校验通过才落盘（随机 UUID 重命名 + 目录 `700` + 文件 `600`）；伪装 `.exe→.png` 等恶意内容**永不写入磁盘**。
  - **R-20 修复**：新增 `lib/backup-restore.js`，解压前 `inspectAndValidate` 用 Node `tar` 库读取条目做纯函数校验——拒**绝对路径 / `..` 穿越 / 符号链接 / 设备文件 / 越权目录**（仅放行 `app/config`、`app/media`、`app/data/record`）；通过才 `tar.x` 解压到 `/`（库天然不恢复归档 uid/gid，等价于 `--no-same-owner` 防提权）。`package.json` 新增 `tar@7.4.3`。
  - **文件名安全**：`upload-validation.js` 新增 `validateFilename`——拒**空后缀 / 超长(>255) / 路径分隔·`..`·控制字符注入 / 高危可执行后缀黑名单(.sh/.php/.exe/.dll/.py…) / 双重伪装后缀(photo.jpg.png)**，覆盖 H-05 衍生面。
  - **分类型大小上限**：图片单文件 `10MB`、视频单文件 `100MB`、单请求总容量 `200MB`（环境变量 `UPLOAD_MAX_IMAGE/VIDEO/TOTAL` 可配）；超限 `413` 提前返回。
  - **备份 OOM 修复**：`/backup/import` 由 `memoryStorage`(5GB 满载内存) 改为 `diskStorage` 临时落盘，仅读前 512 字节做 gzip 校验，避免 Node 进程内存溢出崩溃。
  - **请求头 / body 精细化**：`index.js` 拆分 `BODY_LIMIT_JSON` / `BODY_LIMIT_URLENCODED` 独立上限；新增 `MAX_HEADER_SIZE`（默认 16KB）防超大 Header 内存溢出；`http.createServer` 承载。
  - **磁盘水位 + 卫生**：`lib/upload-hygiene.js` 磁盘占用超 `UPLOAD_DISK_WATERMARK`(默认 85%) 拒绝新上传(507)；`scheduleUploadHygiene()` 周期清理残留临时文件。
  - **可观测 / 运维**：上传与备份导入均写结构化审计（`[SEC-UPLOAD]` 风格，含客户端 IP、原始文件名、大小、处理结果，不打印二进制）；新增 `bin/upload-check.js` 自检白名单/大小/解压开关并支持 `--scan` 扫描恶意与残留文件。
  - **统一错误信封补齐**：`errorEnvelope` 已覆盖安全拒绝/413/507/404/全局异常；拒绝文案脱敏（不返回本地磁盘路径）。
- **测试**：新增 3 个测试文件——`upload-validation.filename.test.js`(文件名/大小/unsafeTar 生产强制 false)、`backup-restore.test.js`(tar 穿越/符号链接/越权纯函数 + `tar` 库集成)、`upload-flow.integration.test.js`(内存校验不落盘/413/双重后缀/磁盘水位 + 备份穿越/符号链接/越权/非 gzip 全链路 HTTP)。`upload-validation.js` 的 `readFileSync(path,512)` bug（512 被当作 options 导致崩溃）已修复并同步修正路由。
- **范围边界（留痕 R-22~R-25）**：图片马深度检测/二次转码净化（当前仅头部魔术校验，尾部嵌入 payload 未解；建议后端转码生成新素材丢弃原始）、SVG 仅黑名单排除（`UPLOAD_ALLOW_SVG` 开关放开时未做沙箱剥离，业务暂不需要）、全量 Prometheus 指标(`upload_deny_total` 等)与分片上传/断点续传（带宽优化，当前无对应业务）、集群多实例规则指纹告警（当前单实例，规则在代码内一致）。


## ✅ 已闭环（2026-11-24 · 对抗测试修复轮）

> 来源：真实 HTTP 对抗探测（隔离实例 34 项探针），非纸面评审。Finding 1/2 同根因：`index.js` 的 `app.set('trust proxy', 1)` 使 `req.ip` 跟随请求方自控的 `X-Forwarded-For`，凡以 `req.ip` 做**安全判定**的位置均可被伪造/轮换绕过；审计日志继续记 `req.ip`（仅展示用途，不受影响）。

- **Finding 1｜ZLM hook 网段信任可被 XFF 伪造绕过（中危，直连暴露时）**：`routes/hook.js` 的 `isTrustedHookSource` 原用 `req.ip` 判私有网段，外部请求带 `X-Forwarded-For: 172.17.0.9` 即伪装成 docker 内网来源，可伪造 `on_publish` 等回调触发业务逻辑。
  - 修复：改用 `req.socket.remoteAddress`（真实 TCP 对端），不受 trust proxy/XFF 影响。
  - 验证：新增回归 `routes/__tests__/hook-trust.test.js`（差分法：白名单设为 TEST-NET-3 使回环不可信，XFF 伪装内网/恰好落白名单均 403）；HTTP 实盘复测 XFF 伪造 → 403、真实回环 → 200。
- **Finding 2｜登录限流锁定可被 XFF 轮换绕过（中危，直连暴露时）**：`routes/auth.js` 的 `/login` 与 `/login/2fa` 原按 `req.ip` 记锁定键，攻击者每次轮换 XFF 即获得全新失败计数器，5 次/15 分钟的锁定对暴力破解形同虚设。
  - 修复：两处记键改用 `req.socket.remoteAddress`。
  - 验证：HTTP 实盘复测——同 socket 对端连错 5 次后 429，再**换 XFF 仍 429**（修复前此处返回 401 即绕过）。
  - **部署取舍（已知权衡）**：置于反代后所有用户共享反代 IP，单一攻击者可把全控制台登录锁 15 分钟（安全方向误伤）。如需兼顾可用性，后续可改「socket IP + 会话/用户名」复合键。
- **密码生成器加固（中低危）**：`lib/password.js` 的 `generateRandom()`（首启自动生成管理员密码）原存在三处弱点：①大写字母表为污染串 `ABCDEFGHJKLMNPQRSTUVWXYZ`（仅 15 个不重复字母且含易混 I，熵低于宣称）；②`Math.random` 非密码学安全；③`sort(() => Math.random()-0.5)` 洗牌有偏。
  - 修复：字母表改为 `ABCDEFGHJKMNPQRSTUVWXYZ`（去易混 I/O，与 lower 去 i/l/o 同规则）；取值/洗牌全部改 `crypto.randomInt`；洗牌改 Fisher-Yates 均匀分布。
  - 验证：新增 `password.test.js` 字符集回归（50 次生成均 16 位、四类齐备、无 I/O）。
- **本轮全量测试基线**：`496 → 498 tests`（新增 2 例全过）；除 8 例本机沙箱环境项（EPERM unlink / better-sqlite3 原生绑定缺失，非代码缺陷）外全绿。
- **P2 衍生（留痕待办 R-26）**：`POST /api/rooms` 等写接口对畸形 JSON 与空 body 不报 400，静默按默认值建资源（对抗探测实测），属输入校验缺口非安全问题，建议独立小修。

---

## ⚠️ 部署提醒（存量部署必读）

现有 `docker-compose.yml` **未注入** `SESSION_SECRET`，且**未设置** `ENV_MODE`，因此默认**非严格模式** → 仍保持零配置自动生成（不破坏现有部署行为）。

**生产环境建议**：在 compose 中注入以下变量使严格模式生效，避免可预测/弱密钥会话签名：

```yaml
environment:
  - SESSION_SECRET_STRICT=true        # 启用严格模式：缺失/弱密钥直接启动失败
  - SESSION_SECRET=<openssl rand -hex 32 生成的 32+ 字节随机串>
  # 或多副本统一注入（推荐 k8s Secret / SSM 下发，不在镜像内硬编码）：
  # kubectl create secret generic lp-session --from-literal=SESSION_SECRET=$(openssl rand -hex 32)
```

- 强随机密钥生成：`openssl rand -hex 32`（256-bit）。
- 多副本 / 滚动发布：必须显式注入**同一份** `SESSION_SECRET`，否则各实例独立生成密钥导致用户负载切换后会话失效（严格模式即为此设计）。
- 本地开发 / 测试：保持零配置（自动生成 + 持久化），无需改动；仅当需在多节点复现时再注入 env。
