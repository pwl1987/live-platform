# 数据模型

业务配置以「集合 = 文件」的形式存储，由 `store-factory` 统一读写。`STORE_DRIVER` 在 `json`（默认）与 `sqlite` 间切换，调用点透明。

## 1. 存储后端切换

| 驱动 | 落地 | 特点 |
|----|----|----|
| `json` | `config/*.json` | 原子写 + `.bak` 损坏回退 |
| `sqlite` | `node:sqlite`（`SQLITE_PATH` 默认 `/app/data/store.db`），WAL | 适合中小规模（< 10 万/集合） |

两套实现（`store.js` / `sqlite-store.js`）API 完全兼容：`kv_store` 表存业务集合，`runtime_kv` 表存运行时状态。**审计日志**独立使用 `audit_log` 表（仅 SQLite 模式生效）。

> 分页（Story 6-2）：`store.list({page,limit})` 支持分页，`limit` 默认 50、硬上限 100；无分页参数时返回完整数组（监控/节目栏内部视图依赖向后兼容行为）。

## 2. 业务集合（config JSON 顶层结构）

均为数组，元素含 `id`、`createdAt`、`updatedAt`、`remark` 等公共字段。

### rooms.json
```jsonc
{
  "id": "room_xxx", "createdAt": "...", "name": "测试间", "app": "room", "remark": "",
  "sourceId": null, "active": false,
  "source": { "mode": "push" },                 // 推流/拉流模式
  "filler": { "adFile": "...", "active": false }, // 垫片
  "insert": { "adFile": "/media/videos/x.mp4", "active": false, "containerId": null }, // 插播
  "forwards": [...], "transcode": {...}, "record": {...},
  "overlays": [...], "epg": {...}, "schedule": {...}, "status": "pending|ready|live|ended"
}
```

### overlays.json（角标库）
```jsonc
{ "id": "...", "createdAt": "...", "name": "台标", "type": "logo",
  "config": { "file": "/media/overlays/logo.png", "position": "top-right", "scale": 0.15 }, "remark": "" }
```

### epg.json（节目单）
```jsonc
{ "id": "room_xxx", "createdAt": "...", "programs": [
    { "id": "p1", "name": "新闻", "file": "/media/x.mp4", "startTime": "18:00:00", "endTime": "18:30:00" }
  ], "loop": "daily", "remark": "", "updatedAt": "..." }
```

### forwards.json（转推）
```jsonc
{ "id": "...", "createdAt": "...", "name": "验证转推", "app": "live", "stream": "test",
  "schema": "rtmp", "targets": [ { "url": "rtmp://x/live", "name": "t1" } ],
  "remark": "", "active": false, "proxyKeys": [] }
```

### transcodes.json（转码）
```jsonc
{ "id": "...", "createdAt": "...", "name": "验证转码", "app": "live", "sourceStream": "test",
  "suffix": "720p", "vbitrate": 500, "resolution": "640x360", "fps": 25,
  "abitrate": 64, "preset": "veryfast", "remark": "", "active": false,
  "containerId": null, "outputStream": null }
```

### sources.json（信号源）
```jsonc
{ "id": "...", "createdAt": "...", "name": "测试源", "type": "rtmp", "url": "rtmp://test/live/x",
  "app": "live", "stream": "src_xxx", "rtpType": 0, "remark": "", "active": false,
  "proxyKey": null, "method": null }
```

## 3. SQLite 表（STORE_DRIVER=sqlite）

| 表 | 列 | 用途 |
|----|----|----|
| `kv_store` | `name TEXT PK, data TEXT, mtime INTEGER` | 业务集合（rooms/overlays/epg/forwards/transcodes/sources 等） |
| `runtime_kv` | `name TEXT PK, data TEXT, mtime INTEGER` | 运行时状态（config/runtime/ 命名空间） |
| `audit_log` | （审计事件：时间/操作/用户/IP/参数脱敏） | 操作审计（独立，仅 SQLite） |

> 单文件多集合：每个集合以 `name`（即原文件名，如 `rooms`）为 key，整集合 JSON 存于 `data` 列。迁移见 `scripts/migrate-json-to-sqlite.sh`。

## 4. 运行时状态（config/runtime/）

- `quality/`：质量巡检产物（ffprobe 报告 + 截图），宿主机路径经 `HOST_CONFIG_PATH/runtime/quality` 挂载进 ffmpeg 容器。
- 各房间编排的容器 ID、流状态、调度任务等临时状态。

## 5. 密码与密钥

- `config/password.json`：`admin123` 默认，支持改密与强制改密标记（由 `password.js` 管理）。
- ZLM `secret`：ZLM 随机生成并写回挂载的 `zlm/conf/config.ini`；后端经 `zlm-client.js` 正则读取，不入库、不硬编码。
- 备份导入采用 RSA 分离签名校验，防篡改（见 `backup.js`）。
