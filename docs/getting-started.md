# 安装与快速开始

| 属性 | 值 |
|---|---|
| 本文回答 | 如何安装依赖、运行两套入口并设置 shared store override |
| 权威范围 | 用户可执行的环境与启动步骤 |
| 不负责 | Shared store 默认路径算法和 wire semantics、feature 行为、平台证明 |
| 最近核对 | 2026-08-06 |

## 仓库内运行

```bash
cd /path/to/unbun
bun install --frozen-lockfile
bun cli.mjs --help
bun cli.mjs cc --help
uv sync --directory python/cc-patch
uv run --directory python/cc-patch ccpatch --help
```

要求 Bun 1.3.14+、Python 3.11+ 和 uv。JavaScript 与 Python 是两套完整实现；安装其中一套不会把另一套变成运行时 sidecar。

## 安装 JavaScript 入口

```bash
bun link
command -v unbun
unbun --help
unbun cc --help
```

卸载链接：

```bash
bun unlink unbun
```

## 安装 Python 入口

```bash
uv tool install --editable /path/to/unbun/python/cc-patch
command -v ccpatch
ccpatch --help
```

卸载：

```bash
uv tool uninstall cc-patch
```

## Shared Store 配置入口

两套实现默认解析同一个平台数据目录。要使用受控或临时 store，设置已经展开的绝对路径：

```bash
export UNBUN_CC_STORE="$HOME/.local/share/unbun/cc-patch"
bun cli.mjs cc store root
uv run --directory python/cc-patch ccpatch store root
```

工具不展开值中的 `~`、`$VAR` 或 `%VAR%`。默认 root优先级、canonical path、target identity、baseline、snapshot 和 lock 的规范定义见 [Shared Store v1](shared-store.md#配置与-store-root)；本文只提供设置命令和结果验证入口。

## 只读状态

```bash
bun cli.mjs cc status --json
uv run --directory python/cc-patch ccpatch --check --json
```

Status 和 profile 不执行目标二进制，也不写 target。裸非 TTY 调用只读。修改 target 必须显式调用 patch、revert 或 snapshot restore，并受平台 gate、matching baseline、lock 和 transaction 约束。

## 通用 SFX 快速开始

```bash
bun cli.mjs extract /path/to/bun-sfx refs/example
bun cli.mjs assets /path/to/bun-sfx refs/example-assets
bun cli.mjs split refs/example/app.js refs/example-split
bun cli.mjs layout /path/to/bun-sfx refs/example-layout
```

这些命令静态读取输入，不执行目标二进制。`rebuild` 会调用 Bun 构建器生成新 SFX，但不执行输入目标。

应用源码在 `refs/example/js-modules/`，`index.json` 是它的清单。若目标是代码分割形态的 SFX（claude 2.1.247 起就是），`app.js` 只是入口 shim，第三行的 `split` 会拒绝执行并提示改读 `js-modules/` —— 两种形态的分工见 [CLI 参考](cli-reference.md)。

注意 `split` 不指定 outdir 时默认落到 `<产物根>/claude-code-<version>/modules/`（产物根默认是仓库内 `refs/`，可用 `UNBUN_REFS_ROOT` 改到别处，见 [CLI 参考](cli-reference.md)），与 `extract` 的 `js-modules/` 是两个不同的产物目录，各自的 `index.json` schema 也不同（`diff` 只吃 split 那一种）。

## 平台状态

Linux production write 只在临时副本或 matching clean baseline 的目标上启用。Windows 和 macOS 当前 gate 保持禁用，完成条件见 [平台支持](platform-support.md)。代码存在不等于平台已获启用证据。

## 开发验证

```bash
bun test
uv run --directory python/cc-patch pytest -q
bun run check:prose-wrap
bun run check:docs
```

完整测试层次和真实 binary 执行边界见 [测试与验收](testing.md)。

## 相关文档

- [CLI 参考](cli-reference.md)
- [Shared store](shared-store.md)
- [平台支持](platform-support.md)
- [文档索引](README.md)
