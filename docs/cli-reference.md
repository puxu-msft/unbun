# CLI 参考

| 属性 | 值 |
|---|---|
| 本文回答 | 当前公开命令是什么，输入输出边界如何区分 |
| 权威范围 | JavaScript/Bun `unbun` 顶层命令和双实现入口映射 |
| 不负责 | Feature 字节语义、shared store wire format、平台启用证据 |
| 最近核对 | 2026-11-10 |
| 核对依据 | `cli.mjs`、`lib/patch/cli/`、`python/cc-patch/src/cc_patch/cli.py` |

## 调用方式

仓库内使用：

```bash
bun cli.mjs <command>
uv run --directory python/cc-patch ccpatch <command>
```

安装为 bin 后，JavaScript 入口名为 `unbun`，Python 入口名为 `ccpatch`。

## 通用 Bun SFX 命令

| 命令 | 输入 | 主要输出 | 执行目标二进制 |
|---|---|---|---:|
| `extract [bin] [outdir] [--pretty]` | Bun SFX | `js-modules/`（全部 JS 源码）、`app.js`、`app.pretty.js`、strings、manifest | 否 |
| `assets [bin] [outdir]` | Bun SFX | 非入口 blob | 否 |
| `split [bin\|app.js] [outdir]` | 单体形态的二进制或 app 源 | `modules/*.js`、`index.json` | 否 |
| `layout [bin] [outdir]` | Bun SFX | 人类表格、`layout.json` | 否 |
| `diff <A> <B> [outdir]` | 两份 **split** index／目录 | `diff.json` | 否 |
| `rebuild <appdir\|app.js> [out] [--target T]` | 提取结果 | 新的 Bun SFX | 只执行 Bun 构建器，不执行输入目标 |

未显式传 `bin` 时，Claude 专属工作流可回落到当前 `claude` 安装；自动化和安全审计应显式传入路径。

未显式传 `outdir` 时，`extract`、`assets`、`split` 与 `layout` 写到默认产物根目录下的 `claude-code-<version>/`。默认产物根目录是 `UNBUN_REFS_ROOT`；它未设置时是仓库内 gitignored 的 `refs/`。该变量必须是已经展开的绝对路径，`~`、`$VAR` 与相对路径都会被拒绝，规则与 `UNBUN_CC_STORE` 相同。本机约定把它设为 `~/.claude/refs` 展开后的路径，使所有抽取产物集中在一处。

静态命令接受 ELF、PE32+ 和 Mach-O 三种容器格式的 Bun SFX，按 magic 自动分派；三者均不匹配时报出实际 magic 与支持列表。Mach-O fat/universal 与 32 位输入被显式拒绝并提示先 `lipo -thin`。

`rebuild` 缺省为宿主平台重打包。`--target <bun-target>`（如 `bun-windows-x64`、`bun-darwin-arm64`）透传给 `bun build --compile`，用于从 PE 或 Mach-O 产物提取后重打包回原平台；Bun 会为 windows target 自动补 `.exe`，命令输出报告的是实际产物路径。

