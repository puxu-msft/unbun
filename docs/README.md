# unbun 文档

| 属性 | 值 |
|---|---|
| authority_scope | `documentation-governance` |
| 本文回答 | 哪份文档对哪件事作数、新写的东西该放哪、用什么命令检 |
| 最近核对 | 2026-08-31 |

本文是文档导航、分类政策和 authority registry 的唯一规范性入口。

## 当前权威文档

| 主题 | Canonical 文档 |
|---|---|
| 系统组件、边界和数据流 | [当前架构](architecture.md) |
| Bun SFX 字节布局 | [Bun SFX 格式](bun-sfx-format.md) |
| CLI 命令 | [CLI 参考](cli-reference.md) |
| 安装与环境 | [安装与快速开始](getting-started.md) |
| Patch feature 和 transaction | [Patch manager](patch-manager.md) |
| Session retention | [Session retention](session-retention.md) |
| Shared store 协议 | [Shared store](shared-store.md) |
| Contract 资产 | [Contracts](contracts.md) |
| 开发流程 | [开发与文档维护](development.md) |
| 测试与 oracle | [测试与验收](testing.md) |
| 平台支持 | [平台支持](platform-support.md) |
| 未决事项 | [路线图](roadmap.md) |

每项事实只有一个 canonical file + heading。以上文档均描述**当前**状态；它们随代码一起改写，不保留自己的历史版本。

局部入口另有四份，它们服务于所在目录的读者，不与上表重复：[`contract/README.md`](../contract/README.md)、[`contract/golden/README.md`](../contract/golden/README.md)（同时被 vector-integrity 测试读取）、[`test/interop/README.md`](../test/interop/README.md)、[`python/cc-patch/README.md`](../python/cc-patch/README.md)。可复现实验的运行说明留在各自的 `exp/<name>/README.md`。

## 文档分类政策

### 活文档

活文档位于 `docs/` 根级，描述当前事实、操作或规范。根 README 和模块 README 可以提供短摘要，但必须链接 canonical 文档，不能维护独立协议或状态矩阵。

### 开发过程材料

规格、计划、kickoff、评审轮次、处置账、receipt 和实施记录**不进入版本控制**。它们的价值在完成时就应被蒸馏：当前事实进 canonical 活文档，未决事项进 roadmap，验证方法进 testing 与可执行测试，可复现实验留在 `exp/`。

这条政策的理由是可观察的：早先的归档制度曾累积到 134 份、4.7MB，其中绝大部分内容已被活文档覆盖，只是以「provenance」名义长期留存——**归档越完整，读者越判断不出哪一份仍然作数**。

### 已办结的项要离开状态文档

一个 roadmap 条目到达终态（做完，或明确放弃）时，它不该继续留在 roadmap 里。处置方式既不是删掉也不是原样搬走，而是**按接收方需要的形态重写**后合入对应活文档：随行的是决定和「为什么改口」，不随行的是当时让它可复核的脚手架。放弃的项更危险——放弃本身和放弃的理由必须先落到耐久的地方，那一行才能消失，否则下一个会话会原样再提一遍。

做这件事的时机是阶段收尾，不是工作中途：中途的「终态」并不稳定，周二结掉的项会因周三一次评审推翻前提而重开。

### 命名

除惯例 `README.md` 外，文档路径使用小写 `kebab-case` ASCII。文件名描述内容，不以模型、轮次、`final` 或阶段代号代替语义。

### 代码—文档差异

差异先分类：文档陈旧、代码缺陷、待裁决或未验证。确认的代码缺陷必须在最接近的活文档说明当前限制，并从 roadmap 提供唯一待改进入口；不能为了同步而把实现缺陷改写成合理契约。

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

`check:docs` 只检查一件事：**被跟踪的**仓内 Markdown，其链接和锚点必须解析得到。「被跟踪的」是承重的——`refs/` 下是从二进制里抽出来的第三方文档，它们指向自己包内没被一起抽出来的文件，算进来会让这道门恒定长红，而长红的门等于没有门。它不约束目录深度、文件命名或入口措辞：那些规则要么把权威文件名写死进脚本，要么用词表冒充语义判定，于是认真写的文档因为没用某个词被判红，塞满关键词的空文档照样通过。

`check:prose-wrap` 检查句内硬换行，人工裁决落在唯一一份 ledger `exp/prose-wrap/residuals.json`。

两道门都不判断技术事实是否成立，也不判断一份文档是否仍然作数。那需要拿文档去对代码，或者交给未卷入的评审者。
