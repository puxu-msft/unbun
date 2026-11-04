# unbun 路线图与待改进事项

| 属性 | 值 |
|---|---|
| 本文回答 | 哪些事项仍开放、证据是什么、下一动作和验收 oracle 是什么 |
| 权威范围 | 全项目唯一 improvement registry |
| 不负责 | 已关闭缺陷的历史、当前架构全文、一次性任务清单 |
| 最近核对 | 2026-11-04 |

本文只登记**尚未办结**的事项。一个条目到达终态（做完，或明确放弃）时，它的判据沉淀搬进对应活文档，条目本身从这里消失——否则「现在还有什么没完」会退化成对每一行的重新裁定，而真正开着的项会被扫过去。

## 状态词

- `open`：证据足以据此行动，下一步可执行。
- `blocked`：目标成立，但缺平台、fixture、授权或先决决定。
- `deferred`：当前不实施，带现象触发的 observation endpoint。
- `needs-decision`：存在会改变契约或用户可观察行为的真实分叉，须由用户裁决。
- `unverified`：只有可疑观察，尚无同题 failure scenario 或 oracle。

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
| source_backlinks | `contract/vectors/platform-writes-v1.json`、`docs/platform-support.md` § Windows 完成条件 |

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
| source_backlinks | `contract/vectors/platform-writes-v1.json`、`docs/platform-support.md` § macOS 完成条件 |

### `real-size-alternating-smoke`

| 字段 | 值 |
|---|---|
| statement_kind | `platform-evidence` |
| state | `deferred` |
| topic | `dual-patch-manager` |
| 当前行为 | 完整交替矩阵使用 deterministic frozen fixture；真实大小 binary 只覆盖只读差分和 agent-model temporary runtime |
| 下一动作 | 获得可安全复制的当前 clean build 后，在 temporary store 跑 channels → agent-model → 移除 channels → revert all |
| acceptance_oracle | 两套 CLI 全程交替，最终逐字节等于 clean；记录 wall clock、RSS 和原件 hash |
| observation_endpoint | 出现真实大小 fixture，或 synthetic 与真实 I/O 行为分歧时执行 |
| source_backlinks | `test/interop/`、`docs/patch-manager.md` § Interop 发布门 |

## Feature 与探测

