# Claude v1 frozen golden bytes

这些文件是测试 oracle，不在测试运行期由 JavaScript 或 Python feature 实现生成，也不允许日常测试自动更新。

## 来源与状态

| 文件 | 历史来源 | size | SHA-256 | 状态 |
|---|---|---:|---|---|
| `claude-v1/synthetic-2.1.175-clean.bin` | `/home/xp/.claude/scripts/cc-patch/tests/golden/synthetic-2.1.175-clean.bin` | 1031 bytes | `0a067e12954675a56d6a2aa25c4180c1746005d5cd9e438607d0fb913355ff61` | `source-exec=clean`、`agent-model=clean`、`channels=clean` |
| `claude-v1/synthetic-2.1.175-all-patched.bin` | `/home/xp/.claude/scripts/cc-patch/tests/golden/synthetic-2.1.175-all-patched.bin` | 1031 bytes | `3a8abf7b34a7c77f94d87e4939e380d6c075d85f6bedbc387c8ac0d5c9fee650` | `source-exec=patched`、`agent-model=patched`、`channels=patched` |

## 人工审计依据

历史 `_generate.py` 的审计记录说明，最初的 2.1.175 fixtures 已与退役实现逐字节核对；历史 `test_golden.py` 还逐项列出三个 feature 的 owned ranges，检查跨 feature 区间不重叠，并验证两个可逆 feature 能恢复 clean bytes。迁入本仓库时再次以 `cmp` 对两份源文件逐字节核对，并独立运行 `sha256sum` 与 `stat`，确认内容、hash 和 1031-byte size 完全一致。

clean 与 all-patched 的预期差异只允许出现在已审计的 source tag、model core、channel decision body、feature flag、permissions flag 与 capability-strip sites。任何更新都必须先人工复核 byte diff，记录双实现变更理由，并显式更新 `SHA256SUMS` 与引用它们的 manifests。

## claude-v2：五 feature 工作 fixture

| 文件 | size | SHA-256 | 状态 |
|---|---:|---|---|
| `claude-v2/synthetic-clean.bin` | 2010 bytes | `18f55933cc76f95c6ea9ea76bb6e3c30cf1bd12ded27ea999195f169852bfa2a` | 五 feature 全 `clean` |
| `claude-v2/synthetic-all-patched.bin` | 2010 bytes | `376ccf61d0bf9c464203b7139dac10df70964e9612cdd4ea310aabeca050fc43` | 五 feature 全 `patched` |

**为什么新增一对而不是改 v1 那对**：`claude-v1` 的两个文件是从退役实现逐字节核对迁入的**历史证据**，往里加 `session-gc` / `draft-retention` 的锚点会毁掉它的 provenance。这两个新 feature 在 v1 blob 上报 `unsupported` 是**正确观测**，不是缺陷——引用 v1 的测试应当断言这一点，而不是要求全 clean。

**构造是 v1 clean 字节的严格超集**：前 1031 字节与 `claude-v1/synthetic-2.1.175-clean.bin` **逐字节相同**（`cmp` 在 1031 处 EOF、无差异字节），其后追加 979 字节的四段新站点 minified 片段。因此人工复核 byte diff 的成本就是看一眼追加段。

**生成方式与自证**：由 `claude-v2/_generate.mjs` 复现（`--check` 只校验不写盘）。它不手写 patched 字节，而是让**生产实现**依拓扑序 apply 出来——手写会让 golden 与实现同源出错、一起绿。生成期自证：五 feature 在 clean 侧全 `clean`、patched 侧全 `patched`、两文件等长、clean 是历史字节的超集，任一条不成立即拒绝写盘。

**跨实现验证**：这两个文件由 JavaScript 实现产出，随后由 **Python 实现独立探测**确认五 feature 状态一致（2026-08-04 实测）。产出方与验证方不同源，这才是有意义的 oracle。