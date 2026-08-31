# Shared Store v1 协议

| 属性 | 值 |
|---|---|
| 本文回答 | 两套实现如何共同识别目标、保存 baseline／snapshot、互斥写入并证明 build lineage |
| 权威范围 | Shared store v1 的配置定义和 wire semantics |
| 不负责 | 安装命令、feature 字节文法、某次迁移流水 |
| 最近核对 | 2026-08-06 |
| 核对依据 | `contract/schemas/`、`contract/vectors/store-v1/`、`lib/patch/store/`、`python/cc-patch/src/cc_patch/store.py` |

## 配置与 Store Root

`UNBUN_CC_STORE` 是 shared store root 的唯一环境变量 override。它必须是已经展开的平台原生绝对路径；工具不展开 `~`、`$VAR`、`%VAR%` 或嵌套变量，也不相对当前工作目录解释。

未设置 override 时使用平台数据目录：Linux 取 `${XDG_DATA_HOME:-$HOME/.local/share}/unbun/cc-patch`，macOS 优先 XDG、否则使用用户 Application Support，Windows 使用 `%LOCALAPPDATA%\unbun\cc-patch`。公开 `store root` 命令输出最终解析结果。

协议版本是 root 下的一级目录 `v1/`。读到不支持的版本时必须拒绝，不能按最新已知版本猜读。

## Target Identity

目标必须先解析为现存 canonical path：

1. 转为绝对路径并解析 symlink。
2. Unicode NFC 归一化。
3. POSIX 保留大小写和 `/`。
4. Windows 去掉 extended-length prefix，把反斜杠换为 `/`，只 lowercase ASCII `A-Z`。

`path_key = sha256(utf8(canonical_path))` 的完整小写十六进制，不截短。写入对象和 store identity 使用同一 canonical path，避免 symlink 布局下改错对象或丢失 baseline。

```text
v1/targets/<path_key>/
  target.json
  write.lock/
  baselines/
  snapshots/
  quarantine/
```

## Manifest 共同规则

- UTF-8，无 BOM，顶层 object。
- 固定 `schema` 和 `schema_version: 1`。
- 时间用 UTC RFC 3339 `Z`。
- SHA-256 为 64 位 lowercase hex。
- Asset path 必须是受约束相对路径，拒绝绝对路径、反斜杠和 `..`。
- 同版本读取器可忽略未知可选字段，但必须拒绝缺少必需字段、错误类型、未知 schema 和更高版本。

JSON 的空白和 key 顺序不是协议。跨实现比较解析后的结构；需要摘要时使用协议指定的 canonical bytes。

## Feature Set Identity

Protocol shape 与 feature roster 是两个轴：

- Store `vN/` 和 `feature_contract` 约束 identity、manifest、lineage、lock 和崩溃恢复语义。
- `feature_set` 绑定当前 feature 名册、语义版本、依赖、重放顺序、可逆性和站点 essential 分类。

Feature set digest 使用 RFC 8785 JSON Canonicalization Scheme 的 UTF-8 字节再取 SHA-256。增删 feature 或改变字节语义不升级 store protocol；digest 不一致时以 `feature_set_mismatch` fail closed，旧资产原样保留并要求从 clean binary 重建 baseline。

## Clean Baseline

```text
baselines/<embedded_version>/
  baseline.json
  blobs/<sha256>.ccbak
```

Clean baseline 是唯一恢复真相源。发布顺序是 blob 先、manifest 后；`baseline.json` 是激活点。Writer 必须在修改 binary 之前完成 blob fsync、no-clobber publish、manifest fsync、directory durability 边界和正式路径回读验证。

消费 baseline 每次重新验证 target identity、version、path、size、hash、lineage、feature set，并实际 probe blob 全部 feature 为 clean。不能只信 manifest 的 `states`。

无 baseline 时：

1. 当前全 clean，可以直接建立。
2. 仅可逆 feature patched，可以 reverse 得 clean candidate，再 replay 并逐字节证明回到当前态。
3. 不可逆 `channels` patched，返回 `channels_patched_no_baseline`。
4. Mixed、unsupported 或 version probe 失败，拒绝建立。

禁止从旧邻接 `.bak` 或不同 build 猜造 baseline。

## Exact Replay Lineage

同一 embedded version 可能对应不同 build。Lineage proof 从 clean baseline 和当前完整 substate vector重建 expected bytes，再对 expected 与 current 做相同平台归一化并逐字节比较。Hash 可以快速拒绝，不能替代成功前的完整比较。

ELF 与 PE v1 不做签名归一化。Mach-O 解析 `LC_CODE_SIGNATURE` 和 `__LINKEDIT`；真实 codesign equivalence 未证明的平台保持写 gate 禁用。

若当前 variant 无法完整观察或重放任一 substate，lineage 不可证明，写路径拒绝。

