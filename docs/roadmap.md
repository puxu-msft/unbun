# unbun 路线图与待改进事项

| 属性 | 值 |
|---|---|
| 本文回答 | 哪些事项仍开放、证据是什么、下一动作和验收 oracle 是什么 |
| 权威范围 | 全项目唯一 improvement registry |
| 不负责 | 已关闭缺陷历史、当前架构全文、一次性任务清单 |
| 最近核对 | 2026-08-06 |

## 状态词

- `open`：证据足以据此行动，下一步可执行。
- `blocked`：目标成立，但缺平台、fixture、授权或先决决定。
- `deferred`：当前不实施，带现象触发的 observation endpoint。
- `needs-decision`：存在会改变契约或用户可观察行为的真实分叉。
- `unverified`：只有可疑观察，尚无同题 failure scenario／oracle。
- `closed`／`not-a-defect`：只在来源归档中保留，不占当前路线图。

## 平台证据

### `platform-windows-runtime`

| 字段 | 值 |
|---|---|
| statement_kind | `platform-evidence` |
| state | `blocked` |
| topic | `dual-patch-manager` |
| 当前行为 | PE32+ parser 和 synthetic exact replay 已证明；production implementation 存在；真实 Windows runtime 未运行，write gate 为 `disabled-pending-runtime` |
| 临时边界 | Windows target mutation 保持禁用；store-only 操作不受该 gate 管理 |
| 下一动作 | 在 Windows 主机运行双向 baseline/snapshot/lock、real temporary Claude runtime、binary-in-use quarantine 和逐字节 revert |
| acceptance_oracle | 两套公开 CLI 交替写同一 temporary target/store，错误和最终 bytes 一致；原件 hash 不变 |
| source_backlinks | `CC-P1`、platform vector |

### `platform-macos-codesign`

| 字段 | 值 |
|---|---|
| statement_kind | `platform-evidence` |
| state | `blocked` |
| topic | `dual-patch-manager` |
| 当前行为 | Thin Mach-O parser 和 synthetic normalization proven；真实 ad-hoc codesign equivalence 未证明，gate 为 `disabled-not-proven` |
| 临时边界 | macOS target mutation 保持禁用 |
| 下一动作 | 在 macOS 对同一 clean temporary binary 比较原签名、移签名、patch、ad-hoc resign、revert 和 failure rollback |
| acceptance_oracle | 两侧归一化 bytes、feature states、lineage 和可执行后验一致 |
| source_backlinks | `CC-P2`、platform vector |

## Feature 与兼容性

### `channels-source-exec-dependency`

| 字段 | 值 |
|---|---|
| statement_kind | `needs-decision` |
| state | `blocked` |
| topic | `dual-patch-manager` |
| 当前行为 | Contract 保留 `channels -> source-exec`；必要性没有同等级 channel 注册行为证据 |
| 临时边界 | 保守保留依赖，不据未证明观察移除 |
| 下一动作 | 用隔离 channel endpoint 和 clean temporary Claude 比较 channels-only 与 channels+source-exec 的注册和消息流 |
| acceptance_oracle | Capability registration 和受控消息流直接证明有／无依赖，不以 marker 状态替代 |
| source_backlinks | `CC-P3`、source-exec runtime findings |

### `claude-2-1-222-channels-variant`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `implemented` |
| topic | `dual-patch-manager` |
| failure_scenario | 只读 probe Claude 2.1.222 时，`channels` 返回 `unsupported`、sites=0、`channels_decision_site_missing`；其它四个 feature 均支持 |
| evidence_revision | installed Claude 2.1.222，2026-08-06；JS/Python 全 registry cross-version tests 独立收敛 |
| 当前观测 | 2026-08-17 复测：该 failure_scenario **不再复现**。`helper-capability-era-v1` 变体已落地，JS 对 2.1.222 报 `clean`、sites=4、details 为空；2.1.226／2.1.231／2.1.233 同样 clean。**未由本轮验证**的是 `AC-WA-00` 里「两套公开 CLI 能在临时副本建立 baseline」这一条腿，故不标 settled |
| 临时边界 | 2.1.222 上禁止应用或恢复 channels；不得把 decision site 降为 optional |
| 下一动作 | 补齐 `AC-WA-00` 未验证的 CLI baseline 腿后再收口；不得以「探测已 clean」替代该证据 |
| acceptance_oracle | `AC-WA-00`：JS/Python full/windowed 对 2.1.222 报 clean、sites>0，details/substates 一致；patched variant 保留 capability + era 前置；三项定向 mutation 归因变红；两套公开 CLI 能在临时副本建立 baseline |
| source_backlinks | `migration-found-claude-2-1-222-channels`；实现见 `lib/patch/targets/claude/site-grammar.mjs` 与 `python/cc-patch/src/cc_patch/features/` |

