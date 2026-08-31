# Prose-wrap Parser PoC

本实验决定全项目硬换行清理能否复用成熟 parser 提供的 source range，而不是手写多语言 lexer。当前维护流程见 [`docs/development.md`](../../docs/development.md)，测试与 oracle 见 [`docs/testing.md`](../../docs/testing.md)。

**Parser 只回答「这段字节是不是 Markdown prose／源码注释／Python docstring」，不回答「作者是否为了列宽折行」。** 后者是意图判断，仍需高置信规则加人工残余账——这条分工是整个 checker 设计的前提，也是它拒绝把作者意图伪装成机械可判定事实的原因。

人工裁决的合法断行账本是 `residuals.json`；本目录同时保留 parser PoC、`scope.json` 与 `immutable-baseline.json`。

## 结论

| 载体 | 采用 | 判别性观察 |
|---|---|---|
| Markdown | `unified` + `remark-parse` + `remark-gfm` | 全部受检文件解析成功；blockquote 与 list-item paragraph 的 position 能回指原始 marker 与缩进，因此断行位置可以映射回真实字节 |
| JS／MJS／CJS／JSX | `acorn` + `acorn-jsx` | 全部解析成功；**字符串、regex 和 template literal 里的注释样式 token 不进入 comment callback**——这正是手写 lexer 最容易错的地方 |
| Python | stdlib `tokenize` + AST | 全部解析成功，`#` 注释与真实 module／class／function docstring 均可定位 |
| shell | 不采用为 blocking parser | tree-sitter-bash 在 Bash 合法的 `<无法解析，见 $log>` case 表达式上产生 ERROR node，不满足「全目标文件解析成功、失败即 fail-loud」的准入条件。改为只读 advisory，验收靠 `bash -n` 加 heredoc hash；**没有退回 regex lexer** |
| formatter oracle | 只读异源候选 | `prettier --prose-wrap never` 能生成 Markdown prose 的 over-approximation，但它也会改表格 delimiter 与代码块格式，还会合并用户规则允许保留的完整句末单换行。因此绝不 `--write`，也不截取统一 diff hunk |

## 未采用方案

- `@babel/parser`：Acorn 加 JSX 已覆盖全部受检文件，第二套 JS parser 没有解决任何新语法缺口，故不进入正式依赖。
- tree-sitter Bash 作为 blocking parser：见上表。
- 自写 Markdown／JS／shell 状态机：无法可靠处理 Markdown 容器结构、JS regex/template/JSX 和 shell heredoc。

## 可复现命令

```bash
bun exp/prose-wrap/parser-poc.mjs
bunx prettier docs/session-retention.md --prose-wrap never --no-config --no-editorconfig
```

`parser-poc.mjs` 输出的是**当前**树上的 parser 覆盖率普查（文件数、paragraph 数、comment 数）。这些数字随仓库内容变动，因此本文不复制它们——要知道现在是多少就跑上面那条命令。

覆盖率本身也不是硬换行清理的完成证明：它只说明 parser 看得见这些文件，不说明每个物理 break 都已被裁决。
