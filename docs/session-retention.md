# Session Retention Features

| 属性 | 值 |
|---|---|
| 本文回答 | `session-gc` 与 `draft-retention` 修改哪些 Claude Code retention 路径，证据边界是什么 |
| 权威范围 | 当前两套实现的四个 essential sites、运行时行为和已知限制 |
| 不负责 | Shared store 协议、完整 patch transaction、历史评审过程 |
| 最近核对 | 2026-11-10 |
| 核对依据 | 双侧 feature 实现、2.1.214／2.1.217／2.1.220 只读语料、隔离 runtime oracle |

## Feature 边界

最初四个站点曾被设计为单一 `session-gc`，后拆成两个可独立选择的 feature：

| Feature | Sites | 用户可观察目标 |
|---|---|---|
| `session-gc` | `cutoff`、`image-cache` | 停止 retention cutoff 管辖的过期删除，并保留其它会话的图片缓存目录 |
| `draft-retention` | `sweep`、`read-ttl` | 不删除异常残留草稿，并允许 UI 读回超过 24 小时的草稿 |

两者都依赖 `source-exec`，且可精确逆向。下文 retention runtime oracle 曾证明它们在旧 Bun 上不需要 `source-exec`；Bun v1.4.x 预算了模块源码 hash，任何源码改写都要靠 `source-exec` 才生效，依赖因此于 2026-11-05 改为静态必需，见 [Patch manager](patch-manager.md#依赖与目标集合)。

## `session-gc:cutoff`

唯一语义锚是 `cleanupPeriodDays??`。实现向后解析受审计文法，并只替换四字节 core：

```text
clean   ===0
patched ||!0
```

补丁使 cutoff 函数恒返回 `null`。所有读取该 cutoff 的清扫分支因此不删除按 mtime 过期的数据。它不等于关闭 retention 编排器本身；sweep 仍会被调度，统计和 `.last-cleanup` 仍可能更新。

受影响对象包括会话转录及配套目录、todos、logs、telemetry、traces、plans、file history、session env、tasks、uploads、部分 caches 和其它读取同一 cutoff 的 housekeeping 数据。

## `session-gc:image-cache`

该路径独立于 cutoff。启动 housekeeping 会遍历 `~/.claude/image-cache/<sessionId>/`，跳过当前会话并删除其它会话目录。Feature 从日志语义锚 `Cleaned up old image cache: ${` 向前解析 `fs.rm` options，将：

```text
recursive:!0
```

等长替换为：

```text
recursive:!1
```

对目录执行非 recursive remove 会失败，并由该调用点既有 catch 处理；目录存活，后续成功日志也不会执行。替换区间不含 minified 标识符，故可精确逆向。

已知残余：若 image-cache 根下直接存在散落文件而不是 session 目录，非 recursive remove 仍可能删除该文件。真实写入布局为 session 目录，因此当前 oracle 以目录为目标；这一角不应被描述为全局文件保护。

## `draft-retention:sweep`

锚是字符串字面量 `"job_sweep_drafts"`，不包含会漂移的包装函数名。实现向后解析 `.startsWith()` 参数，将：

```text
".draft-"
```

等长替换为：

```text
"/draft-"
```

`readdir` 返回的 basename 不含 `/`，过滤器恒假，草稿 sweep 不进入删除 map。补过滤器而不是内层 TTL，才能同时挡住“读取失败后仍删除”的路径。

## `draft-retention:read-ttl`

只保留草稿文件不足以恢复用户可见能力。读取函数还会拒绝超过 24 小时的 `ts`。同一锚向前解析：

```text
Date.now()
```

替换为等长的：

```text
(-1/0)/**/
```

`-Infinity - ts > ttl` 恒假，超龄草稿可继续读回。Sweep 与 read TTL 共用同一语义区域；任一文法漂移都使整个 feature `unsupported`。

## Essential 与 Fail-Closed

四个站点全部 essential。锚点缺失只证明旧文法不在，不能证明删除机制已经消失。任一锚缺失或锚存在但文法不匹配时：

- Detect 返回 `unsupported` 和稳定 detail code。
- `apply()`／`reverse()` 在修改任何字节前拒绝。
- Windowed 和 full detection 必须给出相同 state、site count、detail codes 和 substate identity。

新增 Claude 版本若改变结构，正确流程是重新取证并加入 audited variant，不是把 essential 改成 optional 或扩大模糊窗口。

> **当前限制（2026-08-31 实测）**：`draft-retention` 在 2.1.247 起的已装 build（2.1.247／2.1.250／2.1.251）上探测为 `unsupported`，因此在这些 build 上无法应用；`session-gc` 的两个站点在同一批 build 上仍然 clean。本文描述的是受审计文法的设计形态，不是它在最新 build 上的可用性。重新取证的稳定入口是 [`upstream-2-1-247-feature-regrammar`](roadmap.md#upstream-2-1-247-feature-regrammar)。

## Runtime Oracle

隔离 harness 对 clean、patched、reverted 三个临时副本运行真实 retention 路径。有效证据必须同时满足：

1. Clean 正控先触发 sweep，且删除 400 天前的 transcript／todo／其它会话 image-cache。
2. Patched 侧同一 sweep 确实触发，但目标全部存活。
3. Reverted 侧恢复 clean 删除行为，binary 逐字节回到源副本。
4. 草稿不仅留在磁盘，还能从读取路径拿回内容。

Clean sweep 未触发或没有删除任何受控旧 fixture 时，结果是 `inconclusive`，不是 pass。

已冻结 oracle result 的结论为 pass：clean 删除、patched 保留、reverted 恢复删除。它是在旧 Bun 的 build 上取得的，那时 `requires: []` 足以据此行动；当前 build 上同样的观察必须连同 `source-exec` 一起打上才成立。

## 存储增长与操作边界

停掉全量 cutoff 后，logs、statsig、telemetry、shell snapshots、debug、traces 和 backups 等目录不再按 retention mtime 自动回收，磁盘占用可能持续增长。该副作用是 feature 语义，不应被隐藏成实现细节。使用者需要自行观测和清理；未来如需细粒度档位，应作为新的 feature 规格设计。

配置 `cleanupPeriodDays: 3650` 是无二进制补丁成本的替代方案，但它只推迟删除，且 managed policy 可以覆盖用户设置。补丁提供更硬的行为，不表示配置方案无效。

## 验证

```bash
bun test test/patch/session-gc.test.mjs test/patch/cross-version-anchors.test.mjs test/patch/live-site-range-overlap.test.mjs
uv run --directory python/cc-patch pytest -q tests/test_session_gc.py tests/test_cross_version_anchors.py tests/test_site_grammar_live_windows.py
```

这些命令只读已安装 binary 或使用合成 fixture，不执行真实 Claude。完整 runtime oracle 必须按 [`exp/session-gc-runtime/README.md`](../exp/session-gc-runtime/README.md) 的显式隔离流程运行。

## 待改进事项

- 观察无界增长带来的真实磁盘压力；若清理返工代价不可接受，再设计细分 retention feature。
- 新 Claude variant 出现 `unsupported` 时重新取证，禁止直接放宽文法。
- Image-cache 根下的散落文件不在当前目录保护 oracle 内，稳定入口是 [`session-retention-image-cache-loose-files`](roadmap.md#session-retention-image-cache-loose-files)。

## 相关文档

- [Patch manager](patch-manager.md)
- [测试与 oracle](testing.md)
- [路线图](roadmap.md)
