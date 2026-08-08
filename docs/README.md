# unbun 文档

| 属性 | 值 |
|---|---|
| authority_scope | `documentation-governance` |
| 状态 | Canonical 活文档、topic archives、局部入口、roadmap 与434行内容覆盖均已完成；[AC-17 文档迁移已通过](agents/documentation-architecture/archive-2026-08-06/reviews/merged-state-review-93beb02.md)，AC-18 被已登记的 Claude 2.1.222 channels 产品缺陷阻塞 |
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

## Agents 开发资料

- [文档信息架构重组](agents/documentation-architecture/README.md)
- [迁移章节处置账](agents/documentation-architecture/archive-2026-08-06/source-disposition.md)
- [Bun SFX tooling](agents/bun-sfx-tooling/README.md)
- [Dual patch manager](agents/dual-patch-manager/README.md)
- [Session retention](agents/session-retention/README.md)
- [Worktree admission](agents/worktree-admission/README.md)
- [Prose quality](agents/prose-quality/README.md)
- [Repository review](agents/repository-review/README.md)

每个 topic 的 archive batch 已在 canonical replacement 同一提交中建立，避免权威真空。

## 文档分类政策

### 活文档

活文档位于 `docs/` 根级，描述当前事实、操作或规范。每项事实只有一个 canonical file + heading。根 README 和模块 README 可以提供短摘要，但必须链接 canonical 文档，不能维护独立协议或状态矩阵。

### Agents 开发资料

规格、计划、kickoff、PoC findings、review、disposition 和实施记录放在 `docs/agents/<topic>/`。仍在使用的材料位于 topic 根；被完成、替代或推翻的批次放入 `archive-YYYY-MM-DD/`。

### 归档

归档日期表示 batch 建立日期。Archive README 记录 source snapshot、实际 archived time、替代文档、仍有效与已推翻结论。归档保存历史，不承担当前权威。

### 命名

除惯例 `README.md` 外，文档路径使用小写 `kebab-case` ASCII。文件名描述内容，不以模型、轮次、`final` 或阶段代号代替语义。

### 代码—文档差异

差异分类为文档陈旧、代码缺陷、待裁决或未验证。确认的代码缺陷必须在最接近的活文档说明当前限制，并从 roadmap 提供唯一待改进入口；不能为了同步而把实现缺陷改写成合理契约。

## 新增文档的放置

1. 先判断内容是当前事实还是开发过程。
2. 当前事实更新既有 canonical 文档；不要为同一事实创建第二份活文档。
3. 开发过程选择长期 topic；新 topic 必须有 README 和对应活文档入口。
4. 完成的过程资料按 batch 归档，并更新反向链接。
5. 文档承重 JSON、manifest 或 residual ledger 放在 producer／consumer 同域，不放在 `docs/` 根级。
6. 运行文档、迁移和 prose gates。

## 项目文档工作流

普通维护遵循本文分类政策并运行长期 gates；整仓或跨 topic 的信息架构迁移使用项目 skill [`reorganizing-project-documentation`](../.claude/skills/reorganizing-project-documentation/SKILL.md)。该入口只提供操作流程，不形成第二份治理权威。

## 维护命令

```bash
bun run check:docs
bun run check:doc-migration
bun run check:prose-wrap
```

迁移 active 期间，长期 docs gate 会报告尚未迁移的旧名称和旧断链；migration gate 和 prose gate必须保持通过。迁移 receipt 生成后，长期 docs gate进入 clean-checkout 常驻验证。
