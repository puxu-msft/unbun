# Contract、Vectors 与 Golden

| 属性 | 值 |
|---|---|
| 本文回答 | 两套实现共同消费哪些语言中立资产，它们如何演进和验证 |
| 权威范围 | `contract/` 的职责、消费关系和更新纪律 |
| 不负责 | Store wire 字段全文、feature 实现、某次测试计数 |
| 最近核对 | 2026-11-10 |
| 核对依据 | `contract/README.md`、schemas、vectors、golden 和双侧消费测试 |

## 目录职责

```text
contract/
  schemas/   # 公共 JSON object 的结构和必需字段
  vectors/   # 行为输入、预期、错误目录、平台矩阵
  golden/    # Frozen synthetic bytes 与校验和
```

Contract 是两套实现的共同输入。JavaScript 和 Python 分别解析、验证并执行同一语义；不能由一边生成预期再让另一边追随。

## Schemas

Schemas 使用 JSON Schema Draft 2020-12、稳定 `$id` 和 `schema_version: 1`。当前公共对象覆盖 target、baseline、snapshot、lock owner、quarantine、status、error、write envelope、transaction scenario 和 exact replay result。

同版本允许未知可选字段，以便增加观测信息；缺少必需字段、错误类型、未知 schema identity 和更高 schema version 必须拒绝。Blob path 和其它相对路径有 traversal 约束。

自然语言 message 不作为 golden。调用方解析稳定 code、结构字段和 exit severity。

## Vectors

Top-level vectors 冻结：

- Canonical path 与 path key。
- Feature metadata。
- Stable error codes。
- Platform write capabilities。
- Transaction scenarios。

子目录 vectors 使用 manifest 固定 fixtures 的 size、hash、语义角色和 provenance：

- `feature-claude-v1`：feature 状态、站点、依赖闭包。
- `known-bad-v1`：证明测试能击败旧缺陷。`incorrect-agent-source-dependency` 已于 2026-11-05 退役：它把 generation one 的 `agent-model -> source-exec` 当作缺陷，而 Bun v1.4.x build 上那条依赖是必要的。一条 known-bad 只有在被它钉住的行为仍然错误时才有意义。
- `lineage-v1`：build lineage 和 replay cases。
- `store-v1`：manifest、lock、snapshot 和崩溃残留。

每个 vector 必须由两套实现独立消费。测试不能从实现输出反推 expected。

## Golden Bytes

`claude-v1` 保留从旧实现逐字节核对迁入的历史 synthetic pair；新增 feature 不改写这对历史证据。`claude-v2` 是当前六 feature 工作 fixture。Golden 更新必须：

1. 说明来源和语义状态。
2. 人工审计 byte diff。
3. 更新 `SHA256SUMS` 和引用 manifest。
4. 由另一实现独立 probe 状态。
5. 保持独立拼写或结构，防止两侧共享同一硬编码盲区。

生成器不参与日常 expected 计算；`--check` 只校验现有 frozen bytes。

`contract/golden/README.md` 不是可有可无的说明：vector-integrity 测试要求它存在，并断言其中的 provenance、字节数和 feature 数陈述。它是 golden 完整性契约的一部分，改动前先看 `test/contract/vector-integrity.test.mjs`。

## Exact Replay PoC 资产

`exp/exact-replay/` 保存两个独立 replay 原型和 synthetic／PE／Mach-O fixtures。Synthetic ELF-like 证明完整 byte replay，不冒充可执行 ELF。PE 证明结构解析和 replay。Mach-O 当前只证明 parser 与 synthetic signature normalization，不证明真实 codesign equivalence。

这些实验是平台能力证据的一部分，不自动启用 production writes。

## 消费矩阵

| 资产 | JavaScript | Python | 独立 oracle |
|---|---|---|---|
| JSON schemas | Ajv tests／CLI envelope | Schema consumption tests | Malformed fixtures |
| Feature vectors | Feature／dependency tests | Feature vector tests | Known-bad old implementation |
| Store vectors | Store／lineage tests | Store contract tests | Cross-process adapters |
| Golden bytes | JS feature/replay tests | Python golden tests | Cross-implementation probe |
| Platform matrix | JS production gate | Packaged copy + Python gate | Byte-equality sync test |

Packaged duplicate 必须由逐字节同步测试绑定 canonical source，不能静默漂移。

## 更新流程

1. 先确定变化属于 protocol shape、feature semantics、诊断字段还是新平台证据。
2. 写失败 vector 或 malformed fixture。
3. 两套实现独立变绿。
4. 添加 cross-boundary 或 known-bad positive control。
5. 更新局部 README 和 canonical 文档。
6. 在 clean checkout 验证所有消费者。

Feature 名册变化更新 feature-set digest，不升级 store protocol。Manifest 必需语义或 identity／lock／activation／lineage 变化才升级 `vN/`。

## 验证

```bash
bun test test/contract
uv run --directory python/cc-patch pytest -q tests/test_contract_consumption.py tests/test_contract_vector_runner.py tests/test_feature_vectors.py tests/test_golden.py
sha256sum --check contract/golden/SHA256SUMS
```

## 待改进事项

Top-level vector 的消费者完整性目前依靠具体测试，而不是统一 manifest。若未来出现未消费 vector 导致错误结论，再按返工代价评估机械补集 gate；仅有死资产不自动触发新 gate。

## 相关文档

- [Shared store](shared-store.md)
- [Patch manager](patch-manager.md)
- [平台支持](platform-support.md)
