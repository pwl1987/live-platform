# ZLM 逃生舱（zlm-cli.sh）

> Story 5-2 / FR-16 / UX-S0-01：web 进程完全不可用时，提供不依赖 web 端口、直连 ZLM 接管关键房间的运维脚本。

## 场景

当 web（编排层）进程崩溃、容器退出或端口不可达，但 ZLM 仍在运行时，可用本脚本在宿主机上直接操作 ZLM，避免直播中断：

- 查看当前有哪些流在跑（`list` / `info`）
- 把故障房间流切到备用源或垫片（`takeover` / `filler`）
- 停掉异常流（`stop`）
- 诊断 secret 读取是否正常（`secret`）

脚本**不依赖 web 端口**，仅依赖：

1. ZLM API 网络可达（默认 `127.0.0.1:80`，可用 `--host/--port` 或环境变量覆盖）
2. 能读到 ZLM `secret`（AD-2 懒读取：优先 `ZLM_SECRET` 环境变量，否则从挂载的 `zlm/conf/config.ini` 正则读取 `^secret=`）

## 位置与权限

```
scripts/zlm-cli.sh
```

```bash
chmod +x scripts/zlm-cli.sh
```

## 用法

```bash
# 全局选项（置于子命令前）:
#   --dry-run   只打印将要执行的 curl，不真正调用（演练 / CI 校验）
#   --host/-p   覆盖 ZLM 地址/端口
#   --secret    直接指定 secret（跳过文件读取）
#   --conf      指定 config.ini 路径

# 1) 看当前在跑的流
./scripts/zlm-cli.sh list

# 2) 接管某房间到备用源（web 全挂时用）
./scripts/zlm-cli.sh takeover myroom rtsp://backup-cam/live

# 3) 切垫片（用垫片源 URL 接管）
./scripts/zlm-cli.sh filler myroom rtsp://filler-server/loop

# 4) 停掉异常流
./scripts/zlm-cli.sh stop myroom

# 5) 诊断 secret 读取
./scripts/zlm-cli.sh secret

# 6) 演练（不真发请求）
./scripts/zlm-cli.sh --dry-run takeover myroom rtsp://cam/src
```

## 子命令

| 命令 | 说明 |
| --- | --- |
| `list` | 列出所有流（app/stream/readerCount/originType），需 `jq` 美化（缺失则原样输出 JSON） |
| `info <stream>` | 查看某流媒体信息（默认 `app=live` `vhost=__defaultVhost__`，可用 `ZLM_APP`/`ZLM_VHOST` 覆盖） |
| `stop <key>` | 停流，依次调用 `delStreamProxy` + `delStreamPusherProxy`（`key` 支持 `app/stream` 或仅 `stream`） |
| `takeover <stream> <srcUrl>` | 用指定源以该 stream 名重新拉流（`addStreamProxy`），实现"接管房间" |
| `filler <stream> <fillerUrl>` | 切垫片，语义同 `takeover`，使用垫片源 URL |
| `secret` | 打印当前生效 secret 前 8 位及来源（env / file / none），用于诊断 |

## 约定

- 流命名沿用 web 房间约定：`app=live`，`vhost=__defaultVhost__`，`stream` = 房间 stream 名。
- `takeover` / `filler` 本质都是 `addStreamProxy`：用新源以原 stream 名发布，ZLM 会顶替旧源，实现"一键接管"。
- 接管成功后建议 web 恢复后通过 ReconcilePanel（前端「对账」）核对真实态，必要时让 web 重新 adopt。
- `--dry-run` 可安全演练，且 CI 用其做无 ZLM 依赖的回归校验。

## 与 5-3 的关系

5-3 让 **web 内** `zlm-client` 在收到 ZLM `401` 时自动冷却重读 secret 恢复；本逃生舱则让 **运维在 web 外** 也能读同一份 config.ini 的 secret 直连 ZLM。两者共享 AD-2 的 secret 读取路径。
