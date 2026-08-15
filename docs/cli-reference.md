# CLI 参考

| 属性 | 值 |
|---|---|
| 本文回答 | 当前公开命令是什么，输入输出边界如何区分 |
| 权威范围 | JavaScript/Bun `unbun` 顶层命令和双实现入口映射 |
| 不负责 | Feature 字节语义、shared store wire format、平台启用证据 |
| 最近核对 | 2026-08-06 |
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
| `extract [bin] [outdir]` | Bun SFX | `app.js`、`app.pretty.js`、strings、manifest | 否 |
| `assets [bin] [outdir]` | Bun SFX | 非入口 blob | 否 |
| `split [bin\|app.js] [outdir]` | 二进制或 app 源 | `modules/*.js`、`index.json` | 否 |
| `layout [bin] [outdir]` | Bun SFX | 人类表格、`layout.json` | 否 |
| `diff <A> <B> [outdir]` | 两份 split index／目录 | `diff.json` | 否 |
| `rebuild <appdir\|app.js> [out] [--target T]` | 提取结果 | 新的 Bun SFX | 只执行 Bun 构建器，不执行输入目标 |

未显式传 `bin` 时，Claude 专属工作流可回落到当前 `claude` 安装；自动化和安全审计应显式传入路径。

静态命令接受 ELF、PE32+ 和 Mach-O 三种容器格式的 Bun SFX，按 magic 自动分派；三者均不匹配时报出实际 magic 与支持列表。Mach-O fat/universal 与 32 位输入被显式拒绝并提示先 `lipo -thin`。

`rebuild` 缺省为宿主平台重打包。`--target <bun-target>`（如 `bun-windows-x64`、`bun-darwin-arm64`）透传给 `bun build --compile`，用于从 PE 或 Mach-O 产物提取后重打包回原平台；Bun 会为 windows target 自动补 `.exe`，命令输出报告的是实际产物路径。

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

两边允许保留各自命令风格，但映射后的行为、JSON schema、稳定错误 code 和退出严重度必须一致。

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
