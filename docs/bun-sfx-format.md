# Bun SFX 格式参考

| 属性 | 值 |
|---|---|
| 本文回答 | Bun `build --compile` 单文件产物中的模块图如何定位和解码 |
| 权威范围 | 当前 `lib/module-graph.mjs` 消费的格式事实和 fail-loud 不变量 |
| 不负责 | CLI 用法、Claude feature 语义、shared store 协议 |
| 最近核对 | 2026-08-06 |
| 核对依据 | `lib/module-graph.mjs`、`test/module-graph.test.mjs`、`test/loader-aware-headsniff.test.mjs` |

## 已确认布局

Bun standalone module graph 位于 `.bun` section 内，尾随 `\n---- Bun! ----\n` trailer。Trailer 前 32 字节是 `Offsets` 头；记录数组由 `modules_ptr.length / 52` 得到条数，每条记录为 52 字节。所有指针相对 `graph_base = offsets_start - byte_count`。

实现只读取已确认字段：

| 偏移 | 字段 | 用途 |
|---:|---|---|
| 0／4 | `name.offset`／`name.length` | 模块名 |
| 8／12 | `contents.offset`／`contents.length` | Blob 的权威字节范围 |
| 49 | Bun loader enum | JS、file、napi 等分类 |

入口模块由 `entry_point_id` 指向，不硬编码为第 0 条。Claude 当前入口名为 `/$bunfs/root/src/entrypoints/cli.js`，但通用解码器依赖结构字段而不是产品名。

## 定位与解码不变量

`lib/module-graph.mjs` 将 trailer 定位和记录解码放在同一层，因为候选 magic 是否是真 trailer 需要结构自证。`lib/bun-binary.mjs` 只提供 ELF section 和 raw reader，不承载 Bun 格式知识。

解码必须同时满足：

1. Trailer 位于 `.bun` 范围内。
2. `Offsets`、记录数组和全部指针均不越界。
3. 记录长度能被 52 整除。
4. 模块名是可打印的 `$bunfs` 路径。
5. Blob 按 offset 排序后不重叠，末 blob 与记录区边界一致。
6. JS loader 和入口 blob 具有可接受的 JS 头；napi loader 具有 ELF 头。
7. File、JSON、CSS、TOML、WASM 和未知任意内容 loader 不做脆弱的 JS 头白名单判断，仍受结构不变量约束。

任一条件失败都必须抛错，不能返回部分结果或启发式切片。

## Helper 识别

模块拆分先解析入口 bundle 的外层 IIFE，再只观察其函数体顶层变量声明。`__esm` 与 `__commonJS` 的局部名字会随 minifier 漂移；实现按 helper 定义体和 callback 形态识别，而不写死单字母名称。模块体内部的 memoizer lookalike 不在外层顶层调用面，因此不会进入模块集合。

## 版本与兼容边界

这一布局已在多个 Claude/Bun 产物上核验，但不是 Bun 的公开稳定 wire contract。实现把 32 字节 `Offsets` 和 52 字节记录视为受自证保护的已知格式；未来版本改变布局时，正确行为是显式拒绝并新增格式变体，不是放宽到模糊扫描。

Claude 版本号解析是产品专属能力。它从入口 bundle 中的 `@anthropic-ai/claude-code` 元数据提取版本；普通 Bun SFX 没有该锚时只提供 best-effort 结果。

## 不再采用的模型

早期探索曾把 ELF 文件末尾 48 字节误认为 Bun footer，并推断 trailer 后到 EOF 是 TOC。实测证明该区域是 ELF section header table；历史原文及订正保存在 [`docs/agents/bun-sfx-tooling/archive-2026-08-05/`](agents/bun-sfx-tooling/archive-2026-08-05/README.md)。

## 维护与验证

```bash
bun test test/module-graph.test.mjs test/loader-aware-headsniff.test.mjs test/double-magic.test.mjs
```

这些测试分别覆盖完整 blob 边界、按 loader 分类的头检查和正文内假 magic 消歧。修改格式解析时还应运行 round-trip 测试，防止漏解中间 blob。

## 待改进事项

当前没有由本次代码—文档对账确认的新代码缺陷。未来出现未知布局时，应先登记可复现样本、失败版本和新格式证据，再扩展解码器。

## 相关文档

- [当前系统架构](architecture.md)
- [CLI 参考](cli-reference.md)
- [文档索引](README.md)