### `channels-cap-strip-era-disjunct`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `implemented` |
| topic | `dual-patch-manager` |
| failure_scenario | `channels:cap-strip` 在 2.1.222 起的**每个**真机 build 上判为 absent。上游给能力剥离条件新增第三个析取项 `type==="connected"&&protocolEra==="modern"`，尾部从 `)))delete` 变成 `))delete`，闭合位置也从 80 字节内推到 86 字节；两侧写死这两者的守卫同步失配。因为它是 best-effort 站点，detect 仍报 clean、`sites>0` 仍成立，apply 少打一处却报成功 |
| evidence_revision | 2026-08-17，installed 2.1.222／2.1.226／2.1.231／2.1.233 只读实测；修复前 sites=3、cap-strip absent，修复后 sites=4，两侧偏移逐字节一致 |
| 根因 | 守卫用「右括号个数 + 固定字节窗口」代替文法。两侧常量逐字相同，differential 同步失明；全部夹具按旧形态构造，所以两侧测试对该缺陷零鉴别力——还原旧实现后既有 channels 测试仍 15 pass / 0 fail |
| 修复 | 两侧改为从锚点括号做配对匹配，闭合后要求紧跟 `)delete`；翻转点**锚定**受审计形态 `!IDENT()` 之后的第一个析取分隔符，而不是自由搜索 `(?:\|\||&&)!`——自由搜索会选中 era 子句的 `&&!` 或字符串字面量里的假运算符。「锚点在但条件不符文法」与「该版本没有该站点」分开：前者报 `channels_cap_strip_unparsable` 并拒绝 apply，不折叠成 optional absent。契约向量新增 `cap_strip_era_clean`／`cap_strip_era_patched`，跨版本 gate 改为按站点种类对最新已装 build 做补集断言，版本按数字段排序 |
| acceptance_oracle | 还原旧实现后，JS 新用例、Python 新用例与跨版本 gate 三处按目标归因变红；把翻转点退回自由搜索、或去掉 unparsable 分支，对应负样本各自变红；修复后两侧全量、契约完整性与干净检出通过 |
| 已知边界 | cap-strip 解除的是 pluginSource 门；era 门按与决策函数一致的设计保留，不由本站点中和。条件体扫描上限 4096 是资源上限，超限按 unparsable 处理而非 absent |
| 判据沉淀 | best-effort 站点的缺失不改 state 也不改 `sites>0`，因此**只有按站点种类做补集断言**才看得见它消失。「锚点存在而文法读不懂」必须与「该版本没有该站点」分成两个结论；把前者折叠成后者，会让 apply 在从未写入的站点上宣告成功。该原则此前已由 `worktree-admission:git-explicit-target` 确立，本轮扩展到 cap-strip |
| source_backlinks | `lib/patch/targets/claude/channels.mjs`、`python/cc-patch/src/cc_patch/features/channels.py`、`test/patch/cross-version-anchors.test.mjs` |

