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

## 源码与字节码标记

Bun SFX 里**同时**存在应用的 JS 源码和 JSC 字节码缓存。哪一份被实际执行，由 bundle 头部注释里的标记决定：

```text
// @bun @bytecode @bun-cjs    ← 走字节码
// @bun @source__ @bun-cjs    ← 走源码
```

两个标记**等长**（各 10 字节），因此可以原地互换而不动任何偏移。这正是 `source-exec` feature 做的事，也是**改了内嵌 JS 源码却不生效**这一现象的唯一解释：默认走字节码时，你对源码的修改根本不参与执行。任何依赖源码级改写的 feature，都必须先把这个标记翻过来。

三条实测确定了源码与字节码的关系：

1. `--bytecode` 产物里源码**仍然明文内嵌**，可以被提取出来直接跑。
2. 只改源码、不动字节码，程序输出**跟着源码变**——说明该路径上运行的是源码。
3. 把源码改成等长的**非法 JS**、字节码保持完好，二进制**直接启动失败**（`Expected CommonJS module to have a function wrapper`）——说明源码不可剥离。

根因是 JSC 惰性编译：`--bytecode` 只缓存顶层与急切编译的代码，**嵌套函数体要到首次调用时才从源码解析**。所以字节码无法独立站立，bun 必须保留源码。由此，`--bytecode` 是把解析从运行期挪到构建期的**启动缓存**，不是源码保护——`--minify` 只改名不改逻辑，同样不是。

## 不再采用的模型

早期探索曾把 ELF 文件末尾 48 字节误认为 Bun footer，并推断 trailer 后到 EOF 是一张 TOC。实测证明该区域是 ELF section header table：真正的 module graph 落在 `.bun` section 内、`---- Bun! ----` trailer **之前**，既不延伸到 EOF，也没有自引用 footer 指针。

这个订正之所以值得写下来，是因为两种模型对「等长改写是否安全」给出相同的答案，却对「长度变化后要改哪些字节」给出完全不同的答案——只做等长补丁时，错误模型不会以任何方式暴露自己。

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
