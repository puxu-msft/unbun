# Claude Code 双实现补丁管理器

| 属性 | 值 |
|---|---|
| 本文回答 | JavaScript 与 Python 补丁器如何独立实现同一产品行为 |
| 权威范围 | Feature、probe、依赖、transaction、CLI/TUI 边界和互操作不变量 |
| 不负责 | Shared store 字段定义、平台证据细节、历史实施流水 |
| 最近核对 | 2026-11-10 |
| 核对依据 | `lib/patch/`、`python/cc-patch/src/cc_patch/`、`contract/`、`test/interop/` |

## 两套第一等实现

- JavaScript/Bun 入口：`unbun cc`，TUI 使用 Ink。
- Python 入口：`ccpatch`，TUI 使用 Textual。

两边分别拥有 feature、probe、dependency closure、store、lineage、transaction、CLI、JSON 和 TUI 核心。它们不 import、执行或通过 subprocess 调用对方核心。共享的是规格、schemas、vectors、golden、磁盘协议和公开进程边界测试。

结果不一致时，任何一边都不自动成为真相。使用独立 fixture、真实二进制只读事实、runtime oracle 或已冻结规格裁决。

## 当前 Feature

| Feature | 作用 | 依赖 | 可逆性 |
|---|---|---|---:|
| `source-exec` | 把模块记录的 bytecode length 置 0，让 Bun 执行内嵌源码；同时翻转 `@bytecode` 标记 | 无 | 是 |
| `agent-model` | 把受审计 model enum core 等长替换为 string schema | `source-exec` | 是（2.1.314 起的形态只能经 clean baseline 还原） |
| `channels` | 保留 capability check，解除后续注册门禁 | `source-exec` | 否 |
| `session-gc` | 停止 retention cutoff 和其它会话 image-cache 清理 | `source-exec` | 是 |
| `draft-retention` | 停止草稿 sweep 并解除读取 TTL | `source-exec` | 是 |
| `worktree-admission` | 允许进入同仓库Git登记worktree、规范化空可选name，并中和worktree隔离会话对Bash内git命令的拒绝闸门 | `source-exec` | 是 |

