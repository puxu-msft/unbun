# archive — 前身探索与第一代实现

> **ARCHIVED.** 本目录保存 `unbun` 成型之前的探索脚本，以及第一代补丁器实现。它们**不是可运行的生产入口**，production 代码不得 import 本目录。当前事实从 [`docs/README.md`](../docs/README.md) 进入。

保留它们的理由只有两条：一条是 known-bad positive control 需要真的能执行旧实现（否则「新测试能击败旧缺陷」无从证明），另一条是这些脚本记录了当前工具的能力从哪里来。探索过程本身——各版本的尺寸、启动耗时、hexdump、以及被实测证伪的旧结构模型——不在这里保留；结论已经定居在活文档里。

## 目录内容

| 路径 | 是什么 | 当前状态 |
|---|---|---|
| `generation-one-patch/` | 第一代 JavaScript 补丁器 | **仍被消费**：`test/contract/vector-integrity.test.mjs` 的 known-bad 断言实际 import 它。详见该目录 README |
| `claude-shim/` | 从外置资源运行 claude 的 thin-loader PoC | 已完结，勿运行 |
| `extract-bundle.mjs`、`dump-embedded-resources.cjs`、`analyze-binary-layout.mjs`、`patch-loader-hook.mjs` | 各能力的最初一次性脚本 | 已被 `lib/` + `cli.mjs` 的版本无关实现取代 |
| `poc-bun-require-external.mjs`、`exp-bytecode-source-protection.sh`、`pty-probe.py`、`cc-ext.example.cjs` | 单点验证脚本 | 已完结 |
| `unbun-history-rewrite-backup/` | 全史策展**之前**的完整开发流水 bundle，未纳入版本控制 | **唯一副本**。删掉之后，策展前的每一轮规格、评审与修复就再也取不回来了 |
| `doc-cleanup-backup-20260831/` | 2026-08-31 文档整理时删掉的 `docs/cc-patch/`（11 份 spec/plan），未纳入版本控制 | **唯一副本**。该目录从未入库，git 里取不回。其中仍为真的知识已在删除前蒸馏进活文档，所以丢了不影响当前事实，只丢 provenance |

## 从这里迁走的结论

- Bun SFX 的真实字节布局，以及「尾部 48 字节是 ELF section header table 而非 Bun footer」这一订正 → [`docs/bun-sfx-format.md`](../docs/bun-sfx-format.md)
- 等长 loader-hook 注入、临时副本执行边界 → [`docs/architecture.md`](../docs/architecture.md)、[`docs/cli-reference.md`](../docs/cli-reference.md)
- `--bytecode` 不保护源码、源码不可剥离（JSC 惰性编译，嵌套函数体首次调用时才从源码解析）→ [`docs/bun-sfx-format.md`](../docs/bun-sfx-format.md#源码与字节码标记)，那里也解释了 `source-exec` feature 为什么必须存在
- 第一代实现的四条已冻结缺陷 → `contract/vectors/known-bad-v1/`

## 入库约束

Claude 专有财产的衍生物**不入库**，只提交分析与原创脚本。

> 这条约束的来源尚未核实：它写在本目录最初的归档说明里，当前仓库的状态与它一致，但「一致」只证明现状，不证明它仍是有效约束。在项目 owner 确认之前，按它执行是安全的一侧。
