# 开发与文档维护

| 属性 | 值 |
|---|---|
| 本文回答 | 如何搭建环境、运行测试、维护双实现和更新文档资产 |
| 权威范围 | 当前仓库开发流程与长期 gate |
| 不负责 | 产品 CLI 全量参考、协议字段全文、历史实施计划 |
| 最近核对 | 2026-08-06 |

## 环境

```bash
bun install --frozen-lockfile
uv sync --directory python/cc-patch
```

JavaScript/Bun 与 Python 是长期并行实现。修改共同可观察行为时，先更新独立 contract/vector，再分别实现两侧；不能直接复制一边的输出作为另一边 expected。

## TDD

每个行为变更遵循 RED→GREEN→REFACTOR：

1. 写能复现缺失行为的最小测试。
2. 运行并确认因目标行为缺失而失败。
3. 写最小实现。
4. 运行 focused tests，再运行相邻 suites。
5. 语义单元完成后提交。

错误必须显式传播或在拥有恢复策略的边界处理。不得用空 catch、默认成功、放宽断言或静默 fallback 制造绿灯。

## 测试入口

```bash
bun test
uv run --directory python/cc-patch pytest -q
bun run check:prose-wrap
bun run check:docs
```

详细测试层次和真实 binary 边界见 [测试与验收](testing.md)。

## Prose 规则

项目禁止为了列宽在句子或段落内部硬换行；编辑器负责 soft wrap。允许真实语义边界、完整句末换行、Markdown 结构、代码语法、表格和协议格式所需换行。

Prose checker 使用：

- unified/remark 定位 Markdown prose ranges。
- Acorn／Acorn JSX 定位 JavaScript comments。
- Python tokenize／AST 定位 comments 和 docstrings。
- Heredoc-aware scanner 只读观察 shell comments；Bash parser 未达到 blocking 准入条件。

Checker 只自动修复 parser 允许范围内的高置信项。不确定边界进入 residual ledger，不把作者意图伪装成纯文本可判定事实。

两条容易踩的操作顺序：

- **新文件先 `git add` 再跑 gate**。扫描范围取自 tracked file roster，未跟踪的新文件根本不被检查——提交前绿、提交后红。
- **重写已有注释文字后，别直接 `--fix`**。既有断行可能已被人工裁定为合法（intentional boundary 或 structural），改写文字会让 fingerprint 失配、退回分类器默认的 blocking，`--fix` 便会把「冒号 + 命令行」这类正确断行错误合并。正确做法是把同一段文字替换也施加到 ledger 条目上，保留原裁定。

## Residual Ledger

长期 residual 集中在一份账本：

```text
exp/prose-wrap/residuals.json
```

它是 required input，缺失即 fail loud。曾经按语言拆成三份（markdown／javascript／python-shell）并额外套一层归一化代码，那层代码本身就是账本格式漂移过的证据；合并为一份后写入方与读取方是同一个模块，不需要任何转换。

每条记录以 file、kind、previous、next 和 occurrence 形成 fingerprint，分类为 intentional boundary、structural 或 suppression。Checker 双向验证：live finding 必须有 ledger，ledger entry 必须仍在 live corpus；duplicate 和非连续 occurrence 被拒绝。

账本自身被 `exp/prose-wrap/immutable-baseline.json` 按 hash 钉住。路径重命名或账本内容合法变动时，必须在同一 staged transaction 更新三处：

1. Residual entry 内的 `file` 及文字中的文档路径。
2. `exp/prose-wrap/scope.json`。
3. `exp/prose-wrap/immutable-baseline.json` 中该账本的 hash。

只改其中一两处，会分别以 stale fingerprint 或 immutable mismatch 失败。

## 文档信息架构

文档分类、命名、archive 和 authority registry 以 [`docs/README.md`](README.md) 为唯一规范来源。新增当前事实先更新 canonical 文档；spec、plan、findings、review 等开发过程材料**不进入版本控制**，完成时把结论蒸馏到 canonical 活文档、[`roadmap.md`](roadmap.md)、可复现实验（`exp/`）与 [`history/`](history/README.md)。

普通文档维护直接更新 canonical 文档并运行长期 gates。整仓或跨 topic 的重命名、拆分／合并、authority 消歧和批量归档使用 user 级 skill `reorganizing-project-documentation`，它提供冻结输入、绑定矩阵与独立语义复核的流程。

文档与代码不一致时先分类：文档陈旧、代码缺陷、待裁决或未验证。确认代码缺陷时，文档如实写当前限制，并从 roadmap 提供待改进入口；不能把文档改成迁就实现缺陷的版本。

## 文档 Gate

```bash
bun run check:docs
bun run check:prose-wrap
```

文档迁移已结束，migration gate 连同 `check:doc-migration` 一并移除。当前 `check:docs` 只检查一件事：仓内 Markdown 链接和锚点必须解析得到（理由见 [`docs/README.md`](README.md) 的维护命令一节）。机械 gate 不能证明技术事实和语义完整性；这些由 ground-truth worksheet 和独立 reviewer 补足。

## 精确 Git 提交

共享工作树中不得使用 `git add -A`、`git add docs` 或其它宽目录 pathspec。文档迁移使用冻结 task contract：

- `stage-exact` 拥有 `git mv` 和完整 index transaction。
- `required_paths ⊆ observed_paths ⊆ allowed_paths`。
- `commit-exact` 在提交前检查 index tree 未漂移。

提交后检查 `git status --short`，确认没有 rename 半边或遗漏生成物。

## Clean Checkout

```bash
scripts/clean-checkout-gate.sh --runs 2
```

该 gate 从 committed HEAD 解 archive、安装 frozen dependencies并运行完整 JS/Python/golden 验收。它拒绝真实 Claude binary execution。工作树绿不能替代提交态验证。

## 机器资产更新

Schemas、vectors、golden、residual ledger、oracle result 和 manifests 都可能承载文档断言。更新这些资产时记录 producer、consumer、provenance、是否可再生成和验证命令。不要把一次性 result 放在 `docs/` 根级，也不要把没有 consumer 的文件当作活文档事实来源。

## 相关文档

- [文档索引与治理](README.md)
- [测试与验收](testing.md)
- [Contract 资产](contracts.md)
