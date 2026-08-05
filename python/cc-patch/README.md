# cc-patch Python 实现

本目录是 unbun 的 Python 第一等补丁管理器。公开入口为 `ccpatch`，裸 TTY 使用 Textual TUI。它与 JavaScript `unbun cc` 共享 contract 和 shared store，不 import、执行或 subprocess 调用对方核心。

全局设计见：

- [`../../docs/patch-manager.md`](../../docs/patch-manager.md)
- [`../../docs/cli-reference.md`](../../docs/cli-reference.md)
- [`../../docs/shared-store.md`](../../docs/shared-store.md)
- [`../../docs/platform-support.md`](../../docs/platform-support.md)

## 安装与运行

```bash
uv sync --directory python/cc-patch
uv run --directory python/cc-patch ccpatch --help
uv run --directory python/cc-patch ccpatch --check --json
```

Editable tool 安装：

```bash
uv tool install --editable /path/to/unbun/python/cc-patch
ccpatch --help
```

## Python 包边界

| 模块 | 职责 |
|---|---|
| `features/` | Feature detect/apply/reverse/substate replay |
| `probe.py` | Full/windowed probe 和状态对象 |
| `feature_set.py` | RFC 8785 roster digest |
| `store.py`、`lineage.py`、`locking.py`、`snapshots.py` | Shared store v1 |
| `orchestrate.py`、`transaction.py`、`atomicio.py` | Target transaction 和 rollback |
| `cli.py`、`report.py` | 命令和 JSON envelope |
| `tui/` | Textual view／controller |

Python 可以使用自身惯用内部结构，但公开行为和磁盘协议必须与 JavaScript 一致。

## 常用命令

```bash
ccpatch --check
ccpatch --profile
ccpatch store root
ccpatch lock inspect --binary /path/to/claude
ccpatch snapshot list --binary /path/to/claude
```

显式 `patch`、`revert` 和 snapshot restore 会修改 target；裸非 TTY 和 status/profile 只读。Feature、依赖、snapshot、错误码和平台语义以 canonical 文档为准，不在本 README 复制矩阵。

## 测试

```bash
uv run --directory python/cc-patch pytest -q
```

Focused contract：

```bash
uv run --directory python/cc-patch pytest -q tests/test_contract_consumption.py tests/test_store_contract.py tests/test_platform_gate.py
```

真实 Claude runtime oracle 不属于默认 pytest 写路径；它需要显式授权、临时副本和对应 sandbox。

## Golden

`tests/golden/` 是 shared golden 的 package-local byte-identical copy，由 contract consumption test锁定。更新 canonical golden 时必须同步复制并验证 hash，不能把私有副本当独立 expected source。
