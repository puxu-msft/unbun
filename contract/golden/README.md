# Frozen Golden Bytes

本目录保存双实现共同消费的 synthetic frozen bytes。Golden 是测试 oracle，不在日常测试中由 feature 实现自动更新。

完整 contract 说明见 [`../../docs/contracts.md`](../../docs/contracts.md)，补丁器设计见 [`../../docs/patch-manager.md`](../../docs/patch-manager.md)。

## `claude-v1`

`synthetic-2.1.175-clean.bin` 与 `synthetic-2.1.175-all-patched.bin` 从旧 Python 项目 `/home/xp/.claude/scripts/cc-patch/tests/golden` 中已审计 fixture 迁入。两份文件均为 1031 bytes，并由 `SHA256SUMS` 固定完整 SHA-256。它们只包含早期三 feature；新增 feature 在这对 bytes 上报告 unsupported 是正确观测。

### 人工审计依据

历史生成器记录了 owned byte ranges，并逐项验证两个可逆 feature 能恢复 clean bytes。迁入本仓库时以 `cmp`、`sha256sum` 和 `stat` 再次核对源文件，确认内容、hash 和 size 一致。该绝对路径只保存 provenance，不是运行时依赖；源目录退役后，frozen bytes、校验和和 Git 历史共同承载证据。日后不得为了增加 feature 而改写这对历史 fixture。

## `claude-v2`

`synthetic-clean.bin` 与 `synthetic-all-patched.bin` 是当前六 feature 工作 fixture：前者为六 feature 全 `clean`，后者为六 feature 全 `patched`。Clean 以 v1 clean bytes 为严格前缀，并追加 session retention 与 worktree-admission sites。Image-cache logger以及 worktree-admission identifiers使用与真机及 Python 本地合成语料不同的独立拼写，防止实现焊死单一 minified 名仍然全绿。

## 更新纪律

更新 golden 前必须：

1. 明确变更的 feature semantics 和 fixture provenance。
2. 人工审计完整 byte diff。
3. 更新 `SHA256SUMS` 和所有引用 manifest。
4. 运行生成器 `--check` 自证结构，而不是把生成输出自动接受为 expected。
5. 由另一语言实现独立 probe clean／patched 状态。
6. 对变更的独立性做 mutation，证明硬编码任一语料拼写都会失败。

## 验证

```bash
sha256sum --check contract/golden/SHA256SUMS
bun contract/golden/claude-v2/_generate.mjs --check
bun test test/contract/vector-integrity.test.mjs
uv run --directory python/cc-patch pytest -q tests/test_contract_consumption.py tests/test_golden.py
```
