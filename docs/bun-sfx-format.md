# Bun SFX 格式参考

| 属性 | 值 |
|---|---|
| 本文回答 | Bun `build --compile` 单文件产物中的模块图如何定位和解码 |
| 权威范围 | 当前 `lib/containers/` 与 `lib/module-graph.mjs` 消费的格式事实和 fail-loud 不变量 |
| 不负责 | CLI 用法、Claude feature 语义、shared store 协议 |
| 最近核对 | 2026-11-04 |
| 核对依据 | `lib/containers/`、`lib/module-graph.mjs`、`test/containers.test.mjs`、`test/module-graph-format-profile.test.mjs`、`test/cross-format-e2e.test.mjs`、`lib/patch/targets/claude/source-exec.mjs`、Bun `StandaloneModuleGraph.rs` |

## 容器格式

Bun 为三个目标平台产出三种容器格式，内部的 StandaloneModuleGraph 布局一致。容器解析定居在 `lib/containers/`，只回答「具名字节区间在哪」，不携带 Bun 格式知识。

| 格式 | 模块图所在 section | engine 区间 | 引擎内诱饵 magic 所在 |
|---|---|---|---|
| ELF64 | `.bun` | `.text` + `.rodata` | `.rodata` |
| PE32+ | `.bun` | `.text` + `.rdata` | `.rdata` |
| Mach-O 64 | `__BUN,__bun` | `__TEXT,__text` + `__TEXT,__cstring` + `__TEXT,__const` | `__TEXT,__cstring` |

Mach-O 的 section 名只有配上 segment 才唯一（`__TEXT,__const` 与 `__DATA_CONST,__const` 是两个不同的东西），故键为 `__SEG,__sect` 复合名。Mach-O 的 engine 映射是**有文档的近似**而非等价：ELF 的 `.rodata` 在 Mach-O 分散于 `__TEXT,__cstring`、`__TEXT,__const` 和 `__DATA_CONST,__const`，实现取前两者，`__DATA_CONST` 归入 layout 余项。

PE 的载荷窗口必须按 **VirtualSize** 收窄，不能用 `SizeOfRawData`：后者按 FileAlignment 向上填零对齐（真实 `claude.exe` 上多出 452 字节），而 trailer 精确结束于 `PointerToRawData + VirtualSize`。反向情形同样存在——BSS 式 section 的 `VirtualSize` 大于 `SizeOfRawData`，文件里并无那么多字节，故取值为 `min(VirtualSize || SizeOfRawData, SizeOfRawData)`。

PE 的 section 名字段只有 8 字节，更长的名字被截断，同名条目因此真实存在（`claude.exe` 有两个 section 都叫 `__DATA,_`）。按名查找的 map 只保留首次命中，完整有序集合由 `sectionList` 承担，不静默丢条目。

## 已确认布局

Bun standalone module graph 位于上表所列 section 内，尾随 `\n---- Bun! ----\n` trailer。Trailer 前 32 字节是 `Offsets` 头；记录数组由 `modules_ptr.length / 52` 得到条数，每条记录为 52 字节。所有指针相对 `graph_base = offsets_start - byte_count`。

实现只读取已确认字段：

| 偏移 | 字段 | 用途 |
|---:|---|---|
| 0／4 | `name.offset`／`name.length` | 模块名 |
| 8／12 | `contents.offset`／`contents.length` | Blob 的权威字节范围 |
| 49 | Bun loader enum | JS、file、napi 等分类 |

入口模块由 `entry_point_id` 指向，不硬编码为第 0 条。通用解码器依赖结构字段而不是产品名。

## 随目标平台分化的两处格式知识

以下两项随**目标平台**分化，不随构建主机、也不是 Bun 版本漂移：在 Linux 主机上交叉编译出的 Windows 产物同样使用 Windows 取值，与真实 `claude.exe` 一致。因此实现按容器格式索引 profile，见 `lib/module-graph.mjs` 的 `FORMAT_PROFILES`。

