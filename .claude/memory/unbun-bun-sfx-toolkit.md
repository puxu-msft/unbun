---
name: unbun-bun-sfx-toolkit
description: ~/src/unbun 是解剖 Bun 单文件产物（含 claude 二进制）的独立 CLI 工具仓库；JS+Python 双实现补丁器靠 shared store v1 互操作，clean baseline 是唯一恢复真相源
metadata: 
  node_type: memory
  type: reference
  originSessionId: 993a5779-dc52-4c42-9870-eecef5d04d85
  modified: 2026-07-25T22:00:32.051Z
---

`~/src/unbun` 是**独立仓库**（2026-07-23 从原父仓库 `tools/unbun/` 抽出，无伪造历史；探索脚本归档在 `archive/`）。用途：**静态提取/分析 + 只读运行时内省任意 `bun build --compile` 单文件产物**，外加针对 Claude Code 二进制的补丁管理。做 bun/claude 二进制逆向、提取、分析、补丁工作前先看它，别重造。

**权威格式事实在 `docs/bun-sfx-format.md`**：逆出 Bun `StandaloneModuleGraph` 布局（载荷 section 内 `---- Bun! ----` trailer 前是 32B Offsets 头 + N×52B 定长记录，每条 name/contents StringPointer + loader 字节）。格式知识**分两层且互不越界**：容器层 `lib/containers/`（ELF / PE32+ / Mach-O，只回答「具名字节区间在哪」）与 Bun 格式层 `lib/module-graph.mjs`。⚠️ 旧记忆里「`lib/bun-binary.mjs` 是纯 ELF 层」已作废——2026-08-15 起它只是 reader + 容器层的组合壳，三格式按 magic 自动分派。模块 wrapper 靠 helper **签名**动态识别，绝不硬编码 minified 名。

**静态工具链读三格式，与写 gate 无关**：载荷 section 在 ELF/PE 是 `.bun`、Mach-O 是 `__BUN,__bun`；bunfs 前缀与 napi blob 头**随目标平台分化**（PE 是 `B:/~BUN/` + `MZ`，另两者是 `/$bunfs/` + 各自原生 magic），按容器格式**严格**取值而非并集。PE 的载荷窗口必须按 `VirtualSize` 收窄（`SizeOfRawData` 含对齐零填充），且 PE section 名 8 字节截断会真实撞名（`claude.exe` 有两个 `__DATA,_`），故 map 之外必须留 `sectionList`。取证探针在 `exp/container-formats/`。**能读某平台的格式 ≠ 该平台可以写**，别据此放宽下面那条 gate。

**补丁器是 JS + Python 两套完整并行实现**（`unbun cc` 与 `python/cc-patch` 的 `ccpatch`），互不调用核心代码，只经 **shared store v1 + `contract/`** 互操作。当前 feature、依赖和协议见 `docs/patch-manager.md` 与 `docs/shared-store.md`；本 memory 不维护第二份名册。新增 `session-gc` 与 `draft-retention` 的当前事实见 `docs/session-retention.md`。⚠️ `docs/agents/<topic>/` 归档制度已废除——规格/计划/评审等过程材料现在**不进版本控制**（见 `docs/README.md` 的文档分类政策），完成时蒸馏进 canonical 活文档、roadmap、`exp/` 或 `docs/history/`。当前待办只看 `docs/roadmap.md`。前述路径由 `docs/README.md` 统一索引。以下仍有效的不变量保留用于快速触发。

**关键不变量（别记成旧模型）**：clean baseline 是**唯一**恢复真相源；**绝不就地改写 live**，所有 patch/revert 都从 matching baseline 重放；baseline 不放 launcher 扫描的 `versions/`；channels 已 patched 且无 baseline 时两实现都**拒绝猜造** clean bytes。⚠️ 旧记忆里「`cc patch` 就地改写 live claude + backup-revert」的描述已作废。

**平台写 gate 是 fail-closed 的**：仅 `production_write_gate.status === 'enabled'` 的平台（当前只有 Linux）允许 production 写；Windows/macOS 未证明 runtime/codesign 等价，写请求被拒（`platform_write_disabled`，exit 1）且目标字节不变。数据驱动于 `contract/vectors/platform-writes-v1.json`，测试注入 enabled matrix 才能演练平台写内部。

**目标寻址用 canonical（realpath）路径**：写入对象与 store `path_key` 同源。曾因二者不同源，在 `bin/claude -> versions/<ver>` 这类 symlink 布局下 patch 打在 symlink 上（真实二进制未动却报 success）、且 pathKey 漂移使 baseline 不可达——不可逆的 channels 打上后会**永久无法回退**。这是 review 抓到的最严重缺陷，勿再引入。

**写权限只由显式 mutating 子命令授予**（`patch`/`revert`/snapshot restore），不带子命令一律只读，与是否带 `--binary`/`--json`/`--feature` 无关。

**验收判据：只有干净 checkout 能证明全绿**。本机 `bun test` 绿只说明「工作树 + 本机残留」可用。本轮两次踩中：① golden fixture 被 `*.bin` 忽略从未入库；② 用精确 pathspec 提交时漏掉仓库根的 `cli.mjs`（91 行修复只在工作树）——两次都是本机 450/0、干净副本却失败。收尾务必 `git archive HEAD` 解出副本、装依赖、跑双侧全量。

首轮系统性 review 的因果脉络见 `docs/history/`。相关：[[knowledge-routing-docs-vs-memory]]；大 bundle 逆向属 fan-out，应外包并发 agent、主线只做紧耦合实现。
