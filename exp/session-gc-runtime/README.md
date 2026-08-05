# Session Retention Runtime Oracle

本实验用真实 Claude Code **临时副本**验证 `session-gc` 和 `draft-retention` 在保留 `@bytecode` marker 时是否生效。它证明 retention 路径的用户可观察行为，不修改 live binary，也不把“站点字节已改变”当成运行时生效的替代 oracle。

当前结论见 [`../../docs/session-retention.md`](../../docs/session-retention.md)，测试安全边界见 [`../../docs/testing.md`](../../docs/testing.md)。历史取证和评审位于对应 agents archive。

## 危害边界

这个实验会执行 Claude binary，因此不能作为普通 test suite 的默认步骤。必须提供全 clean binary 来源，并在 bubblewrap 隔离下运行。Harness 不允许访问真实 home、宿主 Unix sockets 或继承的可写 descriptor；若屏障正控失败，实验拒绝继续。

## 屏障证明

`sandbox.py` 验证：

- 合成 host-home 的只读挂载拒绝写入，canary 不变。
- 空 home tmpfs 隐藏 canary。
- PID 和 file descriptor 隔离。
- 整个沙箱内宿主 Unix socket 数为 0。
- 唯一可写位置是 `/tmp` 下受控 root。

`--ro-bind / /` 本身不够：Unix socket 可穿过只读挂载。Harness 额外遮罩 `/run`、`/tmp`、`/mnt` 和 `/dev/shm`，并以补集枚举而非目录清单自证 IPC 面。

## Oracle

三份副本走相同存活机制：

1. Clean：sweep 必须触发并删除 400 天前 transcript、todo 和其它会话 image-cache。
2. Patched：sweep 必须触发，但受控对象全部存活，超龄 draft 可读回。
3. Reverted：恢复 clean 删除行为，bytes 回到原始副本。

Clean 未触发 sweep 或未删除任何目标时结果为 `inconclusive`。Patched 侧文件存活只有在 clean 正控打响后才是证据。

## 运行

```bash
python3 exp/session-gc-runtime/run_oracle.py --clean-binary /path/to/clean/claude --json /tmp/session-retention-oracle.json
```

前置条件：

- `bwrap` 可用。
- 输入是全 clean Claude binary，不是 live target。
- 仓库的 JavaScript CLI 和 dependencies 可运行。
- Temporary filesystem 有足够空间容纳三份副本。

输出 JSON 区分 `pass`、`fail` 和 `inconclusive`，并保留 clean/patched/reverted 的完整观测。已冻结的项目证据随 agents archive 保存，不在 `docs/` 根放机器结果。

## 不证明什么

- 不证明 Windows/macOS 平台 runtime。
- 不证明所有未来 Claude variants。
- 不证明磁盘增长可接受。
- 不证明 channels 对 source-exec 的依赖。
- 不授权对 live binary 执行 patch 或 runtime test。