### `upstream-2-1-247-feature-regrammar`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `open` |
| topic | `dual-patch-manager` |
| failure_scenario | 在 2.1.247 起的每个已装 build 上，`draft-retention` 与 `worktree-admission` 双双探测为 `unsupported`；`worktree-admission` 的站点普查为**空**（6 个 essential site 一个都没观测到），`draft-retention` 的 `sweep` 站点仍 clean 而 `read-ttl` unsupported，feature 级结论因此是 unsupported。同时 `channels:cap-strip` 这个 best-effort 站点在这三个 build 上一律 absent（sites=3），因此 `channels` 仍报 `clean`——正是本项目为之建立补集断言的那种静默失效 |
| evidence_revision | 2026-08-31 本机 installed 2.1.247／2.1.250／2.1.251 只读实测。四个 feature（`source-exec`、`agent-model`、`channels`、`session-gc`）在三个 build 上均 clean。**两侧各自变红**——JS：`cross-version anchor stability > every declared site kind is observed on the newest installed build`、`> no audited feature degrades to unsupported on any installed version`、`live Claude feature site ownership > at least one installed binary supports every registered feature`；Python：`tests/test_cross_version_anchors.py::test_all_installed_versions_have_nonempty_supported_feature_sites`、`tests/test_site_grammar_live_windows.py::test_installed_binary_windows_match_full_detection_exactly`（后者断言为 `('2.1.247', 'draft-retention')`）。2026-11-04 在已装 2.1.314／2.1.316／2.1.318 上复核，`draft-retention` 与 `worktree-admission` 仍为 unsupported；同时 `agent-model` 也变为 unsupported，那是另一处独立的文法变化，登记为 [`agent-model-hoisted-enum`](#agent-model-hoisted-enum)，两侧红灯数不变 |
| 当前影响 | 这五条红是**闸门在正常工作**，不是测试缺陷：它们的职责就是让上游文法漂移无法被静默吸收。但它们持续红着会淹没下一次真实回归，所以不能长期搁置 |
| 临时边界 | 在这三个 build 上不得应用或恢复 `draft-retention` 与 `worktree-admission`——`apply` 会在修改任何字节前拒绝，这是正确行为。**不得**为了让测试转绿而把 essential 站点降为 optional、扩大模糊窗口，或放宽受审计文法 |
| 下一动作 | 对 2.1.247／2.1.250／2.1.251 重新取证：定位这两个 feature 的新文法形态，作为 audited variant 加入两侧实现；`channels:cap-strip` 同样要重新定位。取证前先确认上游是删掉了该路径还是改写了它——两者结论不同。**收口必须同时消掉两侧的红**，只跑 JS 三条会得到「已收口」的假象 |
| acceptance_oracle | 新 variant 落地后，三个 build 上六个 feature 全部 clean 且每个已声明 site kind 均被观测到；两侧偏移逐字节一致；对新变体的定向 mutation 按目标归因变红；旧 build（2.1.214／2.1.217）的既有断言不回归 |
| source_backlinks | `test/patch/cross-version-anchors.test.mjs`、`test/patch/live-site-range-overlap.test.mjs`、`lib/patch/targets/claude/` |

### `agent-model-hoisted-enum`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `needs-decision` |
| topic | `dual-patch-manager` |
| failure_scenario | 在已装 2.1.314／2.1.316／2.1.318 上 `agent-model` 报 `unsupported`（`agent_model_variant_unsupported`）。上游把 `["sonnet","opus","haiku","fable"]` 提升成另一个 chunk 导出的常量，schema 从 `model:E(["sonnet",...])` 变为 `model:B(cFi).optional().describe(...)`，两种已审计文法都匹配不上 |
| evidence_revision | 2026-11-04 只读实测 2.1.318：常量定义在 `chunk-bdghrkgz.js`（`cFi=["sonnet","opus","haiku","fable"]`），schema 在 `chunk-tmsx2mh0.js`；`B` 是 zod 的 enum 工厂，`o` 是 string 工厂，二者都从同一个 zod chunk import。锚点距文件尾 37.3MB，仍在 64MiB 尾窗内，不是窗口问题 |
| 当前影响 | 当前 build 上无法放开 Agent 的 model 参数。`apply` 在写任何字节前拒绝，这是正确行为 |
| 分叉 | clean core `B(cFi)` 只有 6 字节。前两种 variant 可逆，靠的是 patched 形态在注释里保留原 helper 名（如 `$()/*$r.....*/`）；这里要同时保住 `B` 与 `cFi` 至少需要 8 字节，没有任何等长写法既能变成 string schema 又能自证还原。可选路线：A，接受该 variant 只能经 matching clean baseline 还原（例如 `o(cFi)`，要求 enum 与 string helper 名等长，且需运行时证明 zod 对数组参数无副作用），这会让 `agent-model` 的 feature 级 `reversible` 声明不再对所有 build 成立；B，扩大站点、借用相邻字节，但唯一可借的是 describe 文案，会改变模型看到的工具说明；C，维持 unsupported |
| 临时边界 | 不得为了转绿而放宽受审计文法或把 unknown variant 降级为 optional |
| 下一动作 | 由用户在 A／B／C 中裁决；选 A 时先补「per-variant 可逆性」的 contract 表达，再实现两侧 |
| acceptance_oracle | 选定方案落地后：2.1.314–2.1.318 上 `agent-model` 为 clean，apply 后真实副本（同时打上 source-exec）发出的 Agent 工具 schema 中 `model` 为 string；可逆性声明与实际行为一致 |
| source_backlinks | `lib/patch/targets/claude/agent-model.mjs`、`python/cc-patch/src/cc_patch/features/agent_model.py` |

### `bun-1-4-source-dependency`

| 字段 | 值 |
|---|---|
| statement_kind | `needs-decision` |
| state | `needs-decision` |
| topic | `dual-patch-manager` |
| failure_scenario | 在 Bun v1.4.x build（Claude 2.1.314 起）上单独打上 `session-gc`（或将来恢复支持的 `agent-model`、`draft-retention`）：字节写入成功、status 报 patched，但运行时照旧执行原 bytecode，补丁没有效果 |
| evidence_revision | 2026-11-04：2.1.318 临时副本上，不带 source-exec 的源码改动在入口与 chunk 中都不执行；带 source-exec semantics v2 后都执行。静态依赖图里这三个 feature 的 `requires` 为空，依据是旧 Bun 上的 runtime oracle（`agent-model -> source-exec` 被证伪），known-bad vector `incorrect-agent-source-dependency` 也以此为前提 |
| 当前影响 | 当前唯一受影响且可应用的是 `session-gc`；用户必须自己同时选上 `source-exec` |
| 分叉 | A，把所有源码级 feature 改为静态依赖 `source-exec`：运行时恒正确，代价是任何补丁都带来约 0.7s 的启动开销，并需改写依赖 vector 与 known-bad vector 的前提；B，保持静态图，在 status 与 TUI 中对「源码级 feature 已 patched 而 source-exec 未 patched 且目标有 bytecode 站点」给出明确告警；C，引入按目标构建决定的依赖，需要扩展 registry 契约 |
| 临时边界 | 文档已写明当前 build 上需要同时打上 `source-exec` |
| 下一动作 | 由用户裁决 A／B／C |
| acceptance_oracle | 当前 build 上任何可应用的源码级 feature 都不会在缺少 source-exec 时被报告为已生效；对旧 build 的既有证据不回归 |
| source_backlinks | `lib/patch/targets/claude/index.mjs`、`contract/vectors/claude-feature-metadata-v1.json`、`contract/vectors/known-bad-v1/` |

### `rebuild-code-split-round-trip`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `open` |
| topic | `bun-sfx-tooling` |
| failure_scenario | 对代码分割形态（claude 2.1.247 起）的产物跑 `unbun extract` 再 `unbun rebuild`，`bun build --compile` 以 `Could not resolve: "<bunfs 前缀>root/…"` 非零退出。根因是 `rebuild` 只读 `app.js`，而该形态下 `app.js` 是个约 19KB 的 ESM shim，真正的源码在 `js-modules/` 的 chunk 里，`rebuild` 不消费它们 |
| evidence_revision | 2026-09-02 合并复核实测。用 `bun build --compile --splitting` 自建 ELF 产物走完整 extract → rebuild 链路复现；**与容器格式正交**——不是 PE/Mach-O 特有，宿主 ELF 上同样成立。失败是 fail-loud 的：`execFileSync` 非零即抛，`rebuilt` 产物根本不生成，不存在「静默产出空壳」 |
| 当前影响 | `rebuild` 作为 round-trip 完整性 oracle 的适用域只剩单体形态。对真机当前 build（2.1.258 即代码分割形态）这条 oracle 不可用 |
| 临时边界 | 文档如实写明适用域（[`cli-reference.md`](cli-reference.md) 的 rebuild 段）。**不得**为了让链路「跑通」而把 shim 里的 bunfs import 改写掉或塞进桩模块——那样产出的二进制与原件不再有 round-trip 意义，oracle 会变成自证 |
| 下一动作 | 先裁决 `rebuild` 该不该消费 `js-modules/`：把 chunk 落成真实文件并重写 shim 的 import 路径，是一次真正的重打包设计，不是补丁。裁决前不要在 `rebuild` 里加形态嗅探 |
| acceptance_oracle | 代码分割形态产物 extract → rebuild 后产物可再次被 `unbun extract` 解出**同一份** JS blob 全集（name/length 逐项相符）；单体形态的既有 round-trip 用例不回归 |
| source_backlinks | `cli.mjs` 的 `runRebuild`、`lib/extract.mjs` 的 `extractJsModules` |

### `macho-napi-head-evidence`

| 字段 | 值 |
|---|---|
| statement_kind | `platform-evidence` |
| state | `blocked` |
| topic | `bun-sfx-tooling` |
| 当前行为 | 容器解析、bunfs 前缀与非 napi blob 已由真实交叉编译 Mach-O 产物验证；napi blob 头检查取 Mach-O magic（`\xcf\xfa\xed\xfe`／`\xfe\xed\xfa\xcf`）属推断，无携带 napi blob 的真实 Mach-O 样本 |
| 临时边界 | 该检查按推断值实施并 fail-loud；文档明写未验证，不得表述为已证明。ELF 与 PE 两侧均有真实产物证据（PE 来自 Claude 2.1.233 `claude.exe` 的两个 `.node` blob） |
| 下一动作 | 取得任一含内嵌 `.node` 的真实 macOS Bun SFX——真实 Claude macOS 产物，或在具备 darwin 原生模块的环境交叉编译——比对 napi blob 头字节 |
| acceptance_oracle | 真实 Mach-O 产物的 napi blob 头与 `FORMAT_PROFILES.macho.nativeHeads` 一致；定向 mutation 能让对应用例变红 |
| source_backlinks | `docs/bun-sfx-format.md` 的「随目标平台分化的两处格式知识」；实现见 `lib/module-graph.mjs` |

### `channels-source-exec-dependency`

| 字段 | 值 |
|---|---|
| statement_kind | `needs-decision` |
| state | `blocked` |
| topic | `dual-patch-manager` |
| 当前行为 | Contract 保留 `channels -> source-exec`。Bun v1.4.x build（Claude 2.1.314 起）上任何源码级改写都要靠 source-exec 才生效，2.1.318 临时副本已证实 chunk 内的源码改动在缺少它时不执行，所以当前 build 上这条依赖是必要的；旧 Bun build 上仍没有同等级 channel 注册行为证据 |
| 临时边界 | 保守保留依赖，不据未证明观察移除 |
| 下一动作 | 用隔离 channel endpoint 和 clean temporary Claude 比较 channels-only 与 channels+source-exec 的注册和消息流 |
| acceptance_oracle | Capability registration 和受控消息流直接证明有／无依赖，不以 marker 状态替代 |
| source_backlinks | `docs/platform-support.md` § Source-Exec 依赖证据 |

### `claude-2-1-222-channels-baseline-leg`

| 字段 | 值 |
|---|---|
| statement_kind | `verification-gap` |
| state | `open` |
| topic | `dual-patch-manager` |
| failure_scenario | 2.1.222 上 `channels` 曾返回 `unsupported`、sites=0。`helper-capability-era-v1` 变体落地后该现象不再复现（2026-08-17 复测：2.1.222／2.1.226／2.1.231／2.1.233 均 clean、sites=4、details 为空）。缺的不是修复而是**证据**：验收 oracle 的一条腿从未被跑过 |
| 未验证的那条腿 | 验收 oracle 里「两套公开 CLI 能在临时副本上建立 baseline」这一条**未由该轮验证**，因此本条不收口 |
| 临时边界 | 探测已 clean 不能替代 baseline 证据；在补齐前不得据此宣称 2.1.222 已完整接纳 |
| 下一动作 | 在 2.1.222 的临时副本上用两套公开 CLI 各建一次 baseline 并交叉消费 |
| acceptance_oracle | JS/Python full 与 windowed 对 2.1.222 报 clean、sites>0，details 与 substates 一致；patched variant 保留 capability + era 前置；三项定向 mutation 归因变红；两套公开 CLI 均能在临时副本建立 baseline |
| source_backlinks | `lib/patch/targets/claude/site-grammar.mjs`、`python/cc-patch/src/cc_patch/features/`、`test/patch/cross-version-anchors.test.mjs` |

### `probe-tail-window-margin`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `deferred` |
| topic | `dual-patch-manager` |
| failure_scenario | `agent-model` 与 `channels` 的 `probe_windows` 返回尾部固定窗 `SCAN_TAIL_BYTES`（64 MiB）。锚点越过该边界时，窗口化探测把站点判为 absent 而**不报错**；`channels` 这类 best-effort 站点连 state 都不变，于是 apply 少打一处却报成功 |
| evidence_revision | 2026-08-31 本机 installed build 只读实测，`agent-model` 锚点距文件尾：2.1.247 约 37.8MB（84.87%）、2.1.250 约 42.5MB（81.01%）、2.1.251 约 32.4MB（84.90%）。相对 64 MiB 的余量已从最初取证时的约 5 倍收窄到约 1.5 倍 |
| 根因 | 尾窗的正当性是一条**经验事实**（受审计锚点稳定落在 SEA 二进制尾部），不是结构性保证；而失效形态是静默的，所以余量不会以变红的方式提醒任何人 |
| 临时边界 | 当前余量仍然成立，不改常量。按站点种类做补集断言的跨版本 gate 是目前唯一能看见站点消失的机制 |
| 下一动作 | 触发时先重新测量三个已装 build 的锚点位置，再决定是扩窗还是改为自适应；不得沿用旧占比结论 |
| observation_endpoint | 要修改 `SCAN_TAIL_BYTES`；或跨版本 gate 首次出现已声明 site kind 缺失；或上游 bundle 布局大幅变动 |
| acceptance_oracle | 新窗口下三个已装 build 的全部已声明 site kind 均被观测到，且 windowed 与 full 逐项相同；把窗口缩到锚点之外时对应用例按目标归因变红 |
| source_backlinks | `lib/patch/targets/claude/agent-model.mjs`、`lib/patch/targets/claude/channels.mjs`、`docs/patch-manager.md` § Probe 不变量 |

## 写事务与恢复

### `write-transaction-heavy-robustness`

| 字段 | 值 |
|---|---|
| statement_kind | `needs-decision` |
| state | `deferred` |
| topic | `dual-patch-manager` |
| 当前行为 | 写事务在 replace 前重读并比对 entry 字节，这缩小但不关闭 TOCTOU 窗口，见 `docs/shared-store.md` § 已知边界。三档更强的机制**均未采纳**，当前实现里一件都没有 |
| 未采纳项一 | durable transaction journal + 崩溃恢复状态机。理由：接受「崩溃后手动重跑」，不引入 journal 的复杂度与它自己的一致性问题 |
| 未采纳项二 | 目标保留式原子安装（Linux `renameat2(RENAME_EXCHANGE)`／macOS `renamex_np`／Windows `ReplaceFileW` backup name）及配套跨平台 PoC。理由：收益超出「本机单用户、协作式」威胁模型 |
| 未采纳项三 | 同版本同 build 的 lineage 加强（按 feature 声明的可变区间屏蔽后做全文件摘要），用于接纳外部产生的 `mixed` 入站态。理由：没有该能力时 `mixed` 只能 fail-closed，而 fail-closed 是可接受的 |
| 临时边界 | 残余风险已被接受且已写进 `docs/shared-store.md`，不得被描述成「窗口已关闭」。注意与之相对的一项**已经采纳**：同版本不同 build 必须做 lineage validation，版本号只作第一层 guard |
| observation_endpoint | 前两项：本工具转为多进程或服务化形态。第三项：出现需要自动接纳外部 `mixed` 入站态的场景 |
| acceptance_oracle | 触发后重新评估时，方案须先给出「窗口内换入新 build」的可复现反例，再证明该方案关闭它且 rollback 语义不变 |
| source_backlinks | `lib/patch/transaction/atomic-write.mjs`、`python/cc-patch/src/cc_patch/atomicio.py`、`python/cc-patch/src/cc_patch/orchestrate.py` |

### `write-memory-amplification`

| 字段 | 值 |
|---|---|
| statement_kind | `unverified` |
| state | `open` |
| topic | `repository-review` |
| 观察 | 250MB 写事务曾观测约 3.48GB 峰值 RSS，约 13 倍放大 |
| 分量 | 单机历史测量，足以建立性能调查，不足以断言当前根因或所有平台表现 |
| 下一动作 | 在固定 fixture 下分段测 reader、baseline copy、replay、temp、post-verify 的 allocation/RSS；区分并发和缓存 |
| acceptance_oracle | 可重现实验定位主要分配阶段；优化后结果 bytes 和 rollback 语义不变，峰值有明确回归阈值 |
| source_backlinks | `lib/patch/transaction/`、`lib/patch/io/` |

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
| acceptance_oracle | 每个 corpus case 的 JSON shape、code、exit 和是否写盘双侧一致，known-bad mutation 能击穿 |
| source_backlinks | `test/interop/`、`contract/vectors/error-codes-v1.json` |

### `windows-store-root-validation`

| 字段 | 值 |
|---|---|
| statement_kind | `unverified` |
| state | `open` |
| topic | `repository-review` |
| 当前行为 | 一次仓库评审记录 win32 store root 校验仍需对账。**本条不满足本文的登记规则**：它没有可复现的 failure scenario，只有一句待办，且该观察的原始上下文已随开发过程材料一并清理 |
| 下一动作 | 先复现或撤销：用 Windows path vectors 和公开 store root command 实际跑一遍，看是否真有分歧。若跑不出分歧，删掉本条而不是让它无限期挂着——一个说不清自己在说什么的条目会稀释整份 registry |
| acceptance_oracle | Drive／UNC／Unicode／未展开变量输入双侧同结果；真实 Windows host 复核 platform-specific 行为 |
| source_backlinks | `lib/patch/store/`、`python/cc-patch/src/cc_patch/store.py`、`docs/shared-store.md` § 配置与 Store Root |

## 工具与测试基础设施

### `split-monolithic-coverage-cliff`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `open` |
| topic | `bun-sfx-tooling` |
| failure_scenario | `splitModules` 判别力最强的**四条**用例都要真机**单体形态**的 app bundle 才跑得起来：`discovers exactly the two real helper families; excludes body-local lookalikes`（验证 helper 两族非空、规模上限、数量级与 body-local 排除）、`M2 discriminant`（高频 body-local memoizer 不得被认成 helper）、`E5`（每模块内容哈希的确定性）、以及 CLI 的 `split：写 per-module 文件 + index.json`。claude 2.1.247 起入口改为代码分割 ESM shim，这四条在任何装了新版 claude 的机器上一律 skip，且随版本推进不会自愈 |
| evidence_revision | 2026-08-31 本机 installed 2.1.247／2.1.250／2.1.251 均为代码分割形态；`bun test test/split.test.mjs test/cli-split.test.mjs` 报 4 skip |
| 根因 | 判别力资产依赖**真机语料**：M2 靠实测的 6 个高频 memoizer lookalike（Se×749、Ve×189、ar×164…）才有非空性，合成 `smallBundle` 造不出这种频率分布。形态门本身是正确处置——不该让用例在不适用的形态上假装通过——问题是没有替代品 |
| 临时边界 | 形态门已把跳过理由打到 stderr（区分「读不到二进制」与「读到了但不是单体形态」），一次真实回归不会再被静默吞成 skip。合成用例与「代码分割入口必须被拒绝并指路」的正面用例恒可跑 |
| 下一动作 | 留存一份单体形态的真机 app bundle 作 fixture（需确认许可与体积代价，claude ≤2.1.217 的入口约 18MB），让四条都不再依赖本机装了哪个版本。**「自建单体 fixture」这条路已被实证排除**：`bun build --compile` 不带 `--splitting` 产出的是扁平 ESM bundle 而非 `@bun-cjs` IIFE，CJS 输入也造不出，bun 1.3.14 无论怎么造都复刻不出那种 wrapper——「单体」与「有 wrapper」是两件事。若真机 bundle 也留不下来，则明确接受 `splitModules` 只保合成覆盖，并把四条的判据沉淀写进文档，使其在未来重写时不被当作无来由的复杂度删掉。若只打算恢复其中一部分，未恢复项及其理由必须写成明确取舍，不能靠「三条／四条」的措辞差异静默缩减范围 |
| acceptance_oracle | 在**不依赖本机装了哪个 claude** 的前提下四条用例均实际执行：helper-family 用例仍验证两族非空、规模与量级；M2／E5 的既有反向 mutation（把顶层作用域判据退化成全深度扫描、把 hash 退回 `(kind,bytes)`）仍按目标归因变红；CLI 用例仍验证落盘 index、文件、两类 module 和独立重解析 |
| observation_endpoint | 下一次要修改 `lib/split.mjs` 的 helper 识别或 hash 语义时立即触发——那时没有真机语料兜底，改动的正确性无从验证 |
| source_backlinks | `test/split.test.mjs`、`test/cli-split.test.mjs`、`lib/split.mjs` |

### `prose-wrap-inline-comment-merge`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `open` |
| topic | `tooling` |
| failure_scenario | 一行代码带尾随 `//` 注释、下一物理行是独立 `//` 注释块时，`scripts/prose-wrap.mjs --fix` 把两者当成同一个断行合并，并删掉第二个注释标记，于是两个语义块变成一个 |
| evidence_revision | 2026-08-31 只读最小反例：`const MIN = 1 // inline rationale without period` 加下一行 `// Documentation for the next function.`，经 `applyFixes` 后合并为单行且第二个 `//` 消失；finding 类型为 `js-line-comment-break`／`fix` |
| 根因 | line-comment analyzer 把任意相邻 line comments 视作同一个 break，没有保留「左注释是否从一行代码之后开始」这条位置信息 |
| 临时边界 | 在识别该边界之前，不把 `--fix` 描述为对全部 blocking finding 安全；`--check` 的发现不受影响，仍可人工裁决 |
| 下一动作 | 在 analyzer 中保留左注释的起始位置，把这种边界分类为 structural 或要求 ledger 裁决 |
| acceptance_oracle | 上述反例经 `applyFixes` 后仍是两条独立注释且第二个 `//` 保留，而真正属于同一句的两行纯注释仍然合并——两类样本结果不同，单独任一类都不构成证据 |
| source_backlinks | `scripts/prose-wrap.mjs`、`test/prose-wrap.test.mjs` |

### `experimental-pty-flake`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `open` |
| topic | `repository-review` |
| failure_scenario | `exp/js-tui-poc/pty.test.mjs` 在全量并发下历史上约 1/3 偶发失败，单独连跑 5/5 通过；它被顶层 `bun test` 扫入发布判据 |
| 临时边界 | 单次全量绿不能作为无条件时序证据；生产 PTY suite 与 PoC suite 分开报告 |
| 下一动作 | 复现并记录缺失的 screen state 与进程时序，决定隔离测试还是修等待条件，不能只增 timeout |
| acceptance_oracle | 全量并发和单独重复均稳定；positive control 仍能打红，终端恢复不退化 |
| source_backlinks | `exp/js-tui-poc/README.md`、`exp/js-tui-poc/pty.test.mjs` |

### `extract-beautify-memory`

| 字段 | 值 |
|---|---|
| statement_kind | `maintenance` |
| state | `deferred` |
| topic | `bun-sfx-tooling` |
| 当前行为 | Raw reader 已按需读取；`extract` 峰值仍由 esbuild beautify 完整物化大 app 主导。`--pretty` 默认关闭已经消掉了常规路径上的这笔成本 |
| 下一动作 | 评估惰性／流式输出或可选跳过 beautify，不改变 extract 权威 app bytes |
| observation_endpoint | 用户报告内存压力，或更大 bundle 使当前流程无法完成 |
| acceptance_oracle | 同一 app 输出可解析、manifest 相同、峰值降低；失败显式传播 |
| source_backlinks | `lib/extract.mjs`、`cli.mjs` |

### `session-retention-image-cache-loose-files`

| 字段 | 值 |
|---|---|
| statement_kind | `code-defect` |
| state | `deferred` |
| topic | `dual-patch-manager` |
| failure_scenario | `session-gc:image-cache` 把 recursive remove 翻成非 recursive，因此目录存活。若 image-cache 根下直接存在**散落文件**而不是 session 目录，非 recursive remove 仍会删掉该文件 |
| 临时边界 | 真实写入布局是 session 目录，当前 oracle 以目录为目标。这一角不得被描述为全局文件保护 |
| 下一动作 | 若真实布局出现散落文件形态，增加独立 site 或行为 oracle，而不是扩大现有站点的模糊窗口 |
| observation_endpoint | 观察到 image-cache 根下出现非目录条目 |
| acceptance_oracle | Clean 正控真实删除该散落文件，patched 侧保留，reverted 侧恢复删除 |
| source_backlinks | `docs/session-retention.md` § `session-gc:image-cache` |

## 新事项登记规则

新增条目必须给稳定 ID、statement kind、state、failure scenario 或缺失的证据环、临时边界、下一动作、acceptance oracle 和来源 backlinks。只有标题或「以后优化」不构成可执行路线图。

条目办结时不要就地改成 `implemented` 留在本文——把判据沉淀搬进对应活文档，然后删掉条目。搬走的是决定和「为什么改口」，不搬的是当时让它可复核的脚手架（问过谁、抽了几条、哪条命令得出的计数）。
