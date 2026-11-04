# source-exec runtime oracle

本目录回答一个只能靠运行才能回答的问题：对一个临时 Claude 副本做源码级改写之后，运行时执行的是改过的源码还是原来的 bytecode。

## 做法

`run_oracle.py` 从目标二进制做三个临时副本，每个都带同样两处等长源码改动：入口模块里的 `--version` 后缀，以及某个代码分割 chunk 里的 `--help` 描述。

| 变体 | 内容 |
|---|---|
| `edit-only` | 只改源码 |
| `edit+tags` | 改源码，再把全部 `// @bun @bytecode` 翻成 `@source__`（source-exec semantics v1） |
| `edit+apply` | 改源码，再用仓库自己的 Python source-exec 实现 apply（semantics v2：模块记录的 bytecode length 置 0） |

副本在 `exp/session-gc-runtime/sandbox.py` 的 bubblewrap 屏障内运行：整个宿主只读、真实 home 被空 tmpfs 覆盖、宿主 IPC 面被遮罩。真实二进制只被读取。

```bash
UNBUN_CC_ALLOW_BINARY_EXECUTION=1 python3 -I exp/source-exec-runtime/run_oracle.py ~/.local/share/claude/versions/<version>
```

退出码 0 表示观测与期望一致：前两个变体两处改动都不可见，第三个两处都可见。

## 2026-11-04 结果（Claude 2.1.318，内嵌 Bun v1.4.4）

| 变体 | 入口改动可见 | chunk 改动可见 |
|---|---|---|
| `edit-only` | 否 | 否 |
| `edit+tags` | 否 | 否 |
| `edit+apply` | 是 | 是 |

同一结论此前已用 JavaScript 实现的 apply 复现过一次。另有两组对照只在探索时跑过、未进入脚本：只把入口那一条记录的 length 置 0 时，入口改动可见而 chunk 改动不可见，说明开关按模块生效；`--help` 文本在 bytecode payload 的常量区里也有一份，改那一份只在 bytecode 被执行时可见。

## 锚点的适用范围

两处改动的锚点是产品专属、版本专属的文本，在 2.1.318 上审计过。脚本在锚点缺失时直接退出并要求重新审计，不会退回模糊匹配。`--help` 锚点取最后一次出现，因为第一次出现在 bytecode payload 的常量区里。

格式与 feature 语义见 [Bun SFX 格式](../../docs/bun-sfx-format.md) 与 [Patch manager](../../docs/patch-manager.md)。
