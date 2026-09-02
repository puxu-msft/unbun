# unbun 当前架构

| 属性 | 值 |
|---|---|
| 本文回答 | 系统由哪些子系统组成，它们在哪里，如何交换数据 |
| 权威范围 | 当前代码的 system／container 视图 |
| 不负责 | Bun 字节布局细节、shared store wire format、历史设计过程 |
| 最近核对 | 2026-08-06 |
| 核对依据 | `cli.mjs`、`lib/`、`python/cc-patch/`、`contract/`、`test/interop/` |

## 系统边界

unbun 包含三个并列子系统：

1. **通用 Bun SFX 静态工具**：`extract`、`assets`、`split`、`layout`、`diff` 和 `rebuild`。静态命令只读取目标文件，不执行目标二进制，并接受三种容器格式（ELF、PE32+、Mach-O）。
2. **Claude Code 只读运行时内省**：`cc run`、`cc introspect` 和 `cc patch-loader-hook`。它们复制目标、对副本打等长 loader-hook 桩并运行副本；live binary 保持只读。
3. **Claude Code 双实现补丁管理器**：JavaScript/Bun 的 `unbun cc` 与 Python 的 `ccpatch`。两套实现各自实现 feature、probe、store、transaction、CLI 和 TUI，只通过共享 contract 与磁盘 store 互操作。

## 顶层组件

| 组件 | 位置 | 职责 |
|---|---|---|
| CLI 分发 | `cli.mjs` | 路由通用命令和 `cc` 命名空间 |
| 容器／raw reader | `lib/containers/`、`lib/bun-binary.mjs`、`lib/io/`、`lib/patch/io/` | 提供按需字节读取，以及 ELF／PE32+／Mach-O 的 section 与归一化角色 |
| Bun module graph | `lib/module-graph.mjs` | 定位 trailer、解码 blob 记录并自证边界 |
| 静态工具 | `lib/extract.mjs`、`lib/split.mjs`、`lib/layout.mjs`、`lib/diff.mjs` | 生成 app、模块、布局和结构 diff |
| JS patch manager | `lib/patch/` | JavaScript feature、store、transaction、CLI、Ink TUI |
| Python patch manager | `python/cc-patch/src/cc_patch/` | Python feature、store、transaction、CLI、Textual TUI |
| 语言中立 contract | `contract/` | Schemas、vectors、golden 和平台矩阵 |
| 跨实现测试 | `test/interop/`、`test/pty/` | 公开 CLI、store、fault、runtime 和 TUI 互操作 |

## 通用 SFX 数据流

```mermaid
flowchart TD
  binary["Bun SFX binary<br/>ELF / PE32+ / Mach-O"] --> reader["raw reader + container parser"]
  reader --> graph["StandaloneModuleGraph decoder"]
  graph --> extract["extract all JS blobs"]
  graph --> assets["extract non-entry blobs"]
  extract --> jsmodules["js-modules/ + index.json (kind: js-blobs)"]
  extract --> beautify["esbuild beautify"]
  extract --> split["Acorn module split (monolithic only)"]
  reader --> layout["layout accounting"]
  graph --> layout
  split --> index["modules/ + index.json (kind: split-ast)"]
  index --> diff["structural diff"]
```

`split.mjs` 消费已经提取的 app 源，不静态依赖 `extract.mjs`；`cli.mjs` 负责编排二进制输入的完整数据流。

格式知识分两层且互不越界：容器层（`lib/containers/`）只回答「具名字节区间在哪」，不认识 trailer、`Offsets` 或 blob；Bun 格式知识只定居在 module graph 层，下游不重复解码原始记录。加入一种新容器格式因此只需触碰容器层与一张按格式索引的 profile 表。

`extract` 取的是**全部 JS 源码 blob**，不只是入口。原因是入口形态会变：代码分割形态下（claude 2.1.247 起）入口只是个约 19KB 的 ESM shim，应用源码在上千个 chunk blob 里。只取入口会成功退出并产出一份看着正常的空壳，因此这条边界必须画在「JS blob 全集」而非「入口」上。`split` 的 AST 切分只适用于单体形态，遇到代码分割入口会明确拒绝并指向 `extract`。判据与实测数据见 [CLI 参考](cli-reference.md)。

