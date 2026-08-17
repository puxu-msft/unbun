# 测试与验收

| 属性 | 值 |
|---|---|
| 本文回答 | 项目有哪些测试层次、每类 oracle 能证明什么、哪些测试会执行真实依赖 |
| 权威范围 | 当前测试入口和验证边界 |
| 不负责 | Feature 机制全文、某轮 pass 数快照、测试实现逐行解释 |
| 最近核对 | 2026-08-08 |
| 核对依据 | `package.json`、`python/cc-patch/pyproject.toml`、`test/`、`scripts/clean-checkout-gate.sh` |

## 测试层次

| 层次 | 主要位置 | 证明内容 |
|---|---|---|
| Unit | `test/*.test.mjs`、Python `tests/test_*.py` | Parser、feature、store、transaction、CLI model 等局部行为 |
| Fixtures | `test/fixtures/` | 即时构建的非专有 Bun SFX 和缓存边界 |
| Feature／transaction | `test/patch/` | JavaScript feature、store、transaction 和 TUI 组件 |
| Contract | `test/contract/`、Python contract consumption tests | Schemas、vectors、golden、错误和平台能力 |
| Interop | `test/interop/` | 两个公开 CLI、shared store、snapshot、lock 和 fault 双向消费 |
| PTY E2E | `test/pty/`、TUI tests | 真实 controlling terminal、screen grid、交互和恢复 |
| Runtime oracle | `test/interop/runtime-oracle.test.mjs`、`test/e2e/worktree_admission/`、`exp/*-runtime/` | 临时 Claude 副本的真实运行行为、Messages工具循环与worktree隔离护栏 |
| Clean checkout | `scripts/clean-checkout-gate.sh` | Committed HEAD 在无工作树残留环境中可复现 |

测试放在能观察目标失败模式的最低充分层。高层测试验证接线和真实边界，不重复单元断言制造覆盖数字。

## 常用命令

```bash
bun test
uv run --directory python/cc-patch pytest -q
bun run check:prose-wrap
bun run check:doc-migration
```

文档迁移关闭后，`bun run check:docs` 进入 clean-checkout 常驻 gate。

## False-Green 防线

### 独立 Expected

Golden 和 vector expected 不在日常测试中由被测实现生成。同实现 encode/decode round-trip 只能证明自洽，不能证明 wire 正确；关键路径使用另一实现、frozen bytes 或真实 runtime 行为交叉验证。

### Positive Control

否定式断言先证明 pattern、fixture 或屏幕 oracle 能命中已知坏样本。Known-bad corpus 继续执行归档的一代实现；PTY harness 有真实 overflow positive control；windowed/full parity 的测试先证明 sites 非空。

### 失败归因

聚合非零退出不证明目标断言生效。测试应断言具体 code、rule ID、失败项或 screen element；mutation 必须让目标用例因同一原因变红。

### 站点种类补集

聚合的 `sites > 0` 与 `state` 都挡不住「某一类 best-effort 站点静默消失」。`channels:cap-strip` 就是这样在 2.1.222 起的每个真机 build 上失配却无人发现：站点判为 absent，detect 仍报 clean，apply 少打一处却报成功，而两侧常量逐字相同使 differential 同步失明。跨版本 gate 因此改为按**站点种类**对最新已装 build 做补集断言：每个已声明 site kind 都必须被观测到。老 build 缺一个后来才出现的站点是合法的，而最新 build 缺一个已声明站点只有两种解释——文法漂移，或上游删了该路径，两者都必须由人重新取证。

### 扫描器的假成功

「反例都变成 unsupported 了」只证明它们被拒，不证明扫描器算对了闭合位置——通用扫描器的危险模式是**假成功**，而 fail-closed 分支只挡得住它知道自己失败的那一半。`channels:cap-strip` 的用例因此分两层：一层断言真实闭合位置与被守卫的语句（嵌套调用夹具先机械证明条件里确有嵌套括号），一层用一组**由独立复核提供**的合法反例（正则字符类、单引号串、模板串、转义、非 ASCII）断言拒绝且**字节未被改动**。反例语料由复核而非实现者提供，是因为作者与被检文本共享同一份盲区。

### 诊断信号要活在它要影响的那条路径上

不产生站点的信号（`channels_cap_strip_unparsable`）无法靠站点视图传播。JS 候选窗曾从聚合后的对外站点视图生成，一个离其余站点足够远的 malformed 锚点因此被整体投影掉——full detect 报 unsupported，生产探测报 clean，且与 Python 分歧。用例把 malformed 锚点放到超过候选半径之外，再断言生产探测逐项等于 full detect；断言前先机械确认 full detect 真的报了 unsupported，否则两个 clean 相等也会通过。

### Clean Checkout

