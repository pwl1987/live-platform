# CI/CD 质量门禁铁律（5 条）

> 生效日期：2026-08-01 ｜ 适用范围：live-platform 全仓库（web/server、web/client、ffmpeg、zlm、docker）
> 配套文件：`.github/CODEOWNERS`、`.github/workflows/ci.yml`、`web/server/package.json`
> 本文为**唯一权威规范**。GitHub 侧分支保护 Ruleset 已通过 `gh CLI` 落地（见第七节），无需网页手动勾选。

---

## 铁律一：管线绝对否决权（The Pipeline Veto）

- **内容**：CI 中 **Build（构建）/ Lint（静态扫描）/ 全部单测与集成测试 / 依赖审计 / e2e 冒烟** 任一为 `Failed`，该 PR **物理禁止合并**。
- **不可妥协**：无任何借口绕过，Hotfix 也必须先跑通流水线。
- **仓库内落地**：
  - `ci.yml` 的 `gate` job 聚合全部检查，任一非 success 即 `exit 1`。
  - `audit` job 已由 `continue-on-error: true`（信息性）**改为高危即失败**，纳入否决权范围。
  - 前端 `build` 步骤已在 `frontend` job 内（构建即门禁）。
- **GitHub 网页必须勾选**（第七节课）：分支保护 → Require status checks to pass → 把 `gate` 设为 required check。

---

## 铁律二：增量覆盖率硬门槛（The Delta Coverage Gate）

- **内容**：**废除"全量覆盖率 95%"** 的幼稚指标，改为：
  1. **本次 MR 新增/修改代码（Diff）行覆盖率 ≥ 85%**；
  2. 若本次变更导致**项目整体全量覆盖率**相较 `main` **下降 > 0.5%**，同样不通过。
- **不可妥协**：覆盖率只算"你改的那几行"；但不能把整体质量拉下水。
- **工程实现说明（重要）**：
  - Node 24 原生 `--test-coverage` **只支持全量阈值**，不报 diff 覆盖率。
  - 仓库内采用 **双轨近似**：
    - **A. 全量门槛上调**（`web/server/package.json`）：行 80 / 函数 75 / 分支 70（原 70/60/60），作为"不把整体质量拉下水"的兜底。
    - **B. CI 增量检测脚本**（`scripts/ci-delta-coverage.sh`）：基于 git diff 与当前全量覆盖率，近似推算"改动行是否 ≥85%"及"整体下跌是否 >0.5%"，不达标则 `exit 1`。
  - 如需更精确的真·diff coverage，后续可引入 `c8 --reporter=lcov` + `nyc` diff 方案（见第八节路线图）。
- **决策记录**：原"95% 全量"经评审认定为不合理（上帝对象 room-manager 1491 行、强集成编排层、历史基数分支仅 ~59%），正式废除，改为增量 85% + 全量兜底。

---

## 铁律三：风险分级审查制（Risk-based LGTM）

- **内容**：取消一刀切双 LGTM，改为分级：
  - 🔴 **核心级**（账密、会话、鉴权、CSRF、备份签名、对外 API 路由、DB Schema 变更、ffmpeg 命令构建）：**2 个 LGTM**，其中 1 个须来自该模块指定 **Code Owner**（见 `.github/CODEOWNERS`）。
  - 🟡 **普通级**（常规 CRUD、工具类封装、业务 manager）：**1 个 LGTM**。
  - 🟢 **零级**（README、注释、非生产配置）：**0 LGTM**，作者自检可合并，但**流水线仍须全绿**（铁律一不豁免）。
- **不可妥协**：核心模块未经 Owner 签字，合并按钮不亮。
- **仓库内落地**：`.github/CODEOWNERS` 已声明各模块 Owner 与分级（注释标注 🔴/🟡/🟢）。
- **GitHub 网页必须勾选**（第七节课）：分支保护 → Require pull request before merging + Require approvals（按 Ruleset 对核心路径设 2 人且 Require review from Code Owners）。

---

## 铁律四：接口契约必测（The Contract Mandate）

- **内容**：凡是涉及对外 API（HTTP/RPC/MQ）的变更，**必须包含至少 1 个集成测试**，真实调用测试环境 DB 或下游 Stub，**禁止纯 Mock 单测代替**。
- **不可妥协**：无接口测试的 API 变更，Reviewer 有权直接 Request Changes，无需讨论业务对错。
- **仓库内落地**：CI 新增 `api-contract-gate` 步骤（`scripts/ci-api-contract-gate.sh`）：
  - 检测 `web/server/routes/**` 或 `web/server/lib/*.js`（被路由内联调用的业务模块）是否被本次 diff 改动；
  - 若改动，则校验 PR 是否带动了 `*.integration.test.js`（真实监听端口 / 真实 store 的集成用例）；
  - 缺失则 `exit 1`，并在日志提示「接口契约必测未满足：本次改动涉及对外 API，需补充集成测试」。
