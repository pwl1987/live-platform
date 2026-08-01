# 生产 .env 安全基线（OBS-2）

> 评审日期：2026-08-01 ｜ 关联：`REVIEW-LOOP-2026-08-01.md` 第七节 OBS-2 人工复核清单
> 性质：**人工验证清单**（非代码缺陷，代码层治理已完成）。上线前由运维逐项确认。

## 背景

当前 web 后端已具备完整的安全治理（pino redact 脱敏、CSRF double-submit、CORS 显式白名单 fail-closed、会话密钥强随机+严格模式、备份 RSA 分离签名+fail-closed 水位+沙箱解压）。本基线只针对"**生产真实配置值**"是否正确生效，不改动任何业务逻辑。

---

## 四项必查项（上线前人工确认）

### ① 管理口令 `WEB_PASSWORD`
- [ ] 已改为强口令（≥12 位，混合大小写+数字+特殊字符），**非默认 `admin123`**
- [ ] 若为首次部署默认口令，已在控制台改密并确认 `config/` 下密码文件已更新
- 代码依据：`web/server/lib/password.js` 弱口令 fail-fast；`auth-manager.js` 支持改密与强制改密标记

### ② 会话密钥 `SESSION_SECRET`
- [ ] 已显式注入 ≥32 位高熵密钥（`openssl rand -base64 48`）
- [ ] `SESSION_SECRET_STRICT=true`（或 `ENV_MODE=production`）已开启，弱密钥/缺失会启动失败
- [ ] 密钥通过环境变量/配置中心注入，**不写入镜像层、不入库**
- 代码依据：`web/server/lib/session-secret.js`：`ENV_MODE=production` 隐式触发严格模式，缺失/弱密钥抛错终止启动

### ③ CORS 白名单 `CORS_ORIGINS`
- [ ] 已配置具体前端域名白名单（如 `https://console.example.com`），逗号分隔
- [ ] **未**设置 `CORS_ALLOW_ALL=true`（生产启动会直接失败）
- [ ] 留空可接受（仅同源），但跨域控制台需显式列出
- 代码依据：`web/server/lib/cors-config.js`：生产禁止 ALLOW_ALL，仅接受完整 http(s) origin / `*.domain` 泛域名，拒绝 IP 字面量与畸形头

### ④ 备份 RSA 私钥物理隔离
- [ ] `config/backup-private.pem` 仅存在于运行宿主，**不随备份包（tar.gz）外发**
- [ ] 已确认代码禁止 `.pem` 恢复（`BACKUP_ALLOW_UNSIGNED_IMPORT=false` + 公钥挂载只读）
- [ ] 公钥 `config/backup-public.pem` 已挂载进容器，导入强制签名校验生效
- 代码依据：`web/server/lib/backup.js` + `backup-restore.js`：RSA 分离签名、沙箱解压、防 tar 炸弹、水位拦截

---

## 传输层附加项（建议）

- [ ] `WEB_PORT` / `ZLM_HTTP_PORT` 公网暴露前经反向代理（Nginx/Caddy）做 TLS 终结
- [ ] HSTS 由后端 helmet 自适应开启（`HSTS_MAX_AGE` 可调，默认含 `includeSubDomains`）
- [ ] `ALLOWED_HOOK_CIDRS` 如需更严格限制可显式覆盖（默认私有/回环网段信任 zlm 容器回调）

---

## 验证方法

```bash
# 登录后检查 CORS 模式（启动日志应包含 [SEC-CORS] 白名单/同源信息）
docker compose logs web | grep SEC-CORS

# 检查会话密钥来源与指纹（应为 env，指纹非空）
docker compose logs web | grep SEC-SESSION-SECRET

# 确认备份导入强制签名（无公钥且非 dev 时 /api/backup/import 拒绝）
curl -b cj -F "file=@evil.tar.gz" localhost:3000/api/backup/import
# 期望：401/403 拒绝（未签名或公钥不匹配）
```

---

## 结论

代码层安全治理已满足生产级。OBS-2 仅要求运维在真实生产环境填好上述 4 项配置并验证生效，**无需改代码**。
