# Shared Contract 目录

本目录是 JavaScript/Bun 与 Python 补丁管理器共同消费的语言中立资产入口。当前权威说明见：

- [`../docs/contracts.md`](../docs/contracts.md)：schemas、vectors、golden 和更新纪律。
- [`../docs/shared-store.md`](../docs/shared-store.md)：shared store v1 wire semantics。
- [`../docs/patch-manager.md`](../docs/patch-manager.md)：双实现产品边界。
- [`../docs/platform-support.md`](../docs/platform-support.md)：平台能力与 production write gate。

## 目录

| 目录 | 职责 |
|---|---|
| `contract/schemas/`（本目录的 `schemas/`） | 公共 JSON objects 的结构约束 |
| `contract/vectors/`（本目录的 `vectors/`） | Feature、store、lineage、错误和平台行为输入／预期 |
| `golden/` | Frozen synthetic bytes 与校验和 |

Schemas 使用 JSON Schema Draft 2020-12。Vectors 和 golden 是共同输入，不由任一被测实现于日常测试中生成 expected。

## 窄验证

```bash
bun test test/contract
uv run --directory python/cc-patch pytest -q tests/test_contract_consumption.py tests/test_contract_vector_runner.py tests/test_feature_vectors.py tests/test_golden.py
sha256sum --check contract/golden/SHA256SUMS
```

自然语言 message 不属于稳定 contract；调用方按 schema、code、结构字段和 exit severity 工作。