这条约束落在**生产前置**上，不是要求每个底层 `replay_substates` 各自重复一遍 detect。承担它的是两处：baseline 建立与读取时逐 feature 要求 clean（JS `manifests.mjs` 的 `statesEqual(manifest.states, cleanStates())`、Python `_validate_clean_baseline()`），因此一个任意 feature 报 unsupported 的 build 进不了 lineage；写路径逐 feature 走 `apply`，它在修改任何字节前拒绝。底层 replay 自己只负责站点身份绑定：desired 与 current 的 `<feature>:<kind>:<index>` 与 absent 占位必须逐项对齐，对不齐即 `substate_unreplayable`。

## Named Snapshot

```text
snapshots/<embedded_version>/<slug>/
  snapshot.json
  blobs/<sha256>.ccsnap
```

Manifest 是激活点。普通 save no-clobber；`--force` 先写新 blob，再原子替换 manifest。List 标记 invalid slot，不静默跳过；restore 走与 feature write 相同的 lock、提交前重读、原子替换、后验和回滚。Snapshot 不自动 GC。

## Cooperative Lock

`write.lock/` 通过原子 `mkdir` 获得，`owner.json` 只用于诊断，不决定锁是否存在。V1 不自动抢 stale lock；PID 重用、容器和跨平台进程查询使自动抢锁不可靠。只有显式 `lock cleanup --force` 可以清理合法或空 lock 目录，未知内容拒绝递归删除。

只读 status、profile 和 snapshot list 不需要 lock。Baseline、feature write、snapshot save/rm/restore 和 quarantine 必须持锁。

## Binary Write Transaction

1. 持锁后重新读取 binary，不能信任 CLI/TUI 先前 probe。
2. 检查 entry digest 和当前状态。
3. 获取或建立 matching clean baseline，并完成 exact replay proof。
4. 从 baseline 按确定性顺序重放最终 target feature set。
5. 做内存后验；结果无变化则不写 temp。
6. 同目录写 temp、fsync、复制 mode、回读。
7. Replace 前再次确认 binary 未变。
8. 原子 replace；Linux/Windows 逐字节后验，macOS 重签后做结构后验。
9. 失败时原子恢复 entry bytes；rollback 失败返回 `rollback_failed`，不能报告成功。

平台 gate 在取 lock、建 baseline 和写 target 之前执行。它只保护 target binary mutation；store-only 操作不在其范围。

### 已知边界：第 7 步不是 compare-and-swap

第 7 步重读 binary 并与 entry 字节比对，只把 TOCTOU 窗口缩到最小，**并没有把它关上**：比对与第 8 步的 `os.replace`／`rename` 之间仍有窗口，外部 writer 在这个窗口里换入的新 build 会被本次结果静默覆盖，而且不会留下任何副本——rollback 只能用内存里的 entry bytes 复原，那是被换掉之前的那一份。

cooperative lock 不缩小这个窗口：它串行化的是本工具自身的进程，不约束 Claude Code 的自动 updater。

这是**本机单用户、协作式**威胁模型下已被接受的残余风险，不是尚未发现的缺陷。要关上它需要目标保留式原子安装（Linux `renameat2(RENAME_EXCHANGE)`、macOS `renamex_np`、Windows `ReplaceFileW` backup name），该方案连同 durable transaction journal 一并未采纳，理由与观察终点见 [`write-transaction-heavy-robustness`](roadmap.md#write-transaction-heavy-robustness)。

## Temp 与 Quarantine

Temp 使用同目录隐藏 UUID 名，不得形成 launcher 可识别版本名。Manifest 或 blob 损坏、identity 不匹配和并发变化可以进入 target-local quarantine；quarantine 内容不被普通 lookup 消费。无法安全移动时保留原文件并 fail closed，不能删除证据后报告恢复。

## 稳定错误

错误 code、exit severity 和含义由 `contract/vectors/error-codes-v1.json` 冻结。自然语言 message 可以变化。调用方必须按 code 处理，不解析 prose。

## 协议演进

Identity、manifest 必需语义、lock、激活模型、lineage 或崩溃恢复承诺变化时升级 `vN/`，并只支持逐级迁移。新增诊断字段和不影响消费决策的观测不升级。Feature 名册变化走 feature-set digest，不升级 store protocol。

## 待改进事项

Windows 真实 runtime 与 macOS codesign equivalence 尚未完成；这决定平台 production gate，不改变 v1 wire 定义。统一入口见 [`platform-windows-runtime`](roadmap.md#platform-windows-runtime) 和 [`platform-macos-codesign`](roadmap.md#platform-macos-codesign)。

## 相关文档

- [Patch manager](patch-manager.md)
- [Contract 资产](contracts.md)
- [平台支持](platform-support.md)