**`rebuild` 的适用域是「单体入口」，与容器格式正交。** 它只读 `app.js`，不消费 `js-modules/`；而下一节说的代码分割形态里 `app.js` 只是个 ESM shim，源码都在 chunk 里。所以「提取后重打包回原平台」这条链路目前只对单体形态成立，对代码分割形态会在 `bun build` 阶段以 `Could not resolve` 失败（fail-loud，不产出空壳）。稳定入口是 [`rebuild-code-split-round-trip`](roadmap.md#rebuild-code-split-round-trip)。

### 三种构建形态，决定了 extract、assets、layout 与 split 的分工

Bun SFX 的应用代码存在三种形态，`unbun` 对它们的处理方式不同：

- **单体形态**：入口 blob 自身就是整个应用（一个 `@bun-cjs` 外层 IIFE，claude ≤2.1.217 约 18MB）。模块边界藏在 bundle 内部的 wrapper 里，靠 `split` 做 AST 切分才能取出。
- **代码分割形态**：入口 blob 塌成一个约 19KB 的 ESM shim，只做 `import("/$bunfs/root/chunk-<hash>.js")`；应用源码摊在上千个独立 chunk blob 里（claude 2.1.247 起，2.1.251 实测 1795 个、合计 31.86MB）。模块边界就是 blob 边界，无需也无法再做 AST 切分。
- **AOT 原生镜像形态（`BUNAOT01`）**：claude 2.1.339 起开启 `HAS_COMPILED_PROGRAM`，应用 JS 被编译进 `BUNAOT01` 原生镜像，模块表里 JS 入口记录的 `contents.length` 为 0、不再内嵌任何 JS 源码。`layout`（分账 AOT 元数据/字符串池与机器码）与 `assets`（抽取 `.zst`/`.node` 等真实资产，跳过 0 字节 AOT 入口占位）照常可用；`extract` 会显式报错说明无内嵌 JS 源码并指引改用 `layout` 或 `assets`。

`extract` 覆盖前两种**含内嵌 JS 源码的形态**：它取出全部 JS 源码 blob（入口加所有 chunk）写进 `<outdir>/js-modules/`，并附一份 `index.json` 记录每个模块的 `$bunfs` 名、权威 offset/length 与内容哈希。`app.js` 与 `app.pretty.js` 保留为入口视图。

`split` 只对**单体形态**有意义。对代码分割形态的入口，它会明确拒绝并把你指向 `extract`，而不是产出一份空结果。

`--pretty` 会额外把每个模块反 minify 到 `<outdir>/js-modules-pretty/`。默认关闭：真机 31.86MB 源码全量美化既慢又让产物翻倍，而定位和 grep 并不需要它。

### 两种 index.json 不可互换

`extract` 与 `split` 都会产出 `index.json`，但记录的东西不同，**不能互相替代**：

| | `split` 的 `modules/index.json` | `extract` 的 `js-modules/index.json` |
|---|---|---|
| `kind` | `split-ast` | `js-blobs` |
| 一条记录 = | bundle 内的一个 AST wrapper | 一个 module-graph blob |
| 身份字段 | `handle` / `hash` | `name` / `sha256` |

`diff` 只消费 `split-ast`（它按 AST handle 配对模块）。喂进 `js-blobs` 的 index 会被**明确拒绝**并提示原因，而不是产出一份看起来正常的空 diff。缺 `kind` 字段的旧 split 产物按 `split-ast` 处理。

两条命令的产物目录也刻意不同名（`modules/` 与 `js-modules/`），否则对同一个二进制的默认落点会逐字相同、互相覆盖。

## Claude 只读内省命令

| 命令 | 作用 |
|---|---|
| `cc patch-loader-hook <bin> [--out PATH] [--force]` | 对副本做等长 hook 替换 |
| `cc run <bin> --ext <script> [-- <args...>]` | 复制、打桩并执行副本 |
| `cc introspect <bin> --probe <assets\|graph\|facts>` | 运行内置只读 probe |

这组命令不修改 live binary，但会执行临时副本。调用方必须区分“目标只读”和“完全不执行目标代码”。

## 双实现补丁管理器

| 语义 | JavaScript/Bun | Python |
|---|---|---|
| 状态 | `unbun cc status` | `ccpatch --check` |
| 性能探测 | `unbun cc status --profile` | `ccpatch --profile` |
| 应用 feature | `unbun cc patch` | `ccpatch patch` |
| 移除 feature／恢复 baseline | `unbun cc revert` | `ccpatch revert` |
| 保存／列出／删除 snapshot | `unbun cc snapshot ...` | `ccpatch snapshot ...` |
| 查看 store root | `unbun cc store root` | `ccpatch store root` |
| 检查／清理 lock | `unbun cc lock ...` | `ccpatch lock ...` |
| Bun AOT (`BUNAOT01`) 状态 | `unbun cc aot status` | `ccpatch aot status` |
| Bun AOT 模式 1 等长解锁／还原 | `unbun cc aot unlock\|lock` | `ccpatch aot unlock\|lock` |
| Bun AOT 模式 2 ELF 自包含嵌入／还原 | `unbun cc aot embed\|restore` | `ccpatch aot embed\|restore` |

两边允许保留各自命令风格，但映射后的行为、JSON schema、稳定错误 code 和退出严重度必须一致。针对 Claude `2.1.339+`（`BUNAOT01`）的 `aot` 命令按需提供两种模式：模式 1 只改 18 字节且逐字节可逆，运行时用 `BUN_OPTIONS="--preload=..."` 挂载脚本；模式 2 将脚本（支持内置预设 `--preload agent-model` 或自定义路径）直接嵌入 ELF `.bun` 段，运行时无需环境变量。所有写操作均要求显式传入 `--out <path>` 或 `--in-place`（`--in-place` 先在共享 store 的 `aot-backups/` 落盘并校验原件备份）。

## TTY 规则

- 裸 `unbun cc` 和裸 `ccpatch` 在 TTY 中进入各自 TUI。
- 裸非 TTY 调用只输出状态，不写盘。
- 显式 `patch`、`revert` 和 snapshot restore 是 mutating 入口。
- `unsupported` 不可选择；`mixed` 表示需要从 baseline 重放。
- TUI 提交 final target set，不自行逐 feature 写盘。

## JSON 与退出码

状态和写动作支持 JSON 输出。调用方应解析稳定字段和错误 `code`，不要解析自然语言 message。退出码语义以共享 contract 为准：`0` 成功，`1` 用法／环境／安全拒绝，`2` 内容一致性或回滚后验失败，`3` binary in use 或 codesign 等动作失败。

## Help 当前行为

```bash
bun cli.mjs --help
bun cli.mjs cc --help
uv run --directory python/cc-patch ccpatch --help
```

当前三条 help 命令均打印非空 usage 并返回 exit 0。命令验证以实际 argv、cwd、environment、exit 和禁止副作用记录，不用“文案看起来像 help”替代退出行为。

## 相关文档

- [Bun SFX 格式](bun-sfx-format.md)
- [当前架构](architecture.md)
- [文档索引](README.md)
