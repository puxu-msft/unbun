# Agent Model Runtime Dependency Probe

## 当前 build（2026-11-10，Claude 2.1.318，Bun v1.4.4）

`run_current.py` 用仓库自己的 JS feature 实现（`build_variants.mjs`）构造三个临时副本，在 `exp/session-gc-runtime/sandbox.py` 的 bubblewrap 屏障内连同 mock Messages API 一起运行，观察与下文旧实验相同的两条运行时事实。

| 副本 | Agent 工具的 `model` schema | `model=gpt-5.5` 子请求到达 mock |
|---|---|---|
| clean | `string` + `enum[sonnet, opus, haiku, fable]` | 否 |
| 只打 `agent-model` | `string` + `enum[...]` | 否 |
| `source-exec` + `agent-model` | 不受限 `string` | 是 |

结论与下文旧实验相反：在当前 build 上 `agent-model` **需要** `source-exec`，依赖图已据此改为静态必需。用法：`UNBUN_CC_ALLOW_BINARY_EXECUTION=1 python3 -I exp/agent-model-runtime/run_current.py <clean-claude-binary>`，退出码 0 表示三行观测与上表一致。

## 2.1.214 冻结结果（旧 Bun）


> **已完结实验。** 结论已定居在 [`docs/patch-manager.md`](../../docs/patch-manager.md) § 依赖与目标集合 与 [`docs/platform-support.md`](../../docs/platform-support.md) § Source-Exec 依赖证据。本目录保留脚本作 provenance。

### 结论

`agent-model` **不需要** `source-exec` 依赖。在受审计的 2.1.214 build 上，只打 `agent-model` 的副本保留了全部五个 `@bytecode` marker，仍然把 Agent 工具的 `model` 声明成不受限字符串，并真的发出了 `model=gpt-5.5` 的子请求。结论为 `refuted`——被证伪的是「依赖存在」这个假设。

这个 oracle 的判别力来自它观察的是**两条独立的运行时事实**，而不是补丁后的字节：第一次出站请求里 Agent 工具的 `model` JSON schema，以及带 `model=gpt-5.5` 的子请求是否真的到达 mock。三个临时副本（clean、仅 `agent-model`、`agent-model` 加 `source__`）跑同一个隔离 localhost Messages mock，mock 发一次 `Agent(model="gpt-5.5")` 工具调用后返回 `end_turn`。它从不连接真实上游，也从不修改源二进制。

### 为什么不能直接重跑

`runtime_probe.py` 与 `test_runtime_probe.py` 把 2.1.214 的路径和 SHA 写死，而该 build 已不在本机（当前只有 2.1.247／2.1.250／2.1.251）。要复现必须先取回 SHA-256 为 `3c029136f7c81f54ed4a38e9d52e655aad536433dbbde50519c8c31bb646ad14` 的 clean 2.1.214 副本。

若要在新 build 上重新取证，改的是被测对象而不是判据：上面那两条运行时事实仍然是正确的观察点。运行需显式授权与隔离，且只对临时副本操作——边界见 [`docs/testing.md`](../../docs/testing.md) § Runtime Oracle 安全边界。
