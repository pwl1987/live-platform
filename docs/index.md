# 直播中台（Live Platform）文档索引

> 由 `bmad-document-project` 于 2026-07-26 以 **exhaustive** 扫描生成。部件：client / server / ffmpeg / infra。

## 快速导航

| 文档 | 说明 |
|----|----|
| [project-overview.md](project-overview.md) | 项目定位、技术栈、能力一览 |
| [architecture-server.md](architecture-server.md) | 后端架构：中间件链、路由、存储抽象、模块归类 |
| [architecture-client.md](architecture-client.md) | 前端架构：页面、store、通信 |
| [api-contracts.md](api-contracts.md) | 全量 ~62 端点契约 + 2 个 SSE |
| [data-models.md](data-models.md) | config JSON 结构 + SQLite 表 |
| [source-tree-analysis.md](source-tree-analysis.md) | 目录树与模块归类 |
| [component-inventory.md](component-inventory.md) | 前端页面 / store 清单 |
| [development-guide.md](development-guide.md) | 本地开发、测试、lint |
| [deployment-guide.md](deployment-guide.md) | 部署、环境变量、分支保护 |
| [integration-architecture.md](integration-architecture.md) | 多部件协同、数据流、安全边界 |
| [project-parts.json](project-parts.json) | 部件清单（机器可读） |

## 阅读建议

- **新成员 onboarding**：project-overview → architecture-server → architecture-client → api-contracts。
- **二次开发**：source-tree-analysis → data-models → development-guide。
- **运维 / 上线**：deployment-guide → integration-architecture。
- **接 ZLM / docker 编排**：integration-architecture（secret 动态、HOST_* 宿主机路径、hook 回调）。

## 配套文件

- 根目录 `CODEBUDDY.md`：AI 编码指引（与本集互补，非重复）。
- `docs/建议.md`：早期安全评审（部分接口路径已与当前代码不符，以 `api-contracts.md` 为准）。

---
_本索引由文档生成流程自动维护；新增文档请同步登记上方表格。_
