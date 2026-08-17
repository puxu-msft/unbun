# Claude Code 双实现补丁管理器

| 属性 | 值 |
|---|---|
| 本文回答 | JavaScript 与 Python 补丁器如何独立实现同一产品行为 |
| 权威范围 | Feature、probe、依赖、transaction、CLI/TUI 边界和互操作不变量 |
| 不负责 | Shared store 字段定义、平台证据细节、历史实施流水 |
| 最近核对 | 2026-08-08 |
| 核对依据 | `lib/patch/`、`python/cc-patch/src/cc_patch/`、`contract/`、`test/interop/` |

## 两套第一等实现

- JavaScript/Bun 入口：`unbun cc`，TUI 使用 Ink。
- Python 入口：`ccpatch`，TUI 使用 Textual。

两边分别拥有 feature、probe、dependency closure、store、lineage、transaction、CLI、JSON 和 TUI 核心。它们不 import、执行或通过 subprocess 调用对方核心。共享的是规格、schemas、vectors、golden、磁盘协议和公开进程边界测试。

结果不一致时，任何一边都不自动成为真相。使用独立 fixture、真实二进制只读事实、runtime oracle 或已冻结规格裁决。

## 当前 Feature

| Feature | 作用 | 依赖 | 可逆性 |
|---|---|---|---:|
| `source-exec` | 等长切换 Bun source marker | 无 | 是 |
| `agent-model` | 把受审计 model enum core 等长替换为 `string()` | 无 | 是 |
| `channels` | 保留 capability check，解除后续注册门禁 | `source-exec` | 否 |
| `session-gc` | 停止 retention cutoff 和其它会话 image-cache 清理 | 无 | 是 |
| `draft-retention` | 停止草稿 sweep 并解除读取 TTL | 无 | 是 |
| `worktree-admission` | 允许进入同仓库Git登记worktree、规范化空可选name，并中和worktree隔离会话对Bash内git命令的拒绝闸门 | `source-exec` | 是 |

`worktree-admission`当前有6个essential sites与1个optional `git-explicit-target` site。Claude 2.1.214不存在该Git guard，因此合法状态为optional absent；2.1.217及之后各版本present。

`channels`有2个essential sites（`decision`、`feature-flag`）与2个best-effort sites（`permissions`、`cap-strip`）。`cap-strip`把能力剥离条件里的第一个析取分隔符等长翻成`&&`：因为`&&`优先级高于`||`，且`feature-flag`已被翻开，该条件塌缩为只剩era子句。也就是说它解除的是pluginSource门，而era门按与决策函数一致的设计**保留**——决策侧同样把capability与era当作受审计硬前置，不予移除。

该条件的文法按**括号配对**判定，不按右括号个数或固定字节窗口。2.1.222起上游新增第三个析取项`type==="connected"&&protocolEra==="modern"`，尾部随之从`)))delete`变成`))delete`且闭合位置越过86字节；写死这两者的旧守卫从此在每个真机build上静默失配——站点判为absent，detect仍报clean，apply少打一处却报成功。best-effort站点的缺失不改state也不改`sites>0`，所以只有按站点种类做补集断言才能发现它，见[测试与验收](testing.md)。

配对扫描器的可靠性**不来自它认识多少 JavaScript 构造**，而来自输入字母表封闭。「跳过字符串与注释」的通用写法会在合法输入上**假装读懂**：`!a()||!/[))delete]/.test(s)` 里正则字符类中的`)`被当成真闭合，紧随其后的`)delete`又被正则内容满足，于是一个守卫着`keep()`的无关条件被认成cap-strip并改写。因此两侧改为把能藏起括号的构造逐出受审计字母表——`/`、`'`、`` ` ``、`\`与全部非可打印ASCII一律计入unparsable，剩下的字母表里只有无转义的`"..."`能包住括号，配对因此在它**接受**的输入上可靠。代价是条件里出现非ASCII字符串或其它引号构造时整体unsupported，那是一句响亮的「请重新取证」。该保证的前件是**被检对象已经过Bun打包**：未经lowering的JSX（`!<A>))delete</A>`里JSX text内的`)`）能击穿这个字母表，而打包会把它变成普通调用并把那段文本塞进双引号串；补丁器若开始处理未打包的源码，这条前件必须重开。同理，翻转点正则的标识符类逐字节写死为`[A-Za-z_$][A-Za-z0-9_$]*`：`\w`在JS里只含ASCII、在Python `re`里默认按Unicode解释，同一份pattern在两侧对合法非ASCII标识符给出相反结论，而跨实现differential对这种「同名不同义」天然失明。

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

## 依赖与目标集合

Apply 自动加入依赖并按 registry 的确定性拓扑顺序 replay。移除仍被启用 feature 依赖的基础 feature 时拒绝，不隐式级联。TUI 和 CLI 只提交最终 target set；transaction 层统一解析依赖、baseline 和写入。

`agent-model -> source-exec` 已被真实临时副本 runtime oracle 证伪。`channels -> source-exec` 仍按保守 contract 保留，必要性尚未获得同等级独立行为证据。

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

## 待改进事项

### Claude 2.1.226 新版本接纳

2.1.226把Agent model schema从接收者链`receiver.enum([...])`改成独立helper factory调用。双实现现同时支持旧39字节receiver-chain与新37字节helper-factory core；新variant动态保留enum／string helper并可byte-exact reverse，`agent-model.semantics_version`相应升级为2。真实2.1.226副本apply→reverse后SHA逐字节等于原件。

等长填充必须落在注释**内部**。`string()/* any model ....*/`合法，而把填充放到注释之后会拼出`$()/*$r*/....optional()`——连续裸点后接标识符不是合法JavaScript。字节roundtrip、golden比对与向量断言对此全都不敏感：它们只比字节。唯一能证伪的oracle是让补丁后的源码真的被解析，因此接纳一个新variant时必须同时打上`source-exec`并真正启动该二进制。反向mutation已实测：注释外填充使真实2.1.226启动即报`SyntaxError: Unexpected token '...'`，注释内填充正常输出版本号。

### 其它证据缺口

- `channels -> source-exec` 的必要性需要独立 channel 行为 oracle。
- Windows 和 macOS production write gate 等待平台证据。
- 完整真实大小 clean build 的双实现交替 smoke 尚未成为常规 deterministic gate。

稳定入口分别为 [`channels-source-exec-dependency`](roadmap.md#channels-source-exec-dependency)、[`platform-windows-runtime`](roadmap.md#platform-windows-runtime)、[`platform-macos-codesign`](roadmap.md#platform-macos-codesign) 和 [`real-size-alternating-smoke`](roadmap.md#real-size-alternating-smoke)；历史来源保留在 agents archive。

## 相关文档

- [Shared store](shared-store.md)
- [Contract 资产](contracts.md)
- [平台支持](platform-support.md)
- [CLI 参考](cli-reference.md)
