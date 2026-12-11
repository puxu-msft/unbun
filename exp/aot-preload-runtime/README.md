# Bun AOT (`BUNAOT01`) Dual-Mode Preload Runtime Oracle

在 `exp/session-gc-runtime/sandbox.py` 的 bubblewrap 屏障内，使用仓库自己的生产 CLI（`unbun cc aot unlock` 与 `unbun cc aot embed --preload agent-model`）构造三份临时副本并接入本地 mock Messages API，验证两种 AOT 补丁模式在 Claude `2.1.339+` 上的运行时效果：

| 副本 | 环境变量 | preload 探针触发 | Agent 工具 `model` schema | `model=gpt-5.5` 子请求 |
|---|---|---|---|---|
| `clean` | 传入 `BUN_OPTIONS="--preload=..."` | 否（被 `--no-env-options` 拒绝） | `string` + `enum[sonnet, opus, haiku, fable]` | 否 |
| `mode1-unlock`（18B 等长解锁） | 传入 `BUN_OPTIONS="--preload=..."` | 是 | 不受限 `string` | 是 |
| `mode2-embed`（ELF `.bun` 自包含追加） | 不设 `BUN_OPTIONS` | 是 | 不受限 `string` | 是 |

## 运行方式

```bash
UNBUN_CC_ALLOW_BINARY_EXECUTION=1 python3 -I exp/aot-preload-runtime/run_oracle.py ~/.local/share/claude/versions/2.1.341
```

原二进制只读，临时副本在结束时由 `finally` 清理，仅在 `/tmp/unbun-aot-preload-runtime-*` 保留 `result.json`。退出码 0 表示三行观测全部成立。