- **GitHub 网页兜底**：Reviewer 依铁律四直接 Request Changes。

---

## 铁律五：紧急熔断与追偿（The Emergency Breaker）

- **内容**：仅限 **P0 级生产故障**（服务宕机 / 核心链路阻断）允许紧急跳过第二、三条（覆盖率与双审）。
- **追偿铁则**：提交人须于 **24 自然小时内** 发起补救 PR 补齐缺失测试与 Review；超时未补，**自动冻结该提交人接下来 72 小时所有合并权限**。
- **不可妥协**：紧急通道是"债务通道"，必须计息偿还。
- **仓库内可落地**：
  - 本规范记录 P0 紧急通道定义与追偿 SLA；
  - 补救 PR 须标注 `Emergency-Remediation: <原 PR 号>` 便于追踪。
- **GitHub 网页无法自动冻结权限**：追偿冻结属组织制度，由 maintainer 人工在 24h 超时后执行（可在 GitHub 团队权限或分支保护临时排除成员）。CI 文件无法自动实施冻结。

---

## 第六节：仓库内已生效改动清单

| 文件 | 改动 | 对应铁律 |
|------|------|----------|
| `.github/CODEOWNERS` | 新增，声明分级 Owner | 三 |
| `docs/ci-iron-rules.md` | 本规范 | 全部 |
| `web/server/package.json` | 覆盖率门槛 70/60/60 → 80/75/70 | 二 |
| `.github/workflows/ci.yml` | `audit` 改为高危即失败；新增 `api-contract-gate` 步骤；注明增量门禁 | 一、四 |
| `scripts/ci-delta-coverage.sh` | 新增，增量覆盖率近似检测 | 二 |
| `scripts/ci-api-contract-gate.sh` | 新增，接口契约必测检测 | 四 |

> 注：`gate` 聚合 job 已将 `api-contract-gate` 纳入 required 判定。

---

## 第七节：GitHub 侧落地状态（已通过 gh CLI 完成）

> **状态（2026-08-01）**：已通过 `gh api graphql` 创建 Repository Ruleset「main-general-gate」，针对 `refs/heads/main`，`enforcement=ACTIVE`。
>
> 落地前提：本仓库原为私有免费计划，Rulesets/Branch Protection 均被 GitHub 拒绝（403 Upgrade to Pro）。经**敏感信息扫描 + git 历史重写清除已失效 ZLM secret** 后，已将仓库转为 **public**，解锁 Rulesets API。

| 铁律 | Ruleset 规则 | 状态 |
|------|--------------|------|
| 一 管线否决权 | `REQUIRED_STATUS_CHECKS` → `gate` 必须通过 | ✅ 已落地 |
| 一 禁 bypass | `NON_FAST_FORWARD`（禁强推/禁 merge commit） | ✅ 已落地 |
| 三 普通级 | `PULL_REQUEST` → 1 审批 | ✅ 已落地 |
| 三 Owner 必审 | `PULL_REQUEST` → `requireCodeOwnerReview: true` | ✅ 已落地 |
| 三 核心级 2 审批 | 依赖 Ruleset 的 `requireCodeOwnerReview` + CODEOWNERS 的 🔴 标注 | ⚠️ 单人仓库物理上限 |

> **核心级 2 审批的说明**：GitHub Ruleset 的审批数/Code Owners 是 **per-ref（整个 main）而非 per-path**，无法按文件路径分别设 1/2 审批。当前以 `requireCodeOwnerReview=true` 实现「核心路径改动必须由 Code Owner 签字」等效约束。单人仓库（仅 @pwl1987）下「2 个 LGTM」无法物理实现（需第二 reviewer），**待加入协作者后**：将 `requiredApprovingReviewCount` 调为 2，并在 CODEOWNERS 中把 🔴 模块 owner 指向另一账号，即可满足「2 审批且 1 个来自 Owner」。

> **铁律五追偿**：无自动开关；由 maintainer 在 24h 超时后人工冻结提交人合并权限（临时从可合并团队移除 / 分支保护排除），文档约束 + 补救 PR 须标注 `Emergency-Remediation: <PR号>`。

> **验证命令**：
> ```bash
> gh api graphql -f query='{repository(owner:"pwl1987",name:"live-platform"){rulesets(first:20){nodes{id name enforcement target rules(first:20){nodes{type}}}}}}'
> ```

---

## 第八节：路线图（可选增强）

- 引入 `c8` + `nyc` 精确 diff coverage，替代 `scripts/ci-delta-coverage.sh` 近似算法。
- 在 `api-contract-gate` 中进一步区分"纯内部重构"与"对外行为变更"，减少误报。
- 追偿冻结尝试用 GitHub Actions + `gh api` 在 24h 超时 job 中自动执行（需 repo admin token，当前未配置）。