| 格式 | bunfs 虚拟路径前缀 | napi blob 头 |
|---|---|---|
| ELF | `/$bunfs/` | `\x7fELF` |
| PE | `B:/~BUN/` | `MZ` |
| Mach-O | `/$bunfs/` | `\xcf\xfa\xed\xfe`／`\xfe\xed\xfa\xcf` |

映射取严格值而非三格式并集。并集会让 PE 产物中出现 ELF 前缀时静默通过，丢掉一次真实的格式漂移信号，与本文下方「版本与兼容边界」的既定态度冲突。

Mach-O 的 napi blob 头是**推断，未经真实产物验证**：当前无可用的 darwin `.node`，造不出带 napi blob 的 Mach-O SFX。容器解析与非 napi blob 均已由真实交叉编译产物验证。缺口登记为 [`macho-napi-head-evidence`](roadmap.md#macho-napi-head-evidence)。

## 定位与解码不变量

`lib/module-graph.mjs` 将 trailer 定位和记录解码放在同一层，因为候选 magic 是否是真 trailer 需要结构自证。`lib/containers/` 只提供容器 section 与角色，`lib/io/raw-reader.mjs` 只提供按需字节读取，二者都不承载 Bun 格式知识。

解码必须同时满足：

1. Trailer 位于该容器格式的模块图 section 范围内。
2. `Offsets`、记录数组和全部指针均不越界。
3. 记录长度能被 52 整除。
4. 模块名是可打印的、带该容器格式 bunfs 前缀的路径。
5. Blob 按 offset 排序后不重叠，末 blob 与记录区边界一致。
6. JS loader 和入口 blob 具有可接受的 JS 头；napi loader 具有该容器格式的原生动态库头。
7. File、JSON、CSS、TOML、WASM 和未知任意内容 loader 不做脆弱的 JS 头白名单判断，仍受结构不变量约束。

任一条件失败都必须抛错，不能返回部分结果或启发式切片。

## Helper 识别

模块拆分先解析入口 bundle 的外层 IIFE，再只观察其函数体顶层变量声明。`__esm` 与 `__commonJS` 的局部名字会随 minifier 漂移；实现按 helper 定义体和 callback 形态识别，而不写死单字母名称。模块体内部的 memoizer lookalike 不在外层顶层调用面，因此不会进入模块集合。

## 版本与兼容边界

这一布局已在多个 Claude/Bun 产物上核验，但不是 Bun 的公开稳定 wire contract。实现把 32 字节 `Offsets` 和 52 字节记录视为受自证保护的已知格式；未来版本改变布局时，正确行为是显式拒绝并新增格式变体，不是放宽到模糊扫描。

同一态度适用于容器层：Mach-O fat/universal 与 32 位输入被显式拒绝并给出可操作提示，不隐式选架构；三种 magic 均不匹配时报出实际 magic 与支持列表，不拿某一格式的名义拒绝一切其它输入。

Claude 版本号解析是产品专属能力。它从入口 bundle 中的 `@anthropic-ai/claude-code` 元数据提取版本；普通 Bun SFX 没有该锚时只提供 best-effort 结果。

## 模块记录与可选记录链

记录 52 字节，由 6 个 `StringPointer`（各 8 字节：u32 offset 加 u32 length，均相对 `graph_base`）和 4 个单字节枚举组成：

| 偏移 | 字段 |
|---:|---|
| 0 | `name` |
| 8 | `contents` |
| 16 | `sourcemap` |
| 24 | `bytecode` |
| 32 | `module_info` |
| 40 | `bytecode_origin_path` |
| 48／49／50／51 | `encoding`／`loader`／`module_format`／`side` |

`Offsets` 头依次是 `byte_count`（u64）、`modules_ptr`、`entry_point_id`（u32）、`compile_exec_argv_ptr` 与 `flags`（u32，头内偏移 28）。`flags` 的若干位声明紧跟在模块表之后的可选记录，它们按位序链式排列：

| 位 | 记录 | 字节数 |
|---:|---|---|
| 5 | 每个模块源码的 WTF hash（`HAS_SOURCE_HASHES`） | 模块数 × 4 |
| 6 | 内部模块的预编译 bytecode 表 | 4 + 条数 × 12 |
| 7 | 共享 bytecode string table 指针 | 8 |
| 8 | 启动模块数 | 4 |
| 9 | module info string table 指针 | 8 |
| 11 | 预链接模块图指针、条数与下标表 | 12 + 条数 × 4 |
| 12 | runtime options | 8 |
| 13 | linked bytecode payload：指针加 6 个 u32 region end（`HAS_LINKED_BYTECODE_PAYLOAD`） | 32 |
| 14 | AOT 编译程序记录（`HAS_COMPILED_PROGRAM`）：`BUNAOT01` 镜像指针、入口数、flags 及入口表 | 16 + 入口数 × 16 + 后续字段 |

linked payload 布局下全部模块共用一段 bytecode，记录里的 `bytecode` 写成 `offset = payload.offset + entry`、`length = payload.length - entry`，每条都延伸到 payload 末尾。Bun 只在 region end 单调且末项等于 payload 长度时承认这段 payload。Claude 2.1.314／2.1.316／2.1.318 的 `flags` 均为 `0x3BFF`，三者的 payload 都通过这条校验，且每条带 bytecode 的记录都恰好结束于 payload 末尾。

Claude 2.1.339 起切换为 **Bun AOT 编译镜像**（`flags = 0x417f`，设置 bit 14 `HAS_COMPILED_PROGRAM`）：应用 JS 被提前编译成 `BUNAOT01` 原生镜像（`JSC::AOT::ImageHeader`，2.1.341 实测约 200.5MB，其中元数据与 `Text` 字符串段约 53.8MB、原生机器码约 146.7MB），模块表中的 JS 入口记录 `contents.length` 与 `bytecode.length` 均为 0，不再内嵌任何 JS 源码或字节码；其余记录仅保留 `.zst` 等文件资产与 `.node` 原生模块。版本号改从 `BUNAOT01` 第 13 号段（`Text`）中的 `Claude-User (claude-code/<ver>;` 常量提取。

静态工具链（`lib/module-graph.mjs`）读取 `name`、`contents`、`loader` 以及 bit 14 的 `BUNAOT01` 镜像头与入口表。bytecode 记录与可选记录链由 `source-exec` 消费，遇到 `HAS_COMPILED_PROGRAM` 时直接 fail-closed 拒绝（`source_exec_bytecode_layout_unaudited`），避免因引擎区残留 `@bytecode` 标记而误报 `clean`。

## 源码与字节码：谁决定执行哪一份

Bun SFX 里**同时**存在应用的 JS 源码和 JSC 字节码。哪一份被执行，答案随 Bun 版本变过一次，而且变化的方向恰好让旧结论失效。

当前（Bun v1.4.x）由**模块记录**决定：`StandaloneModuleGraph::from_bytes` 只在 `record.bytecode.length > 0` 时把 bytecode 交给 JSC，否则从源码解析。头部注释里的 `// @bun @bytecode` 不再参与决定，翻成 `@source__` 没有任何运行时效果。

2026-11-04 用 Claude 2.1.318 临时副本在 bwrap 沙箱内对照，改动是入口里的 `--version` 文本和某个 chunk 里的 `--help` 文本，均为等长替换：

| 副本 | 入口源码改动 | chunk 源码改动 |
|---|---|---|
| 只改源码 | 不生效 | 不生效 |
| 改源码，并翻转全部 2859 处 tag | 不生效 | 不生效 |
| 改源码，只把入口那一条记录的 bytecode length 置 0 | 生效 | 不生效 |
| 改源码，把全部 2855 条记录的 bytecode length 置 0 | 生效 | 生效 |

同一实验还有一条反向证据：`--help` 文本在 bytecode payload 的常量区里也有一份，改那一份只在 bytecode 被执行时可见，记录置 0 后即不可见。代价是启动变慢，`--help` 从约 0.2s 变为约 0.9s，因为全部模块改由运行期解析。复现脚本见 [`exp/source-exec-runtime/`](../exp/source-exec-runtime/README.md)。

改源码不再使 bytecode 失效，是因为 `HAS_SOURCE_HASHES`：编译期把每个模块源码的 hash 预算进表，从 bytecode 启动时直接用表里的值，不再读源码计算。旧 Bun 没有这张表，源码一改 bytecode 就随之失效、自然回落到源码。早期「只改源码、不动字节码，程序输出跟着源码变」的实测是那个时代的事实，对当前 build 已不成立。

早期另外两条实测：`--bytecode` 产物里源码仍明文内嵌、可直接提取，这条在当前 build 上依然成立；把源码改成等长的非法 JS 会让二进制启动失败，因为 JSC 惰性编译只缓存顶层与急切编译的代码、嵌套函数体要到首次调用时才从源码解析，这条在当前 build 上未重新验证。无论哪个时代，`--bytecode` 都是把解析从运行期挪到构建期的**启动缓存**，不是源码保护；`--minify` 只改名不改逻辑，同样不是。

`test/contract/exact-replay-elf.test.mjs` 用本机 `bun build --compile --bytecode` 现编 fixture 复现这组对照，并按 fixture 自己的 `HAS_SOURCE_HASHES` 标志分支期望，而不是按 Bun 版本号。

## 不再采用的模型

早期探索曾把 ELF 文件末尾 48 字节误认为 Bun footer，并推断 trailer 后到 EOF 是一张 TOC。实测证明该区域是 ELF section header table：真正的 module graph 落在 `.bun` section 内、`---- Bun! ----` trailer **之前**，既不延伸到 EOF，也没有自引用 footer 指针。

这个订正之所以值得写下来，是因为两种模型对「等长改写是否安全」给出相同的答案，却对「长度变化后要改哪些字节」给出完全不同的答案——只做等长补丁时，错误模型不会以任何方式暴露自己。

同类教训在 PE 上以另一形态复现：`SizeOfRawData` 看似就是载荷长度，实际含 FileAlignment 零填充；只有 `VirtualSize` 与 trailer 边界精确吻合。两次都说明段长字段必须用结构自证核对，不能按名义语义采信。

## 维护与验证

```bash
bun test test/module-graph.test.mjs test/loader-aware-headsniff.test.mjs test/double-magic.test.mjs
bun test test/containers.test.mjs test/module-graph-format-profile.test.mjs test/layout-formats.test.mjs
UNBUN_CROSS_FIXTURES=1 bun test test/cross-format-e2e.test.mjs
```

前两组覆盖完整 blob 边界、按 loader 分类的头检查、正文内假 magic 消歧，以及三格式的容器解析、profile 取值与 layout 分账；它们离线、确定性，使用内存态合成容器与约 1.8KB 的合成 SFX。

第三组是 opt-in 的独立对冲：合成件与解析器同源，可能对同一误解一起错、一起绿，故用 Bun 自己产出的真实交叉编译产物复核。它默认不跑（每个目标 60–100MB，首次需联网拉目标运行时），未开启时显式列为 skipped。

修改格式解析时还应运行 round-trip 测试，防止漏解中间 blob。

## 待改进事项

- [`macho-napi-head-evidence`](roadmap.md#macho-napi-head-evidence)：Mach-O napi blob 头缺真实产物验证。

未来出现未知布局时，应先登记可复现样本、失败版本和新格式证据，再扩展解码器。

## 相关文档

- [当前系统架构](architecture.md)
- [CLI 参考](cli-reference.md)
- [文档索引](README.md)
