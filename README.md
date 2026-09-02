# unbun

**unbun 是 Bun 单文件可执行产物（`bun build --compile` SFX）的静态提取、分析和运行时内省工具，并提供 JavaScript/Bun 与 Python 两套 Claude Code 补丁管理器。**

> **Provenance：** 项目于 2026-07-23 从原父仓库的 `tools/unbun/` 抽出为独立仓库，没有伪造或重放父仓库 Git history。历史探索代码保存在 [`archive/`](archive/)，当前事实和开发资料从 [`docs/`](docs/README.md) 进入。

## 能力概览

- 通用 Bun SFX：提取全部 JS 源码 blob（入口加所有代码分割 chunk）和内嵌资产、按模块拆分、布局分账、结构 diff 和 rebuild。读 ELF、PE32+ 和 Mach-O 三种容器格式，在任意宿主平台上均为只读解析。
- Claude 只读内省：在临时副本上打等长 loader-hook 并运行受控 probe；live binary 保持只读。
- 双实现补丁管理器：JavaScript/Bun `unbun cc` 与 Python `ccpatch` 独立实现同一 feature、shared store、transaction、CLI 和 TUI 契约。

完整命令、feature、依赖、store 和平台状态由 canonical 文档维护，本文不复制规范矩阵。

## 快速开始

```bash
bun install --frozen-lockfile
bun cli.mjs --help
bun cli.mjs cc --help
uv sync --directory python/cc-patch
uv run --directory python/cc-patch ccpatch --help
```

安装 bin、shared store 设置和首次运行见 [安装与快速开始](docs/getting-started.md)。

## 文档入口

- [文档索引与治理](docs/README.md)
- [CLI 参考](docs/cli-reference.md)
- [当前架构](docs/architecture.md)
- [Bun SFX 格式](docs/bun-sfx-format.md)
- [Patch manager](docs/patch-manager.md)
- [Session retention](docs/session-retention.md)
- [Shared store](docs/shared-store.md)
- [Contract 资产](docs/contracts.md)
- [测试与验收](docs/testing.md)
- [平台支持](docs/platform-support.md)
- [路线图](docs/roadmap.md)

## 开发验证

```bash
bun test
uv run --directory python/cc-patch pytest -q
bun run check:prose-wrap
bun run check:docs
```

常规测试和 clean-checkout gate 不执行真实 Claude binary。真实 runtime oracle 需要显式授权、临时副本和对应 sandbox；详见 [测试与验收](docs/testing.md)。
