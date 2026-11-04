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

已知限制：`--fix` 目前会把「一行代码尾随的 `//` 注释」与「下一物理行开始的独立 `//` 注释」当成同一个断行合并，并删掉第二个注释标记。稳定入口是 [`prose-wrap-inline-comment-merge`](roadmap.md#prose-wrap-inline-comment-merge)；在它关闭之前，`--fix` 的结果需要人工过目，`--check` 的发现不受影响。

两条容易踩的操作顺序：

- **新文件先 `git add` 再跑 gate**。扫描范围取自 tracked file roster，未跟踪的新文件根本不被检查。两条名册路径的转红时点不同：本仓工作树里名册来自 `git ls-files`（读索引），`git add` 之后就会被检查到；clean-checkout 闸门里名册来自 `git ls-tree -r --name-only HEAD`，要到提交后才转红。
- **重写已有注释文字后，别直接 `--fix`**。既有断行可能已被人工裁定为合法（intentional boundary 或 structural），改写文字会让 fingerprint 失配、退回分类器默认的 blocking，`--fix` 便会把「冒号 + 命令行」这类正确断行错误合并。正确做法是把同一段文字替换也施加到 ledger 条目上，保留原裁定。

## Residual Ledger

长期 residual 只有一份 required input：`exp/prose-wrap/residuals.json`。缺失即 fail loud。它曾按语言拆成三份（markdown／javascript／python-shell）并额外套一层归一化代码，那层代码本身就是账本格式漂移过的证据；合并为一份后写入方与读取方是同一个模块，不需要任何转换。

每条记录以 file、kind、previous、next 和 occurrence 形成 fingerprint，分类为 intentional boundary、structural 或 suppression。Checker 双向验证：live finding 必须有 ledger，ledger entry 必须仍在 live corpus；duplicate 和非连续 occurrence 被拒绝。

同域的另外两份资产是 checker 的输入而不是 residual 账本：`exp/prose-wrap/scope.json` 划定受检语料，`exp/prose-wrap/immutable-baseline.json` 冻结不可变数据文件——账本自身也在其中，按 hash 钉住。

受检文件名册**不是维护物**，因此不在这个列表里：它由抽取方在抽取时用 `git ls-tree -r --name-only HEAD` 现算，经 `UNBUN_PROSE_TRACKED_FILES` 传给 checker（见 `scripts/clean-checkout-gate.sh`），用完即弃；本仓工作树里退回 `git ls-files`。两者都拿不到时大声失败，绝不退回遍历文件系统——遍历会把 `.gitignore` 掉的构建产物算进受保护集合，而一个安静给出错误文件集合的检查器比没有检查器更糟。

路径重命名或账本内容合法变动时，必须在同一 staged transaction 更新三处：

1. Residual entry 内的 `file` 及正文中的文档路径。
2. `exp/prose-wrap/scope.json`。
3. `exp/prose-wrap/immutable-baseline.json` 中该账本的 hash。

只改其中一两处，会分别以 stale fingerprint 或 immutable mismatch 失败。

## 文档信息架构

文档分类、命名和 authority registry 以 [`docs/README.md`](README.md) 为唯一规范来源。新增当前事实直接更新对应 canonical 活文档；spec、plan、kickoff、评审轮次、处置账和实施记录不进入版本控制，它们的结论在完成时蒸馏进活文档、roadmap、测试与 `exp/`。

文档与代码不一致时先分类：文档陈旧、代码缺陷、待裁决或未验证。确认代码缺陷时，文档如实写当前限制，并从 roadmap 提供待改进入口；不能把文档改成迁就实现缺陷的版本。

## 文档 Gate

```bash
bun run check:docs
bun run check:prose-wrap
```

`check:docs` 只检查仓内 Markdown 链接与锚点可解析，`check:prose-wrap` 只检查句内硬换行。两者都不判断技术事实是否成立，也不判断一份文档是否仍然作数——那需要拿文档去对代码，或者交给未卷入的评审者。两道门的职责边界与它们退役了什么，权威在 [`docs/README.md` § 维护命令](README.md#维护命令)。

## 精确 Git 提交

**提交边界由语义决定，不以测试是否通过作为边界依据。** 这条否定句是判别力所在：在「语义单元已完成但测试是红的」这个分歧场景里，它要求你照样提交，而不是为了凑一次绿把边界挪走。不要为了让某套检查通过而拆分、合并、推迟或重排提交；一棵碰巧是绿的树不构成权威的阶段边界。仓库历史应当以产品演进为单位，而不是被 CI 塑形。

共享工作树中不得使用 `git add -A`、`git add docs` 或其它宽目录 pathspec——同一棵树上可能有同伴未提交的改动，宽 pathspec 会把它们卷进你的提交。逐路径 `git add <file>`，提交后检查 `git status --short`，确认没有 rename 半边或遗漏生成物。

## Clean Checkout

```bash
scripts/clean-checkout-gate.sh --runs 2
```

该 gate 从 committed HEAD 解 archive、安装 frozen dependencies并运行完整 JS/Python/golden 验收。它拒绝真实 Claude binary execution。工作树绿不能替代提交态验证。

`--runs 2` 连跑两轮是有判别力的：闸门跑第一轮时会在副本里留下 `__pycache__/`、`.pytest_cache/` 和日志，第二轮若把这些自己拉出来的产物算进被检对象，就会报出一个根本不存在的缺陷。闸门必须只检查它抽取的那个 revision，不检查自己的运行残留。

同一条经验的一般形式：**只在闸门里执行的回退分支等于没有测试覆盖**。受检文件名册曾有一条「没有 `.git` 就遍历文件系统」的回退，它在本仓永远不执行，只在闸门的副本里显形——于是唯一使用它的地方，恰恰是唯一没人测过它的地方。这类分支要么删掉、要么由闸门端到端真的跑到，不能两者都不做。

## 入库约束

**Claude 专有财产的衍生物不入库**，只提交分析与原创脚本。提取出的 app 源码、内嵌资产、真机 bundle 与从二进制抽出的第三方文档都属于衍生物；它们落在 `refs/`、`dumped/` 等被 `.gitignore` 的目录里，不进版本控制。

这条约束是全仓有效的，不限于 `archive/`。它也是 `split-monolithic-coverage-cliff` 迟迟无法留下真机 fixture 的原因——那条路线要先解决许可问题，不能靠「反正 gitignore 了」绕过。

合成 fixture 是另一回事：`contract/golden/` 与各 `tests/golden/` 下的小体积合成产物由生成器脚本产出、由 manifest 与 `SHA256SUMS` 钉住，是受版本控制的契约输入。

## 机器资产更新

Schemas、vectors、golden、residual ledger、oracle result 和 manifests 都可能承载文档断言。更新这些资产时记录 producer、consumer、provenance、是否可再生成和验证命令。不要把一次性 result 放在 `docs/` 根级，也不要把没有 consumer 的文件当作活文档事实来源。

## 相关文档

- [文档索引与治理](README.md)
- [测试与验收](testing.md)
- [Contract 资产](contracts.md)