`source-exec`（semantics v2）有两类站点：`tag` 是 bundle 头部注释里的 `@bytecode` ↔ `@source__`（essential），`bytecode` 是每条带 bytecode origin path 的模块记录里的 u32 length 字段。Bun v1.4.x 起决定执行源码还是 bytecode 的是后者：length 为 0 时不加载 bytecode。只翻 tag 在当前 build 上没有任何运行时效果，2.1.318 临时副本对照见 [Bun SFX 格式](bun-sfx-format.md#源码与字节码谁决定执行哪一份)。**在 Bun v1.4.x build 上，任何源码级改写都只有在 source-exec 打上之后才生效**——否则字节写入成功，运行时照旧执行原 bytecode。因此所有源码级 feature 都静态依赖 `source-exec`，见 [依赖与目标集合](#依赖与目标集合)。

`bytecode` 站点的 clean 值是 `payload_end - offset`：linked bytecode payload 布局下 Bun 正是这样序列化记录的，所以置 0 能逐字节还原，feature 仍可逆。没有 linked payload 的布局里 length 是各自的精确长度，置 0 会丢信息，这种布局报 `source_exec_bytecode_layout_unaudited` 并拒绝写入；trailer 在而结构读不懂报 `source_exec_module_graph_unparsable`；记录值既不是 clean 值也不是 0 报 `source_exec_bytecode_record_unaudited`。完全没有 Bun trailer 的输入（合成语料、非 SFX）没有 bytecode 站点，该 kind 因此声明为非 essential；只要 trailer 在，上述三种情形一律 fail closed，不会退化成「只剩 tag」。v1 留下的补丁（tag 已翻、记录未动）在当前 build 上报 `mixed`，这是如实的观测。

bytecode 站点只有在同一个窗里同时看到记录表、可选记录链与 trailer 时才能判定，而按 ±8,000 切出的候选窗会把它们拆散。JS 侧 `observe_raw_sites` 因此发出一条从记录表起点覆盖到 trailer 末尾的 graph 哨兵，使候选窗必然装下整个结构，哨兵不进入对外 substate；Python 侧不重建候选窗，直接给整段结构开一个 discovery 窗。2.1.318 上这段结构约 187KB。

打上 source-exec 后全部模块改由运行期解析，2.1.318 的 `--help` 启动从约 0.2s 变为约 0.9s。

`worktree-admission`当前有6个essential sites与1个optional `git-explicit-target` site。Claude 2.1.214不存在该Git guard，因此合法状态为optional absent；2.1.217及之后各版本present。

> **当前限制（2026-11-10 实测）**：在已装 2.1.314／2.1.316／2.1.318 上，`source-exec`、`agent-model`、`channels` 与 `session-gc` 为 clean，`draft-retention` 与 `worktree-admission` 为 `unsupported`。后两者自 2.1.247 起如此，`worktree-admission` 的站点普查为空，`channels:cap-strip` 这个 best-effort 站点同期消失而 `channels` 仍报 clean，稳定入口是 [`upstream-2-1-247-feature-regrammar`](roadmap.md#upstream-2-1-247-feature-regrammar)。上表描述的是这些 feature 的**设计形态**，不是它们在最新 build 上的当前可用性。JS 与 Python 两侧的跨版本 gate 因此各自持续变红（JS 三条、Python 两条），那是它们在正常工作。

`channels`有2个essential sites（`decision`、`feature-flag`）与2个best-effort sites（`permissions`、`cap-strip`）。`cap-strip`把能力剥离条件里的第一个析取分隔符等长翻成`&&`：因为`&&`优先级高于`||`，且`feature-flag`已被翻开，该条件塌缩为只剩era子句。也就是说它解除的是pluginSource门，而era门按与决策函数一致的设计**保留**——决策侧同样把capability与era当作受审计硬前置，不予移除。

该条件的文法按**括号配对**判定，不按右括号个数或固定字节窗口。2.1.222起上游新增第三个析取项`type==="connected"&&protocolEra==="modern"`，尾部随之从`)))delete`变成`))delete`且闭合位置越过86字节；写死这两者的旧守卫从此在每个真机build上静默失配——站点判为absent，detect仍报clean，apply少打一处却报成功。best-effort站点的缺失不改state也不改`sites>0`，所以只有按站点种类做补集断言才能发现它，见[测试与验收](testing.md)。

配对扫描器的可靠性**不来自它认识多少 JavaScript 构造**，而来自输入字母表封闭。「跳过字符串与注释」的通用写法会在合法输入上**假装读懂**：`!a()||!/[))delete]/.test(s)` 里正则字符类中的`)`被当成真闭合，紧随其后的`)delete`又被正则内容满足，于是一个守卫着`keep()`的无关条件被认成cap-strip并改写。因此两侧改为把能藏起括号的构造逐出受审计字母表——`/`、`'`、`` ` ``、`\`与全部非可打印ASCII一律计入unparsable，剩下的字母表里只有无转义的`"..."`能包住括号，配对因此在它**接受**的输入上可靠。代价是条件里出现非ASCII字符串或其它引号构造时整体unsupported，那是一句响亮的「请重新取证」。该保证的前件是**被检对象已经过Bun打包**：未经lowering的JSX（`!<A>))delete</A>`里JSX text内的`)`）能击穿这个字母表，而打包会把它变成普通调用并把那段文本塞进双引号串；补丁器若开始处理未打包的源码，这条前件必须重开。同理，翻转点正则的标识符类逐字节写死为`[A-Za-z_$][A-Za-z0-9_$]*`：`\w`在JS里只含ASCII、在Python `re`里默认按Unicode解释，同一份pattern在两侧对合法非ASCII标识符给出相反结论，而跨实现differential对这种「同名不同义」天然失明。

改用成熟 ECMAScript tokenizer **未被采纳**：Python 侧没有对应依赖，而把一份 JS lexer 在 Python 里复刻一遍，正是本条要根除的形态——两侧各自实现同一个「认识很多构造」的扫描器，然后各自留下自己的盲区。字母表收窄给出同等强度的保证，且两侧同构。

翻转点**锚定**在受审计形态`!IDENT()`之后的第一个析取分隔符，不做自由文本搜索：`(?:\|\||&&)!`只是文本匹配，会选中era子句的`&&!`或字符串字面量里的假运算符，从而把站点误判成已patched、甚至改写字符串内容。相应地，「锚点存在但条件不符受审计文法」与「该版本没有这个站点」是两个不同结论：前者报`channels_cap_strip_unparsable`并拒绝apply，绝不折叠成optional absent——折叠会让apply在一处从未写入的站点上宣告成功。同样的原则此前已用于`worktree-admission`的Git source-only anchor。

unparsable是一个**不产生站点**的信号，因此它必须自己走到窗口化探测那一步。JS候选窗曾从聚合后的对外站点视图生成，于是一个离其余站点足够远的malformed锚点被整体投影掉：full detect报unsupported，生产探测报clean。现在候选窗改读原始站点，`observe_raw_sites`为每个malformed锚点发出一个诊断哨兵专供定位；`aggregate_raw_sites`只按声明过的四类site kind投影，哨兵到不了任何对外substate。

隔离护栏由两处独立判定构成，本feature只动其中一处。`git-explicit-target` site只放开「已确证指向shared checkout的显式`-C`／`--git-dir`／`--work-tree`」这一条分支；`shell-exec-git-guard` site改写的是该判定的调用点闸门，因此其全部22条拒绝分支一并失效——其中绝大多数拒绝的理由是「无法在执行前证明命令不越界」（heredoc、复合命令、同一命令内多次出现git、运行时计算路径），而非「已证明越界」。相邻的cwd逃逸护栏不在本feature范围内，仍然生效：它拦的是Bash工具自身cwd落在shared checkout的情形。

被覆盖的是`if(<verdict>)`中的标识符，无法从站点自身恢复；解析器改从紧邻且从不被改写的`let <verdict>=r==="bash"?`声明取回该名字，reverse因此仍逐字节成立。等长恒假表达式按标识符长度取`0`、`!1`、`!!0`、`!!!1`，向量覆盖长度1、2、4以同时压住两种奇偶。

Feature 名册会增长。两边必须同步，shared store 用 feature-set digest 阻止名册或字节语义不同的实现互相消费资产。

## Feature 接口

每套实现提供同等语义：

```text
name / title / description / requires / reversible / sites
detect(full_bytes) -> status
probe_windows(reader) -> windows
detect_windows(windows) -> status
observe_substates(bytes) -> complete vector
replay_substates(clean, vector) -> expected bytes
apply(mutable_bytes) -> edit count
reverse(mutable_bytes) -> edit count  # 仅 reversible
```

状态为 `clean`、`patched`、`mixed` 或 `unsupported`。`apply` 和 `reverse` 必须先完整识别所有 essential sites，再修改任一字节；不能留下半补丁。

## Probe 不变量

Windowed probe 是性能路径，不是近似语义：

- Candidate discovery 必须证明闭合；不确定时回退 full detect。
- Source marker census 覆盖整个文件。
- Agent-model 和 channels 允许跳过 decoy，但必须枚举全部有效 sites。
- 跨窗口 feature 先合并原始 sites，再决定 identity 和 absent 占位。
- Windowed 与 full 的 state、sites、detail codes 和完整 substates 逐项相同。

`agent-model` 与 `channels` 的 `probe_windows` 返回的是一个尾部固定窗（`SCAN_TAIL_BYTES`，当前 64 MiB）。它的正当性完全来自一条**经验事实**——受审计锚点稳定落在 SEA 二进制尾部——而不是任何结构性保证，因此它是一条会过期的前件。2026-08-31 本机 installed build 只读实测，`agent-model` 锚点距文件尾分别为 2.1.247 约 37.8MB、2.1.250 约 42.5MB、2.1.251 约 32.4MB（占全文件 84.9%／81.0%／84.9%）；相对 64 MiB 的余量已从最初取证时的约 5 倍收窄到约 1.5 倍。

余量耗尽时的失效形态是**静默**的：锚点一旦越过窗口边界，窗口化探测把站点判为 absent 而不是报错，`channels` 这类 best-effort 站点连 state 都不改变。所以要修改这两个常量、或上游 bundle 布局出现大幅变动时，必须重新测量锚点位置，不能沿用旧结论。稳定入口是 [`probe-tail-window-margin`](roadmap.md#probe-tail-window-margin)。

## 依赖与目标集合

Apply 自动加入依赖并按 registry 的确定性拓扑顺序 replay。移除仍被启用 feature 依赖的基础 feature 时拒绝，不隐式级联。TUI 和 CLI 只提交最终 target set；transaction 层统一解析依赖、baseline 和写入。

全部源码级 feature（`agent-model`、`channels`、`session-gc`、`draft-retention`、`worktree-admission`）都静态依赖 `source-exec`。这条边 2026-11-05 起对 `agent-model`、`session-gc` 与 `draft-retention` 生效，此前它们声明为无依赖，依据是旧 Bun 上的临时副本 runtime oracle：彼时改源码会让 bytecode 失效、自然回落到源码，只打 `agent-model` 的副本确实生效。Bun v1.4.x 预算了源码 hash，那条证据不再适用。2.1.318 临时副本上的对照（[`exp/agent-model-runtime/run_current.py`](../exp/agent-model-runtime/run_current.py)）：只打 `agent-model` 时 Agent 工具的 `model` 仍是 enum、子请求不发出；同时打上 `source-exec` 后 `model` 变成不受限 string，`model=gpt-5.5` 的子请求真的到达 mock。

依赖改为静态而不按目标 build 决定，代价是旧 build 上也会多打一次 source-exec、启动多付一次源码解析。按 build 决定需要扩展 registry 契约，而只告警不阻止会留下「已 patched 却不生效」的状态——这正是本项目最不能接受的失效形态。

known-bad vector `incorrect-agent-source-dependency` 随之退役：它把 generation one 的 `agent-model -> source-exec` 当作缺陷，而这条依赖现在是正确的。

两侧 transaction 对「目标集合漏掉一个已启用的依赖」处理不同：JS 把目标集合闭包后执行，Python 视作移除该依赖并拒绝。公开的 TUI 与 CLI 只提交已闭包的集合，所以这一分歧不在公开边界上出现；共享 vector 也只用已闭包的请求。稳定入口是 [`transaction-unclosed-target-divergence`](roadmap.md#transaction-unclosed-target-divergence)。

## Transaction 边界

写动作始终从 matching clean baseline 重放 final target set，不逐 feature 就地叠补丁，也不信任邻接 backup。Transaction 负责：

- 平台 write gate。
- Canonical target identity。
- Cooperative lock。
- Baseline 建立与 exact replay lineage。
- 原子 temp／replace、mode 和 codesign。
- 写后 probe、完整后验和失败回滚。
- 多目标错误聚合与最高 severity exit。

CLI/TUI 不直接操作 store 或 binary bytes。

## CLI 与 TUI

显式 status／profile 始终只读。裸非 TTY 入口只读；裸 TTY 进入全功能 TUI。显式 patch、revert 和 snapshot restore 是写入口。

两个 TUI 共享行为场景：路径／feature filter、逐行切换、只切可见项的 `a`、unsupported disabled、依赖闭包、mixed replay、提交后重新 probe、再次提交和终端恢复。Screen-grid PTY oracle 验证真实布局，不只断言 ANSI bytes。

`enter` 直接执行写盘，**没有二次确认模态**——兜底由 clean baseline 的整体 revert 承担，而不是由一次「你确定吗」承担。这条选择把「按 enter 之前能否一眼看清这次会对每台二进制做什么」从体验问题抬成安全属性：没有确认兜底时，看不清就等于误操作没有兜底。承载它的呈现元素有三个，删改前须重新裁决：分组标题行内联的 pending-action badge（本台将 patch、revert、整体 revert 还是重放修复 mixed，涉及哪些 feature）、底部单行汇总里的 `checked=target`（点明勾选表示**目标态**而非增量，这条语义反直觉）、以及分组标题上的 `baseline:yes/no`（用户须在动手前知道错了能否 revert 回去）。

核心信息（feature 名与状态）必须在任何 ≥80 列终端上完整可见。因此二进制路径不占宽列，而是每台一个分组标题行（路径、版本、体积、baseline 态），feature 状态行缩进其下。这条约束由真实屏幕网格断言看守，不由 widget 状态断言看守——widget 说自己渲染了，不等于它出现在了屏幕上。

### 呈现层也是共同契约

两套 TUI 的**呈现层**同样要求一致，不只是行为一致（2026-08-31 用户裁决）。理由承接上一段：既然没有二次确认兜底，「看得清」就是安全面的一部分，那它就不能是各实现自选的风格。四项具体约定：

- **状态徽章是反显填充药丸**，不是普通文字：`CLEAN` 绿、`PATCHED` 与 `MIXED` 琥珀、`UNSUPPORTED` 红。两侧都用渲染期交换前景／背景的方式实现（Rich 的 `reverse`、Ink 的 `inverse`），因此无需知道终端背景色具体是什么，深浅主题下都成立。
- **颜色是第二通道，不是唯一通道。** 徽章里的英文词本身可读，关掉颜色后每种状态仍能区分——否则色觉受限的读者面对的就是一堆同样的方块。
- **feature 名按最长名左对齐补齐**，使状态列纵向对齐。不对齐时短名（如 `channels`）会把徽章左移，一列状态读起来是散的。
- **顶部常驻图例**列全四种状态并附 `[!] degraded` 标记；某行 feature 自身 patched 而它依赖的 feature 不是时，该行直接标出 `[!] dependency <名> not in effect`。这种「补丁打上了但运行时不生效」的状态无法从单行 state 读出来，而它恰恰是提交前最该被看见的。

这些不变量由真实屏幕网格断言看守（`test/pty/js-tui/screen_grid.py` 的 `TestPresentationParity`、`python/cc-patch/tests/test_tui_render.py`），并已用反向 mutation 验证过判别力：去掉补齐、去掉反显、令两种状态同色、去掉依赖提示，各自使对应用例按目标归因变红。

## Interop 发布门

发布矩阵至少覆盖：

1. JS 建 baseline，Python 消费；反向同样成立。
2. 一边 patch channels，另一边追加 agent-model，再交替移除并 revert all。
3. Snapshot save/list/restore/rm 双向消费。
4. Shared lock contention 和显式 stale cleanup。
5. Same-version different-build 拒绝。
6. JSON schema、错误 code 和 exit severity 一致。
7. 两边对真实安装 binary 做只读 probe 差分。
8. 临时副本 runtime oracle 和逐字节 revert。
9. 两套 TUI 运行相同 PTY 场景。

同实现 round-trip 和“两侧各自单测全绿”不能替代跨实现 E2E。

## False-Green 防线

- Frozen golden 不在日常测试中由被测实现生成。
- Known-bad fixtures 必须继续击败归档的一代实现。
- Normalization 只能去除时间、临时根、PID、hostname 等无关噪音；不得删除 state、sites、details、hash、code 或 boundary identity。
- Clean checkout 从 committed HEAD 安装依赖并跑完整 suite。
- Runtime oracle 缺前置条件时大声跳过，不伪造通过。
- 每个正样本先机械证明被检结构存在，避免空跑。

## 接纳一个新版本 variant

上游改写受审计文法时，正确处置是重新取证并新增一个 audited variant，不是放宽守卫。2.1.226 把 Agent model schema 从接收者链 `receiver.enum([...])` 改成独立 helper factory 调用，双实现因此同时支持旧 39 字节 receiver-chain 与新 37 字节 helper-factory core；新 variant 动态保留 enum／string helper 并可 byte-exact reverse，`agent-model.semantics_version` 相应升级为 2。

2.1.314 起上游把 enum 数组提升成另一个 chunk 导出的常量，schema 变为 `model:B(cFi).optional()`。这个 hoisted variant 的 clean core 只有 `E(C)`，容不下前两种 variant 那样在注释里保住原 helper 名的 patched 形态，所以它写成同一对象里 `description:` 所用的 string helper 调用加 ASCII 空格补齐（`o()   `）。至少要有一个补齐空格，否则 patched 形态与上游原生的 string schema 无法区分，那种情形按未审计处理。E 与 C 都不出现在 patched 字节里，`reverse` 因此拒绝（`substate_unreplayable`），还原只能经 matching clean baseline 重放——这是用户明确接受的取舍。常量 C 的内容不在审计范围内：它定义在另一个 chunk，验证它要扫整个文件，而无论它是什么，patched 后的 schema 都是 string。`agent-model.semantics_version` 相应升级为 3。

接纳过程本身有一个**字节测试全都看不见**的陷阱：等长填充必须落在注释**内部**。`string()/* any model ....*/` 合法，而把填充放到注释之后会拼出 `$()/*$r*/....optional()`——连续裸点后接标识符不是合法 JavaScript。字节 roundtrip、golden 比对与向量断言对此全部不敏感，因为它们只比字节，而两种写法字节数相同。唯一能证伪它的 oracle 是**让补丁后的源码真的被解析**，所以接纳一个新 variant 时必须同时打上 `source-exec` 并真正启动该二进制。反向 mutation 已实测：注释外填充使真实 2.1.226 启动即报 `SyntaxError: Unexpected token '...'`，注释内填充正常输出版本号。

## 待改进事项

- 两侧 transaction 对未闭包、且漏掉已启用依赖的目标集合处理不同。
- Windows 和 macOS production write gate 等待平台证据。
- 完整真实大小 clean build 的双实现交替 smoke 尚未成为常规 deterministic gate。
- 尾窗假设的余量正在收窄，见上文 [Probe 不变量](#probe-不变量)。

稳定入口分别为 [`transaction-unclosed-target-divergence`](roadmap.md#transaction-unclosed-target-divergence)、[`platform-windows-runtime`](roadmap.md#platform-windows-runtime)、[`platform-macos-codesign`](roadmap.md#platform-macos-codesign)、[`real-size-alternating-smoke`](roadmap.md#real-size-alternating-smoke) 和 [`probe-tail-window-margin`](roadmap.md#probe-tail-window-margin)。

## 相关文档

- [Shared store](shared-store.md)
- [Contract 资产](contracts.md)
- [平台支持](platform-support.md)
- [CLI 参考](cli-reference.md)
