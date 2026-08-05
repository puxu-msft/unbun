# 跨实现互操作测试

本目录通过真实进程边界验证 JavaScript `unbun cc` 与 Python `ccpatch` 的共同契约。当前测试使用仓库内两个公开入口，不把 Phase 0 prototype 伪装成产品 CLI。

测试策略见 [`../../docs/testing.md`](../../docs/testing.md)，双实现边界见 [`../../docs/patch-manager.md`](../../docs/patch-manager.md)，shared store 见 [`../../docs/shared-store.md`](../../docs/shared-store.md)。

## Runner 身份

| Runner | 角色 |
|---|---|
| `cli-harness.mjs` | 启动公开 CLI 并规范化动态值 |
| `js-transaction-runner.mjs` | JS 正式 transaction/store API 的黑盒 adapter |
| `python-transaction-runner.py` | Python 正式 transaction/store API 的黑盒 adapter |

Adapters 不实现 feature、store、manifest 或 transaction 语义，只把 JSON request 映射到本语言正式 API。它们是测试边界，不是产品入口。

## 覆盖面

本入口同时覆盖 `test/contract/` 的跨语言 runner 和 contract 消费测试；产品级测试组织、fixtures 与 PTY 分别由 canonical [测试与验收](../../docs/testing.md) 说明。

- Public CLI status differential。
- Baseline 双向建立、消费和 final target replay。
- Snapshot save/list/restore/rm。
- Shared lock contention 和显式 stale cleanup。
- Same-version different-build 拒绝。
- Alternating CLI feature 添加、移除和 revert all。
- Fault injection、错误 code 和 exit severity。
- 真实安装 binary 的只读 probe differential。
- 显式授权的 temporary-copy runtime oracle。

所有 binary 和 store mutation 都使用测试创建的 temporary fixture／temporary store，不修改 live target。

## Normalization

只归一：

- 时间。
- 调用方指定 temporary root 下的绝对路径。
- PID、hostname。
- JSON 中 implementation label。

不归一 state、sites、details、hash、code、exit、boundary identity 或 manifest 字段。Normalization 抹掉业务差异会让互操作测试失去作用。

## 运行

```bash
bun test test/interop
```

Focused store／baseline：

```bash
bun test test/interop/baseline-replay.test.mjs test/interop/store-assets.test.mjs test/interop/faults.test.mjs
```

`runtime-oracle.test.mjs` 只有在 `UNBUN_CC_ALLOW_BINARY_EXECUTION=1` 时运行真实临时副本。普通测试和 clean-checkout gate不得设置该变量。

## 不证明什么

- Adapter 互操作不替代公开 CLI envelope 测试。
- Synthetic fixture 不证明 Windows/macOS runtime。
- 同实现 round-trip 不证明 shared wire 正确。
- 只读 live probe 不授权 target mutation。
