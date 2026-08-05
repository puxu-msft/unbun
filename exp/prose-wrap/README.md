# Prose-wrap Parser PoC

本实验选择能提供 source ranges 的成熟 parser，并记录它们能证明和不能证明的边界。当前维护流程见 [`../../docs/development.md`](../../docs/development.md)，测试与 oracle 见 [`../../docs/testing.md`](../../docs/testing.md)。初次全仓清理报告已归入 [`../../docs/agents/prose-quality/archive-2026-08-05/`](../../docs/agents/prose-quality/archive-2026-08-05/README.md)。

Residual ledgers 已移至 `scripts/prose-wrap-residuals/`；本目录保留 parser PoC、scope、tracked roster 和 immutable baseline。

本实验决定全项目硬换行清理能否复用成熟 parser 提供 source range，而不是手写多语言 lexer。Parser 只回答「这段字节是不是 Markdown prose／源码注释／Python docstring」，不回答「作者是否为了列宽折行」；后者仍需 gold corpus、高置信规则和人工残余账。

## 结果

| 载体 | 第一候选 | 实测 | 决定 |
|---|---|---|---|
| Markdown | `unified@11.0.5` + `remark-parse@11.0.0` + `remark-gfm@4.0.1` | 56/56 tracked Markdown 解析成功，3,194 个 paragraph，58 个 AST paragraph soft break；blockquote 与 list-item paragraph 的 position 能回指原始 marker／缩进 | **采用** |
| JS／MJS／CJS／JSX | 项目已有 `acorn` + `acorn-jsx@5.3.2` | 155/155 tracked 文件解析成功，共 2,010 条真实 comment range；字符串、regex、template literal 内的注释样式 token 不进入 comment callback | **采用** |
| Python | stdlib `tokenize` + AST | 87/87 tracked Python 解析成功，190 条 `#` comment、80 个真实 module/class/function docstring | **采用** |
| shell | `tree-sitter@0.25.1` + `tree-sitter-bash@0.25.1` | 两个 archive shell 文件解析成功；`scripts/clean-checkout-gate.sh` 在 Bash 合法的 `<无法解析，见 $log>` case 表达式上产生 ERROR node | **不采用为 blocking parser**；3 个文件人工修复，长期只 advisory，`bash -n` + heredoc hash 验收 |
| formatter oracle | `prettier@3.9.6 --prose-wrap never --no-config --no-editorconfig` | 能生成 Markdown prose over-approximation，但也改表格 delimiter 与代码块格式；还会合并用户规则允许保留的完整句末单换行 | **只读异源候选**，绝不 `--write` 或截取统一 diff hunk |

## 未采用方案

- `@babel/parser@8.0.4`：Acorn + JSX 已覆盖 155/155，增加第二套 JS parser 没有解决新语法缺口，故移除，不进入正式依赖。
- tree-sitter Bash：生产语料非全量解析通过，不满足「解析失败 fail-loud、全目标文件成功」的 blocking 准入条件。没有退回 regex lexer。
- 自写 Markdown／JS／shell 状态机：无法可靠处理 Markdown 容器结构、JS regex/template/JSX 和 shell heredoc，拒绝采用。

## 可复现命令

```bash
bun exp/prose-wrap/parser-poc.mjs
bunx prettier docs/session-retention.md --prose-wrap never --no-config --no-editorconfig
```

`parser-poc.mjs` 的结果是 parser 覆盖率 oracle，不是硬换行完成证明。初次全仓清理仍须对 parser 观察到的每个物理 break 建立闭合 ledger。