本机绿可能依赖未提交源码、ignored fixture 或 node_modules 残留。Clean gate 从 committed HEAD 解 archive、安装 frozen dependencies、运行完整 JS/Python suite 和 golden 校验。它拒绝 `UNBUN_CC_ALLOW_BINARY_EXECUTION=1`，不会把真实 binary execution 混入常规验收。

## Windowed Probe Oracle

Windowed 与 full probe 必须逐项比较：

- State。
- Site count 和 identity。
- Detail codes。
- 完整 substates，包括 offset、length、state 和 essential。

若 candidate discovery 不完整，生产路径可回退 full detect；测试仍要直接观察 windowed 路径，防止回退吞掉机制失效信号。

## 双实现 Interop

Interop 必须经过公开进程边界，不直接调用另一语言内部函数。关键场景交换 JS/Python 角色后再跑一遍。Store tree 比较包含 manifest、blob 相对路径、size 和 hash，不只比较最终 feature state。

Normalization 仅去除时间、临时根、PID、hostname 和 implementation label 等无关值。State、sites、details、hash、error code、exit 和 boundary identity 不得被归一化掉。

## TUI 与 PTY

组件测试覆盖 model/controller；PTY 测试分配真实 controlling terminal，并用 pyte 解释 ANSI 为屏幕网格。验证 filter、selection、disabled、async progress、reprobe、resize、右缘可见性和 termios 恢复。只检查输出 bytes 不能证明最终屏幕。

## Runtime Oracle 安全边界

常规 `bun test` 不执行真实 Claude binary。Runtime oracle 只有在显式 `UNBUN_CC_ALLOW_BINARY_EXECUTION=1` 时运行，并且目标必须是临时副本。

Worktree admission的deterministic E2E使用真实Claude subprocess与programmable mock upstream：先进入Git登记的linked worktree，再执行工具调用并核`tool_use.id`／`tool_result.tool_use_id`、filesystem marker、cwd与Git状态。Git护栏用例还提供同进程正负对照：clean guard拒绝`git -C`、`--git-dir`与`--work-tree`显式目标；patched guard允许这些形式，但仍拒绝`cd <shared-checkout> && git ...`，从而证明补丁只关闭explicit-target终审而没有关闭shell chdir护栏。

Session retention oracle 还要求 bubblewrap 屏障：

- 整个宿主文件系统只读。
- 真实 home 被空 tmpfs 覆盖。
- `/run`、`/tmp`、`/mnt`、`/dev/shm` 的宿主 IPC 面被遮罩。
- PID、net、IPC 等 namespace 隔离，capabilities 清空。
- 唯一可写目录是受控 temporary root。
- 不继承可写 file descriptor。
- 正控枚举整个沙箱的 Unix sockets 并要求为 0。

Bubblewrap 不可用时应大声跳过，不能降级为环境变量隔离。

## Session Retention Oracle

Clean 正控必须真实触发 sweep 并删除受控旧 fixture。Patched 侧必须触发同一 sweep但保留对象；reverted 侧恢复 clean 行为。Clean 未触发或未删除时结果为 inconclusive。详细机制见 [Session retention](session-retention.md) 和 [隔离 harness](../exp/session-gc-runtime/README.md)。

## 文档 Gate

- Source manifest 绑定迁移前 committed bytes、H2 ranges 和 section hashes。
- Long-term docs gate 检查 links、navigation、archive complement、命名和局部入口。
- Migration gate 检查 source/disposition、机器资产和开放事项补集。
- Prose gate 使用 parser ranges 和 `scripts/prose-wrap-residuals/` 中三份 required ledgers，不把作者意图伪装成机械可判定事实；缺任一 ledger、出现 unledgered finding、stale fingerprint 或 immutable mismatch 都失败。
- 文档路径迁移必须在同一 index transaction 更新 residual 内路径、scope、tracked roster 和 immutable baseline；四面任一漏接都由 mutation 拒绝。
- Section-to-target 语义保全由独立 reviewer 全量复核，不由 checker 自证。

## 首轮系统评审沉淀

分层评审查出两类测试全绿仍会隐藏的接缝：本机未跟踪 golden 让 clean clone 缺输入，以及同源双实现共同焊死 minified 名时 differential 仍一致。项目因此把 clean checkout、跨版本异源语料、known-bad positive controls 和 merged-state review 作为互补 oracle，而不是把“测试数量多”当完成证明。

评审还确认修复自身必须复核：旧 gate 被更强机制替换时，曾静默丢失整个 DELETE 维度；因此收口既检查待办完成度，也独立复核系统状态和本轮新代码。

## 待改进事项

平台 runtime、真实大小交替 smoke、channels dependency、边界输入 differential 和 experimental PTY flake 统一见 [`roadmap.md`](roadmap.md)。测试发现新的沉默失效时，应先构造能打响的负样本，再决定是否建立长期 gate。
