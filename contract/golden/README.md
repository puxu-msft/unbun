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
| `claude-v2/synthetic-clean.bin` | 2012 bytes | `22c51f23f9c92c7d7079137799e0179773fbcc3afebc4c6e1035adf80af9fac9` | 五 feature 全 `clean` |
| `claude-v2/synthetic-all-patched.bin` | 2012 bytes | `bbb422289a88823e89775d92db236496c41bae3f373a0d2995e7cfc3428cfe89` | 五 feature 全 `patched` |

**为什么新增一对而不是改 v1 那对**：`claude-v1` 的两个文件是从退役实现逐字节核对迁入的**历史证据**，往里加 `session-gc` / `draft-retention` 的锚点会毁掉它的 provenance。这两个新 feature 在 v1 blob 上报 `unsupported` 是**正确观测**，不是缺陷——引用 v1 的测试应当断言这一点，而不是要求全 clean。

**构造是 v1 clean 字节的严格超集**：前 1031 字节与 `claude-v1/synthetic-2.1.175-clean.bin` **逐字节相同**（`cmp` 在 1031 处 EOF、无差异字节），其后追加 981 字节的四段新站点 minified 片段。因此人工复核 byte diff 的成本就是看一眼追加段。

**image-cache 的 logger 名刻意与已审计语料不同**：追加段里那句日志调用写的是 `$z9(`，而真机 2.1.214 是 `T(`、2.1.217/2.1.220 是 `w(`，JS 本地合成语料是 `qq7(`。这不是笔误。该站点的文法曾经真的把 `w` 焊死，导致 2.1.214 被误报 `unsupported`，而两侧单元测试全绿——夹具都从同一版本复制而来，谁也没有鉴别力。取独立名字之后，golden 与其他语料构成**双向** oracle：实现若焊死真机／本地拼写，golden 变红；若反过来焊死 `$z9`，其他合成语料变红。单一名字总能被写死，两个不同来源的名字不能被同一个常量同时满足。`$z9` 多字符且含数字，顺带证明文法没有假设 logger 是单字符。生成器以 `AUDITED_NON_GOLDEN_LOGGER_SPELLINGS` 机械挡住把它改回任一**已审计**的非 golden 拼写；该集合不冒充未来所有 Claude build 的完备枚举，新 build 出现第三种真机拼写时必须先追加再复核独立性。

两个方向**都是无条件的**，但机制不同，值得写清楚免得下一个人以为只靠 golden 一件东西：每种语言的**本地合成语料**用的拼写都与 golden 不同——Python 的 `make_bundle()` 用 `w`（`python/cc-patch/tests/conftest.py:43`），JS 的 `test/patch/session-gc.test.mjs` corpus 用 `qq7`。于是 `test_golden.py::test_cross_feature_apply_matches_frozen_golden_bytes` 这**一个**函数里就同时躺着 `$z9` 与 `w` 两份语料，焊死任一个都会红。实测：焊死 `w` 与焊死 `$z9` 各让它变红一次。

真机跨版本用例（`test.skipIf(versions.length < 2)` / Python 同名用例）是**第三重**覆盖，只在装了两个及以上 Claude 版本的机器上跑；它不是这两个方向的唯一看守，缺它并不会让任何一个方向失守。

**生成方式与自证**：由 `claude-v2/_generate.mjs` 复现（`--check` 只校验不写盘）。它不手写 patched 字节，而是让**生产实现**依拓扑序 apply 出来——手写会让 golden 与实现同源出错、一起绿。生成期自证：五 feature 在 clean 侧全 `clean`、patched 侧全 `patched`、两文件等长、clean 是历史字节的超集、image-cache logger 名不等于任何已审计非 golden 拼写，任一条不成立即拒绝写盘。

**跨实现验证**：这两个文件由 JavaScript 实现产出，随后由 **Python 实现独立探测**确认五 feature 状态一致（2026-08-04 实测）。产出方与验证方不同源，这才是有意义的 oracle。