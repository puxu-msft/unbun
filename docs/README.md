# unbun 文档

| 属性 | 值 |
|---|---|
| authority_scope | `documentation-governance` |
| 状态 | Canonical 活文档、局部入口与 roadmap 均为当前权威；开发过程材料不再入库，演进脉络见 [项目演进史](history/README.md) |
| 最近核对 | 2026-08-06 |

本文是文档导航、分类政策和 authority registry 的唯一规范性入口。

## 当前权威文档

| 主题 | Canonical 文档 | 状态 |
|---|---|---|
| 系统组件、边界和数据流 | [当前架构](architecture.md) | Current |
| Bun SFX 字节布局 | [Bun SFX 格式](bun-sfx-format.md) | Current |
| CLI 命令 | [CLI 参考](cli-reference.md) | Current |
| 安装与环境 | [安装与快速开始](getting-started.md) | Current |
| Patch feature 和 transaction | [Patch manager](patch-manager.md) | Current |
| Session retention | [Session retention](session-retention.md) | Current |
| Shared store | [Shared store](shared-store.md) | Current |
| Contract 资产 | [Contracts](contracts.md) | Current |
| 开发流程 | [开发与文档维护](development.md) | Current |
| 测试与 oracle | [测试与验收](testing.md) | Current |
| 平台支持 | [平台支持](platform-support.md) | Current |
| 待改进事项 | [路线图](roadmap.md) | Current |

以上文档均为当前唯一权威；历史规格、计划和评审只提供 provenance，不承担 current 状态。

## 项目演进史

- [演进时代索引](history/README.md)

时代页只做导航与因果索引：记录每个阶段要解决什么、形成了哪些能力与不变量、结论落在哪份活文档。它不复制当前协议、操作步骤或完整教训。

## 文档分类政策

### 活文档

活文档位于 `docs/` 根级，描述当前事实、操作或规范。每项事实只有一个 canonical file + heading。根 README 和模块 README 可以提供短摘要，但必须链接 canonical 文档，不能维护独立协议或状态矩阵。

### 开发过程材料

规格、计划、kickoff、评审轮次、处置账、receipt 和实施记录**不进入版本控制**。它们的价值在完成时就应被蒸馏：当前事实进 canonical 活文档，未决事项进 roadmap，验证方法进 testing 与可执行测试，可复现实验留在 `exp/`，因果脉络进 `docs/history/`。

这条政策取代了早先的 `docs/agents/<topic>/` 归档制度。改动理由：归档批次曾累积到 134 份、4.7MB，其中绝大部分内容已被活文档覆盖，只是以「provenance」名义长期留存，使读者难以判断哪一份仍然作数。完整历史仍可从改写前的离线 bundle 取回。

### 命名

除惯例 `README.md` 外，文档路径使用小写 `kebab-case` ASCII。文件名描述内容，不以模型、轮次、`final` 或阶段代号代替语义。

### 代码—文档差异

差异分类为文档陈旧、代码缺陷、待裁决或未验证。确认的代码缺陷必须在最接近的活文档说明当前限制，并从 roadmap 提供唯一待改进入口；不能为了同步而把实现缺陷改写成合理契约。

## 新增文档的放置

1. 先判断内容是当前事实还是开发过程。
2. 当前事实更新既有 canonical 文档；不要为同一事实创建第二份活文档。
3. 开发过程材料不入库；完成时把结论蒸馏进上述落点。
4. 文档承重 JSON、manifest 或 residual ledger 放在 producer／consumer 同域，不放在 `docs/` 根级。
5. 运行文档与 prose gates。

## 维护命令

```bash
bun run check:docs
bun run check:prose-wrap
```

`check:docs` 只检查一件事：仓内 Markdown 链接和锚点必须解析得到。它不约束目录深度、文件命名或入口措辞——那些曾经存在的规则要么把权威文件名写死进脚本，要么用词表冒充语义判定。`check:prose-wrap` 检查句内硬换行，并以 `exp/prose-wrap/residuals.json` 保留逐条人工裁决的合法断行。

