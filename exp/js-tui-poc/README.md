# JavaScript TUI PTY PoC

本实验验证 Ink + React 在 Bun 下能否承载补丁管理器所需的持续式 TUI。当前生产设计见 [`../../docs/patch-manager.md`](../../docs/patch-manager.md)，测试方法见 [`../../docs/testing.md`](../../docs/testing.md)，技术选择历史见 dual patch manager agents archive。

## 证明内容

- Raw mode、focus 和按键输入。
- Path／feature filter。
- `space`、可见项批量 `a` 和 unsupported disabled。
- 异步 apply、完成后 reprobe 和再次提交。
- 80／100／120 列 resize。
- Screen-grid 右缘 oracle 和 termios 恢复。

测试使用 Python `pty` 创建 controlling terminal，用 pyte 解释 ANSI 为屏幕网格，不以组件 snapshot 或字节包含关系替代最终屏幕。

## 运行

```bash
bun install --cwd exp/js-tui-poc --frozen-lockfile
bun test exp/js-tui-poc/pty.test.mjs --timeout 30000
uv run --with pyte==0.8.2 python exp/js-tui-poc/tests/test_pty.py
```

该 PoC 目录的测试会被顶层 `bun test` 发现。历史上 `Ink real PTY proof` 在全量并发下出现过 flake，当前跟踪项为 [`experimental-pty-flake`](../../docs/roadmap.md#experimental-pty-flake)。不要用单次全量绿替代重复时序证据，也不要只增加 timeout 隐藏根因。

## 不证明什么

- PoC 的内存 action 不证明 production transaction、store、lock 或 dependency closure。
- 单独运行通过不证明全量并发稳定。
- Ink 当前版本可用不保证未来 Bun／Ink／React 升级兼容；升级时必须重跑 PTY suite。
