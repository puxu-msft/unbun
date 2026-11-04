# 平台支持与 Production Write Gate

| 属性 | 值 |
|---|---|
| 本文回答 | 各平台分别证明了什么，哪些 target mutation 被允许 |
| 权威范围 | `contract/vectors/platform-writes-v1.json` 的当前能力投影 |
| 不负责 | Store wire 细节、feature 站点文法、未来承诺 |
| 最近核对 | 2026-11-04 |
| 核对依据 | 平台 vector、双侧 platform gate、contract tests |

## 静态工具链与 write gate 是两件事

本文全篇讲的是**补丁管理器的 production write gate**，即什么情况下允许修改一个 target binary。它与静态工具链的容器格式支持无关，两者不可互相推导。

通用 Bun SFX 静态命令（`extract`、`assets`、`split`、`layout`、`diff`、`rebuild`）读取 ELF、PE32+ 和 Mach-O 三种容器格式，在任意宿主平台上都只读取目标文件、不执行它，因此不受本文的 gate 管理。在 Linux 上解析一个 Windows `claude.exe` 是纯读取操作，与「是否允许在 Windows 上写入 target」是完全不同的断言。

反过来同样成立：静态工具链能读某个格式，**不构成**该平台 write gate 可以放开的证据。下表的 Windows 与 macOS 状态不因容器解析能力而改变。

## Gate 聚合规则

Production write 只有在以下证据全部成立时启用：

1. Format exact replay proven。
2. Shared store transaction proven。
3. Runtime execution oracle proven。
4. Source-exec dependency evidence resolved。
5. Production write implementation exists。

Gate fail closed，并在取 lock、建 baseline 或写 target 之前执行。作用域只包括 patch/revert transaction 与 snapshot restore；snapshot save/rm、lock inspect/cleanup 和 baseline publication 等 store-only 操作不修改 target，不受该 gate 管理。

## 当前矩阵

| 平台 | Format | Store/transaction | Runtime | Production write gate |
|---|---|---|---|---|
| Linux | Synthetic ELF-like cross replay proven | JS + Python proven | 旧 Bun：agent-model temporary Claude copy proven，source-exec necessity not proven；Bun v1.4.4（Claude 2.1.318）：tag 翻转无效、记录级 source-exec 使源码改动生效，temporary copy proven | `enabled`，仅临时副本或具备 matching clean baseline 的目标 |
| Windows | Synthetic PE32+ structure/replay proven | 实现存在，平台 runtime 未验证 | Real Windows runtime not run | `disabled-pending-runtime` |
| macOS | Thin Mach-O parser 和 synthetic signature normalization proven；真实 codesign equivalence not proven | 实现存在，平台 runtime 未验证 | Real macOS runtime not run | `disabled-not-proven` |

“代码存在”与“平台启用”是不同断言。Windows/macOS 不能因为合成格式测试通过就开放真实写入，也不能因为静态工具链可以读取该平台的容器格式就开放真实写入。

## Linux 边界

Linux 的公开 CLI 互操作、shared baseline、snapshot、lock、fault injection 和 temporary-copy runtime oracle 已通过。启用仍不表示可以从任何当前 binary 建 baseline：不可逆 channels patched 且 matching clean baseline 缺失时，写路径返回 `channels_patched_no_baseline`。

Live target 只读状态是 target-specific，不应永久写成某个版本号的全局产品事实；运行 `status` 获取本机当前状态。

## Windows 完成条件

在真实 Windows 主机上验证：

- 两套公开 CLI 交替建立和消费 baseline／snapshot／lock。
- Real Claude temporary copy runtime oracle。
- Binary-in-use replacement 与 quarantine。
- Revert all 逐字节恢复。
- Windows canonical path 和实际文件系统行为。

完成前 gate 保持禁用。

## macOS 完成条件

在真实 macOS 主机上验证：

- `codesign --remove-signature` 和 ad-hoc signing 的归一化等价。
- Patch、revert 和 snapshot restore。
- Codesign failure rollback。
- 两套实现交替消费同一 baseline。
- Runtime oracle 和可执行后验。

Synthetic Mach-O fixture 不足以替代上述证据。

## Source-Exec 依赖证据

Linux Claude temporary-copy oracle 曾证明 `agent-model` 保留全部 `@bytecode` marker 时仍然生效，因此当时判定它无 `source-exec` 依赖。那是旧 Bun 的行为：改源码会让 bytecode 失效、自然回落到源码。

Bun v1.4.4（Claude 2.1.318）把每个模块源码的 hash 预算进表，改源码不再使 bytecode 失效。2026-11-04 的临时副本 oracle 证实：只改源码或再翻转全部 tag，入口与 chunk 里的改动都不执行；source-exec semantics v2 把模块记录的 bytecode length 置 0 后两处都执行。所以在当前 build 上任何源码级 feature 都需要 source-exec，`channels -> source-exec` 是必要的，而静态依赖图里 `agent-model`、`session-gc`、`draft-retention` 的「无依赖」不再成立，见 [`bun-1-4-source-dependency`](roadmap.md#bun-1-4-source-dependency)。复现脚本见 [`exp/source-exec-runtime/`](../exp/source-exec-runtime/README.md)。

跨平台记录中的“refuted-on-linux-claude”只指证据来源，不表示对应平台 runtime 已经运行。

## 验证

```bash
bun test test/contract/platform-gates.test.mjs test/patch/platform-gate.test.mjs
uv run --directory python/cc-patch pytest -q tests/test_platform_gate.py
```

这些命令使用合成 fixture 和只读 contract，不执行 live Claude binary。

## 待改进事项

平台与 feature 证据使用路线图稳定 ID：

- [`platform-windows-runtime`](roadmap.md#platform-windows-runtime)：Windows 真实 runtime 与 binary-in-use 写路径。
- [`platform-macos-codesign`](roadmap.md#platform-macos-codesign)：macOS 真实 codesign equivalence。
- [`channels-source-exec-dependency`](roadmap.md#channels-source-exec-dependency)：channels 对 source-exec 必要性的行为 oracle。
- [`real-size-alternating-smoke`](roadmap.md#real-size-alternating-smoke)：真实大小 clean build 上的完整双实现交替 smoke。

Platform gate 只能由对应 acceptance oracle 升级，不能因代码已实现或合成格式测试通过而放行。

## 相关文档

- [Patch manager](patch-manager.md)
- [Shared store](shared-store.md)
- [Contract 资产](contracts.md)