### `channels-cap-strip-scanner-soundness`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `implemented` |
| topic | `dual-patch-manager` |
| failure_scenario | 三条，全部由独立对抗复核在 `e7eb624` 上实测给出。① 上一轮换用的「跳过字符串与注释」通用扫描器会**假装读懂**：合法的 `["claude/channel"]&&(!a()||!/[))delete]/.test(s)))keep()` 里，正则字符类中的 `)` 被当成真闭合，紧随其后的 `)delete` 又被正则内容满足，于是一个守卫着 `keep()` 的无关条件被认成 cap-strip 并改写，事后探测继续报 patched。② 「锚点在而条件读不懂」不产生站点，而 JS 候选窗是从**已成功解析的站点**生成的，因此一个离其余站点 30000 字节以上的 malformed 锚点被整体投影掉：full detect 报 unsupported，生产的 `probeClaudeBinary` 报 clean，且与 Python（把该锚点列进 discovery anchors）分歧。③ 翻转点正则的 `\w` 在两侧外延不同（JS 只含 ASCII，Python `re` 默认按 Unicode），合法标识符 `µ` 上 JS 报 unsupported、Python 报 clean；同一个类还排除了合法首字符 `$`、放进了非法的数字首字符 |
| evidence_revision | 2026-08-17，复核在 `e7eb624` 上给出三条 major 并附可复现反例；修复后 installed 2.1.222／2.1.226／2.1.231／2.1.233 只读实测四个 build 均 `channels clean/4`，两侧 cap-strip 偏移逐字节一致（282294587／290386613／300351855／313029277） |
| 根因 | ① 把「认识更多 JavaScript 构造」当成扫描器可靠性的判据。通用扫描器的正确性取决于它认识**全部**能藏起括号的构造，而它不认识正则字面量——一条合法上游改动即可让它静默误配。② 诊断信号在投影层被丢弃：`aggregate_raw_sites` 只按声明过的四类 site kind 投影，而候选窗读的正是这份投影后的对外视图。③ 两侧使用**看起来相同**的 `\w`，实际是两个字符类；跨实现 differential 因此对该维同步失明 |
| 修复 | ① 扫描器改为**把能藏起括号的构造逐出受审计字母表**：`/`、`'`、`` ` ``、`\` 与全部非可打印 ASCII 一律计入 unparsable，剩下的字母表里只有无转义的 `"..."` 能包住括号，配对因此在它**接受**的输入上可靠，而不是「大部分情况够用」。② `candidateRanges` 改读**原始**站点：`rawRecords` 为每个 malformed 锚点发出一个诊断哨兵，让候选窗必然覆盖它；哨兵不进 `aggregate_raw_sites`，对外 substate 不变。③ 两侧标识符类逐字节写死为 `[A-Za-z_$][A-Za-z0-9_$]*`。契约向量新增 `cap_strip_unparsable`（8 条，来自复核而非实现者）、`cap_strip_nested_call_clean` 与 `cap_strip_dollar_ident_clean` |
| acceptance_oracle | 六次反向 mutation 按目标归因变红：删掉字母表禁令（JS 2 条 / Python 3 条按用例名）、把候选窗退回聚合视图（probe 平价用例）、把标识符类退回 `\w`（`$` 开头用例，两侧各一条）、删掉非 ASCII 拒绝（`non_ascii_string` 用例，两侧各一条）。修复后 JS 585 pass / 2 skip / 0 fail、Python 570 passed、prose gate `0 blocking / 0 unledgered / 0 stale / 0 immutable mismatches` |
| 未采纳 | 复核建议给 `replay_substates` 补一道 unparsable 拒绝、并让 lineage 在 `observe_substates` 前先核 detect。两条都**打不中靶子**，理由是穷举而不是权衡：baseline 侧 cap-strip 形态 `{real, absent}` × desired 向量 `{real, absent}` 四种组合，两侧结果逐字一致——两处 real/absent 错配已被 `validateReplay` 的站点身份绑定拒绝（`substate_unreplayable: site identity mismatch at index 3`），real/real 是正常重放，absent/absent 是**不写该站点**的自反重放，不是错配；新增的全局拒绝只会把这次合法 no-op 换个错误码。全局 fail-closed 由另外两处承担：生产写路径（JS `replayTarget`、Python `_write`）逐 feature 走 `apply`，而 baseline 建立前 JS `manifests.mjs` 的 `statesEqual(manifest.states, cleanStates())` 与 Python `_validate_clean_baseline()` 都要求逐 feature clean，unsupported 的 build 根本进不了 lineage。**我最初写的理由（「否则文法漂移的 build 连 agent-model 都验不了 lineage」）是错的**：那条可用性本来就不存在，是复核查出来的。已改为钉住既有身份绑定的回归用例，两侧各一条。复核建议改用成熟 ECMAScript tokenizer 亦未采纳：Python 侧无对应依赖，而把 JS lexer 在 Python 里复刻一遍正是本条要根除的形态；字母表收窄给出同等强度且两侧同构，复核独立证伪后确认「在 Bun 编译产物这个表面上找不到能在允许字母表内藏起括号的合法构造」 |
| 已知边界 | 受理字母表被刻意收窄到已在真机 build 上审计过的那一份：条件里出现非 ASCII 字符串、单引号串、模板串或正则，一律整体 unsupported。那是一句响亮的「请重新取证」，不是静默误配，但它确实是一次可用性成本。字母表的**前件是被检对象已经过 Bun 打包**：复核构造出的未 lowering JSX（`!<A>))delete</A>`）能击穿它，而打包会把 JSX 变成普通调用并把那段文本塞进双引号串。观察终点：本补丁器若开始处理未打包的源码，该前件立刻失效，必须重新取证 |
| 判据沉淀 | **「认识更多构造」不是扫描器可靠性的判据，「输入字母表封闭」才是。** 通用扫描器的失效模式是**假成功**，而 unparsable 分支只挡得住它知道自己失败的那一半。第二条：**诊断信号必须活在它要影响的那条路径上**——投影层按对外 schema 丢弃未声明的 kind 是对的，所以需要该信号的消费方（候选窗）必须读投影**之前**的原始记录。第三条：**两侧写法相同不等于语义相同**，跨实现 differential 对「同名不同义」的构造天然失明，必须逐字节写死而不是依赖各自语言的默认字符类 |
| source_backlinks | `lib/patch/targets/claude/channels.mjs`、`lib/patch/targets/claude/probe.mjs`、`python/cc-patch/src/cc_patch/features/channels.py`、`contract/vectors/feature-claude-v1/fixtures/channels-input.json` |

### `clean-gate-tracked-file-roster`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `implemented` |
| topic | `tooling` |
| failure_scenario | `scripts/clean-checkout-gate.sh --runs 2` 在干净检出上第一轮全绿、第二轮红在 `prose-wrap detector > detects modified, missing, and newly tracked immutable data`，且报的是被检对象「新增了受保护数据」。实际原因是闸门自己跑出来的产物：第一轮的 interop 用例经 `uv run` 在副本内生成 `__pycache__/*.pyc` 与 `.pytest_cache/*`，第二轮把它们算进了 immutable 集合 |
| evidence_revision | 2026-08-17，`/tmp/unbun-clean-MMODCZ` 实测：immutable 条目 480 对基线 384，多出的 96 条全部是 `__pycache__/` 与 `.pytest_cache/` 路径 |
| 根因 | `trackedFiles()` 在没有 `.git` 的副本里回退到**遍历文件系统**，而遍历与 `git ls-files` 不是同一个集合——它照单全收 `.gitignore` 掉的构建产物。回退路径在本仓（有 `.git`）永远不执行，因此这个分歧只在闸门里显形，而闸门恰恰是唯一使用它的地方 |
| 修复 | 名册改由**抽取方在抽取时导出**：闸门用 `git ls-tree -r --name-only HEAD` 从被抽取的 revision 现算一份，写到检出之外的日志目录并经 `UNBUN_PROSE_TRACKED_FILES` 传入。它是导出物不是维护物，用完即弃，不存在需要同步的第二真相。遍历式回退**删除**：两者都拿不到时大声失败——一个安静给出错误文件集合的检查器比没有检查器更糟，而这正是本条的成因 |
| acceptance_oracle | 删掉名册分支后，`takes an exported roster when there is no git index, and refuses to guess otherwise` 按名变红；`enumerates tracked files, never build output that git ignores` 先机械确认 `__pycache__` 真的在磁盘上再断言名册里没有它。端到端：`--runs 2` 的干净检出两轮全绿 |
| 判据沉淀 | 与闸门此前踩过的 `.gate-logs` 污染是**同一形态深了一层**：那次是闸门把自己写的日志当成被检对象的缺陷，这次是把自己跑出来的构建产物当成缺陷。两次都不是被检对象有问题，而闸门给出的信号看起来完全一样。**只在闸门里执行的回退分支等于没有测试覆盖**，所以它要么被删掉，要么由闸门本身端到端跑到 |
| source_backlinks | `scripts/prose-wrap.mjs`、`scripts/clean-checkout-gate.sh`、`test/prose-wrap.test.mjs` |

### `real-size-alternating-smoke`

| 字段 | 值 |
|---|---|
| statement_kind | `platform-evidence` |
| state | `deferred` |
| topic | `dual-patch-manager` |
| 当前行为 | 完整交替矩阵使用 deterministic frozen fixture；真实大小 binary 只覆盖只读差分和 agent-model temporary runtime |
| 下一动作 | 获得可安全复制的当前 clean build后，在 temporary store跑channels→agent-model→移除channels→revert all |
| acceptance_oracle | 两套 CLI 全程交替，最终逐字节等于 clean；记录 wall clock、RSS和原件hash |
| observation_endpoint | 出现真实大小 fixture 或 synthetic 与真实 I/O 行为分歧时执行 |
| source_backlinks | `CC-P4` |

### `worktree-admission`

| 字段 | 值 |
|---|---|
| statement_kind | `feature-delivery` |
| state | `implemented` |
| topic | `worktree-admission` |
| failure_scenario | pinned working-directory 会话或已进入 worktree 的会话调用 `EnterWorktree(path)` 切入同仓库 `.worktree/*` 时，即使目标已由 `git worktree list` 登记且结构完整，仍因不在 `.claude/worktrees/` 被拒绝；worktree-isolated Bash guard还会把合法linked-worktree administrative `--git-dir`误判为shared checkout重定向 |
| 当前边界 | 5个essential sites覆盖空name、managed-root、managed-location、permission与tool prompt；optional `git-explicit-target`在2.1.217+放开`git -C`／`--git-dir`／`--work-tree`／`--bare`显式目标，2.1.214为absent。Shell `cd`、`env -C`、Git环境变量注入与无法解析的复杂命令护栏保留 |
| 当前结果 | 双实现与五版本probe通过；deterministic mock、billed真实模型选择与Git guard正负行为E2E通过；live 2.1.222为6-site patched SHA `c09bcfad…`，matching clean baseline SHA `10caae8f…`，旧5-site activation manifest已按`feature_set_mismatch`进入quarantine |
| acceptance_oracle | 合法Git registered worktree自动进入；无效路径按真实谓词直接拒绝；4种explicit Git targeting在patched子进程成功而shell chdir负控仍拒绝；JS/Python exact replay一致；live binary可从matching baseline恢复 |
| 后续触发 | 第二个真实 provider 出现时新增独立 adapter；第二个需要动态 cassette 选择的场景出现时再设计通用 matcher |
| source_backlinks | `docs/agents/worktree-admission/spec.md` |

### `split-monolithic-coverage-cliff`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `open` |
| topic | `bun-sfx-tooling` |
| failure_scenario | `splitModules` 的三条判别力最强的用例（`M2 discriminant` 高频 body-local memoizer 不得被认成 helper、`E5` 每模块内容哈希的确定性、`split：写 per-module 文件 + index.json`）都要真机**单体形态**的 app bundle 才跑得起来。claude 2.1.247 起入口改为代码分割 ESM shim，这些用例在任何装了新版 claude 的机器上一律 skip，且随版本推进不会自愈。2026-08-31 本机实测：4 条已全部跳过，`splitModules` 在现代机器上只剩合成用例的覆盖 |
| evidence_revision | 2026-08-31，本机 installed 2.1.247／2.1.250／2.1.251 均为代码分割形态；`bun test test/split.test.mjs test/cli-split.test.mjs` 报 4 skip |
| 根因 | 判别力资产依赖**真机语料**：M2 靠 205 实测的 6 个高频 memoizer lookalike（Se×749、Ve×189、ar×164…）才有非空性，合成 `smallBundle` 造不出这种频率分布。形态门本身是正确处置（不该让用例在不适用的形态上假装通过），问题是没有替代品 |
| 临时边界 | 形态门已把跳过理由打到 stderr（区分「读不到二进制」与「读到了但不是单体形态」），一次真实回归不会再被静默吞成 skip。合成用例与「代码分割入口必须被拒绝并指路」的正面用例恒可跑 |
| 下一动作 | 留存一份单体形态的真机 app bundle 作 fixture（需确认许可与体积代价，claude ≤2.1.217 的入口约 18MB）。**「自建单体 fixture」这条路已被实证排除**：`bun build --compile` 不带 `--splitting` 产出的是扁平 ESM bundle 而非 `@bun-cjs` IIFE，CJS 输入也造不出，用 bun 1.3.14 无论怎么造都复刻不出那种 wrapper —— 「单体」与「有 wrapper」是两件事。若真机 bundle 也留不下来，则明确接受 `splitModules` 只保合成覆盖，并把 M2／E5 的判据沉淀写进文档，使其在未来重写时不被当作无来由的复杂度删掉 |
| acceptance_oracle | 选定路径后，M2／E5 两条用例在**不依赖本机装了哪个 claude** 的前提下可跑，且对应的反向 mutation（把顶层作用域判据退化成全深度扫描、把 hash 退回 (kind,bytes)）仍按目标归因变红 |
| observation_endpoint | 下一次要修改 `lib/split.mjs` 的 helper 识别或 hash 语义时立即触发——那时没有真机语料兜底，改动的正确性无从验证 |
| source_backlinks | `test/split.test.mjs`、`test/cli-split.test.mjs`、`.dev/docs/tmp/2026-08-31-review-extract-multiblob-opus.md` 的 F4 |

## 跨实现语义

### `boundary-input-contract`

| 字段 | 值 |
|---|---|
| statement_kind | `needs-decision` |
| state | `open` |
| topic | `repository-review` |
| failure_scenario | 无效路径、目录、垃圾 bytes 等边界输入下，两套公开入口的 exit、`probe_error` 和 feature projection 存在分歧 |
| 当前建议 | 以结构化 `probe_error` 和 schema 已留字段为候选方向；不能由任一实现既有行为自动成为规范 |
| 下一动作 | 冻结边界输入 differential corpus，逐项决定统一语义，再双侧实现 |
| acceptance_oracle | 每个 corpus case 的 JSON shape、code、exit 和是否写盘双侧一致，known-bad mutation能击穿 |
| source_backlinks | `L4-02`、`L4-06/07` |

### `windows-store-root-validation`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `open` |
| topic | `repository-review` |
| 当前行为 | Review 记录 win32 store root 校验仍需对账 |
| 下一动作 | 用 Windows path vectors 和公开 store root command复现，区分 parser实现与 platform runtime缺口 |
| acceptance_oracle | Drive/UNC/Unicode/未展开变量输入双侧同结果；真实 Windows host复核 platform-specific 行为 |
| source_backlinks | `L4-06` |

## 性能与稳定性

### `write-memory-amplification`

| 字段 | 值 |
|---|---|
| statement_kind | `unverified` |
| state | `open` |
| topic | `repository-review` |
| 观察 | 250MB 写事务曾观测约 3.48GB 峰值 RSS，约 13 倍放大 |
| 分量 | 单机历史测量，足以建立性能调查，不足以断言当前根因或所有平台表现 |
| 下一动作 | 在固定 fixture 下分段测 reader、baseline copy、replay、temp、post-verify 的 allocation/RSS；区分并发和缓存 |
| acceptance_oracle | 可重现实验定位主要分配阶段；优化后结果 bytes和rollback语义不变，峰值有明确回归阈值 |
| source_backlinks | `L3B-11` |

### `extract-beautify-memory`

| 字段 | 值 |
|---|---|
| statement_kind | `maintenance` |
| state | `deferred` |
| topic | `bun-sfx-tooling` |
| 当前行为 | Raw reader已按需读取；extract峰值仍由esbuild beautify完整物化大app主导 |
| 下一动作 | 评估惰性／流式输出或可选跳过beautify，不改变extract权威app bytes |
| observation_endpoint | 用户报告内存压力，或更大bundle使当前流程无法完成 |
| acceptance_oracle | 同一app输出可解析、manifest相同、峰值降低；失败显式传播 |
| source_backlinks | `P4` remaining option |

### `experimental-pty-flake`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `open` |
| topic | `repository-review` |
| failure_scenario | `exp/js-tui-poc/pty.test.mjs` 在全量并发下历史上约1/3偶发失败，单独连跑5/5通过；它被顶层 `bun test` 扫入发布判据 |
| 临时边界 | 单次全量绿不能作为无条件时序证据；生产PT​​Y suite与PoC suite分开报告 |
| 下一动作 | 复现并记录缺失screen state／进程时序，决定隔离测试还是修等待条件，不能只增timeout |
| acceptance_oracle | 全量并发和单独重复均稳定；positive control仍能打红，终端恢复不退化 |
| source_backlinks | L4 merged review flake |

## 已关闭的性能选择

- Full binary reader 已改为 mmap 主、pread 回落；不是开放路线图项。
- Oxc eager AST 在当前 Bun工具端到端比Acorn慢，lazy/raw transfer在Bun不可用；保留Acorn是已评估决定，不是待办。

## 新事项登记规则

新增条目必须给稳定 ID、statement kind、state、failure scenario或缺失的证据环、临时边界、下一动作、acceptance oracle和来源 backlinks。只有标题或“以后优化”不构成可执行路线图。
