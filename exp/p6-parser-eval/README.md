# P6 spike — 换掉 acorn？结论：**保 acorn**

> **已完结 spike，测量已冻结。** 当前解析架构见 [`docs/architecture.md`](../../docs/architecture.md) § 性能结构。本文保留的是**为什么不换**，以及将来若要再评估必须先处理的两条风险。

## 结论与理由

`split` 的绝对主导耗时是用 acorn 全解析入口 app 源。本 spike 评估过 `Bun.Transpiler`、`oxc-parser`、`@swc/core`，**没有可行候选更快**。

真正的理由不是「纯 JS 永胜 Rust」，而是两条对本工具的硬约束：

1. **oxc 的默认（eager）路端到端更慢。** Rust 解析本身确实快，但访问 `.program` 会一次性 eager 反序列化整棵 ESTree——数百万个深层 module body 节点，而 `split` **从不消费 module body**，只要顶层骨架。物化成本全部白付。
2. **唯一能绕开它的 lazy／raw-transfer 剪枝路在 Bun 上不可用。** `rawTransferSupported()` 返回 false，相关入口一调即抛：该特性不支持「其它运行时」，而 Bun 正属此列。unbun 是 Bun 工具，这条路对它是死的。

## 未采纳选项及原因

| 候选 | 为什么不采纳 |
|---|---|
| `Bun.Transpiler.scan` | **能力不足**。只吐 imports/exports，拿不到顶层 var-decl 结构与字节区间，切不出模块 |
| `oxc-parser`（默认 eager 路） | **正确但更慢**。AST 与 acorn 逐模块字节完全一致、切出的模块能被 acorn 独立重解析，但端到端超过 acorn，换了会让 `split` 更慢 |
| `oxc-parser`（lazy／raw-transfer 路） | **双重不可行**。在 Bun 上直接抛错；即便在 node 上可用，它暴露的是 oxc **native** 而非 ESTree 形状（`params.type === 'FormalParameters'` 不是数组，首参在 `.items[0].pattern.name`），采用等于把 `split` 整个识别层按另一套 schema 重写 |
| `@swc/core` | **不可行**。19MB 量级文件上 Rust 端 panic，且返回全量 serde-JSON AST，物化更重 |

`split` 需要解析器给出四项：定位外层 `(function(exports,…){…})` IIFE、遍历其 body 顶层 `var X=helper(…)` var-decl、按 helper 签名与 callback arity 识别两族 helper、拿每个 declarator 的 `[start,end]` 字节区间。任何候选先过这四项再谈速度。

## 若将来仍想换，先处理这两条

- **oxc 字节偏移的 UTF-16 语义从未被真正检验。** 当时的输入零非 ASCII 字节（`byteLen == strLen`），所以「oxc 偏移等于 acorn 的 UTF-16 码元偏移」在那份输入上是**平凡成立**，根本没有区分 UTF-8 与 UTF-16。`split.mjs` 的 `app.slice(start, end)` 是 UTF-16 码元语义——换之前必须先用合成的非 ASCII 输入显式验证。
- **acorn 在测试里还兼任独立重解析 oracle**（`split.test.mjs`、`cli-split.test.mjs`、`double-magic.test.mjs`、`module-graph.test.mjs`）。即便 `split` 换了解析器，这些 oracle 也要保留一个**不同**的解析器，否则自洽就替代了独立验证。

## 关于重跑

`dump-app.mjs` 与 `eval.mjs` 保留在本目录，但**当前不可复现**：原基准输入是 2.1.205 的单体形态入口，而 2.1.247 起入口是约 19KB 的代码分割 shim，`eval.mjs` 会在「没有外层 IIFE」处直接结束。要重跑必须先提供一份冻结的单体形态 app——这与 [`split-monolithic-coverage-cliff`](../../docs/roadmap.md#split-monolithic-coverage-cliff) 缺的是同一份语料。

要跑 oxc 对比数字时**别在本目录直接 `bun add oxc-parser`**：结论是不换，项目 deps 故意保持无 oxc。在隔离临时目录装了再跑。