图里 `js-modules/` 与 `modules/` 是**两个不同的产物**，不是同一样东西的两种叫法：前者一条记录对应一个 module-graph blob，后者一条记录对应 bundle 内的一个 AST wrapper。两份 `index.json` 各自用 `kind` 字段自述（`js-blobs` / `split-ast`），`diff` 只消费后者、拿到前者会 fail-loud。目录刻意不同名，否则对同一个二进制的默认落点会逐字相同、互相覆盖。

## 双实现边界

JavaScript 与 Python 的内部组织可以不同，但必须对以下可观察边界一致：

- Feature 名称、metadata、依赖和状态。
- Windowed probe 与 full probe 的 state、sites、details 和 substates。
- Shared store identity、manifest、blob、snapshot 和 lock。
- Transaction 结果、错误 code、退出码和回滚后验。
- CLI JSON envelope 和 TUI 提交的最终 target feature set。
- TUI 呈现层：状态徽章、图例、列对齐和依赖失效提示。命令行风格仍允许各自不同，呈现层不允许——因为 TUI 没有二次确认模态，「看得清」属于安全面。判据在 [Patch manager](patch-manager.md#呈现层也是共同契约)。

两套实现不得 import、subprocess 调用或通过 RPC 复用对方的 feature／store／transaction 核心。`contract/` 和 frozen fixtures 是共同输入，不是某一实现的输出投影。

## 写入边界

读、执行副本和修改 live target 是三个独立能力面：

| 能力 | 是否执行目标 | 是否写 live target |
|---|---:|---:|
| 通用静态命令 | 否 | 否 |
| `cc run`／`cc introspect` | 只执行临时副本 | 否 |
| `status`／`profile`／store root／snapshot list | 否 | 否 |
| 显式 `patch`／`revert`／snapshot restore | 否 | 是，受平台 gate、baseline、lock 和 transaction 保护 |

裸非 TTY 入口只读。生产写权限只能由显式 mutating 子命令授予。

## 性能结构

Raw reader 使用 mmap 主路径和 pread 回落，避免把完整 250MB 级二进制常驻为单一 Buffer。Windowed probe 先做闭合的锚点 census，再合并小窗；无法证明 candidate 完整时回退 full detect。Windowed 与 full 的结构化结果必须逐项相同。

`split` 的主要成本是解析完整入口 bundle，而不是写文件。Acorn 仍是当前实现，因为替代 parser 的端到端 AST 物化成本或 Bun 兼容边界不满足要求：Oxc 的 eager AST 在 Bun 工具端到端比 Acorn 慢，而它的 lazy／raw transfer 在 Bun 上不可用。这是一次已评估的决定，不是待办。

## 安全与错误传播

- 外部命令使用 argv 数组，不拼 shell 字符串。
- 路径身份与写入对象都使用 canonical path。
- Baseline 在 binary 之前持久化并重新验证。
- Lock release、codesign 或 rollback 错误不能覆盖主体错误。
- 未启用平台和未知 binary variant 均 fail closed。
- Archive 代码不被 production import。

## 承重不变量

六条不变量支撑整个写入面，改动任何一条都需要重新取证：clean baseline 是恢复真相源、baseline 不进入 launcher 扫描区、不可逆 channels 无 baseline 时拒绝猜造、双实现只通过磁盘协议互操作、平台写 gate fail closed、canonical path 同时决定写入对象和 identity。

**按实现分线的复核不足以覆盖合并态。** 一个在 JavaScript 侧被修掉的 symlink blocker，曾在 Python 侧原样存活，直到合并态复核才被发现——两侧各自的复核都是绿的，因为每一侧都只看自己。因此单侧 blocker 默认要求另一侧证否，跨实现 seam 必须进入整体复核。

## 待改进事项

当前平台缺口、跨实现边界语义和写路径内存放大集中记录在 [`roadmap.md`](roadmap.md)。本文只保留架构影响摘要，不维护第二份待办清单。

## 相关文档

- [Bun SFX 格式](bun-sfx-format.md)
- [CLI 参考](cli-reference.md)
- [文档索引](README.md)
