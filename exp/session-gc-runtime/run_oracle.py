#!/usr/bin/env python3
"""session-gc / draft-retention 的隔离 runtime oracle —— 外层驱动。

它要裁决的是本次工作里**唯一一个「判错会导致静默数据丢失」的假设**：两个 feature 声明
`requires: []`，依据是「锚点与 agent-model 同处一个模块 blob，而 agent-model 已被真机实测证明
源码补丁在保留 `@bytecode` marker 时照样生效」。

那是**结构性推断加旁证**，不是对 retention 路径本身的测量。反证也确实存在：retention 相关的
字符串常量在 bytecode 区**有副本**，而 agent-model 的 describe 文本没有（见
`docs/session-gc/findings.md` §4）。若该模块运行时真的走 bytecode，源码补丁**静默失效**——
用户以为会话受保护，实际照删。

## 它凭什么算数

三条缺一不可：

1. **正控先行**：clean 副本**必须**删掉 400 天前的文件。没删就说明 sweep 在本 harness 下压根
   没跑，此时 patched 侧的「文件还在」是空跑，记 `inconclusive` 而**不是**通过。
2. **隔离是强制的**：被测进程跑在 `sandbox.py` 的 bwrap 里——整个文件系统只读、真实 home 被空
   tmpfs 盖住、`/run` `/tmp` `/mnt` `/dev/shm` 全部遮罩（只读挂载**挡不住 unix socket**，第一版
   沙箱里 docker daemon 可达）、PID/net/IPC 独立、`--cap-drop ALL`、不继承任何可写 fd。
   屏障本身由 `sandbox.verify_barrier` / `verify_fd_hygiene` / `verify_no_host_ipc` 用**正控**
   证明，而不是靠声明。
3. **补丁由公开 CLI 打**，不是在测试里手工改字节——否则测的是测试自己的实现。

## 用法

    python3 exp/session-gc-runtime/run_oracle.py --clean-binary <path> [--json <out>]

`--clean-binary` 必须是**全 clean** 的目标副本来源。脚本会自己复制、打补丁、跑、还原。
它**不会**碰 live 二进制，也不会碰真实 `~/.claude`。
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sandbox  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
ORACLE = Path(__file__).resolve().parent / "oracle.py"
FEATURES = ("session-gc", "draft-retention")

# 每个标签在 clean 侧的预期存活情况。patched 侧要求**全部存活**。
CLEAN_EXPECTS_DELETED = ("stale_transcript", "stale_todo", "other_session_image")
ALWAYS_SURVIVES = ("fresh_transcript",)


def run_cli(args: list[str], store: Path) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["bun", "cli.mjs", "cc", *args, "--json"],
        cwd=REPO, text=True, capture_output=True, check=False,
        env={**dict(__import__("os").environ), "UNBUN_CC_STORE": str(store)},
    )


def probe(binary: Path, tmproot: Path, label: str) -> dict:
    """在沙箱内跑一次 oracle。整个 harness 里唯一执行 claude 的地方。

    `oracle.py` 必须先复制进 TMPROOT：它的原位置在 `/home/xp/src/unbun/exp/` 下，而沙箱把整个
    `/home/xp` 用空 tmpfs 盖住了——那正是屏障要做的事。仓库内的任何路径在沙箱里都不可见，
    可写根是唯一的通道。
    """
    root = tmproot / f"run-{label}"
    root.mkdir()
    inner_oracle = tmproot / "oracle.py"
    if not inner_oracle.exists():
        shutil.copy2(ORACLE, inner_oracle)
    result = sandbox.run(
        ["python3", str(inner_oracle), str(binary), str(root)],
        tmproot=tmproot,
        timeout=180.0,
    )
    if result.returncode != 0 or not result.stdout.strip():
        return {"label": label, "harness_error": result.stderr.strip()[-600:] or "no stdout"}
    payload = json.loads(result.stdout.strip().splitlines()[-1])
    payload["label"] = label
    return payload


def classify(clean: dict, patched: dict, reverted: dict) -> dict:
    """判定。三态严格分开，空跑绝不记通过。"""
    if "harness_error" in clean:
        return {"verdict": "inconclusive", "why": f"clean 变体 harness 失败：{clean['harness_error']}"}
    if not clean.get("sweep_ran"):
        # 这一条是整套 oracle 的地基。sweep 没跑，后面一切观测都无意义。
        return {
            "verdict": "inconclusive",
            "why": "clean 变体的 retention sweep 从未触发（.last-cleanup 未出现）——"
                   "可能是进程在 5 秒 unref timer 之前退出，或 sweep 被别的条件跳过。"
                   "此时 patched 侧「文件还在」是空跑，不构成证据。",
            "clean_elapsed": clean.get("elapsed_seconds"),
            "clean_timed_out": clean.get("process_timed_out"),
        }

    deleted = [k for k in CLEAN_EXPECTS_DELETED if not clean["survived"].get(k, True)]
    if not deleted:
        return {
            "verdict": "inconclusive",
            "why": "sweep 跑过，但 clean 变体没有删掉任何一个 400 天前的文件——正控未成立，"
                   "说明这些路径在本 harness 下不受 sweep 管辖，patched 侧的存活无从对照。",
            "clean_survived": clean["survived"],
        }

    if "harness_error" in patched:
        return {"verdict": "inconclusive", "why": f"patched 变体 harness 失败：{patched['harness_error']}"}
    if not patched.get("sweep_ran"):
        return {"verdict": "inconclusive", "why": "patched 变体的 sweep 未触发，无法与正控对照"}

    still_deleted = [k for k in deleted if not patched["survived"].get(k, True)]
    fresh_lost = [k for k in ALWAYS_SURVIVES if not patched["survived"].get(k, True)]

    if still_deleted or fresh_lost:
        return {
            "verdict": "fail",
            "why": "补丁未阻止删除——源码补丁很可能未生效（该模块运行时走 bytecode）。"
                   "若确认，requires 必须改为 ['source-exec']。",
            "still_deleted": still_deleted,
            "fresh_lost": fresh_lost,
        }

    regression = None
    if "harness_error" not in reverted and reverted.get("sweep_ran"):
        back = [k for k in deleted if not reverted["survived"].get(k, True)]
        regression = "ok" if set(back) == set(deleted) else f"revert 后未回到正控行为：{back} != {deleted}"

    return {
        "verdict": "pass",
        "why": "clean 侧删除、patched 侧全部存活，且 sweep 两侧都确实跑过。",
        "clean_deleted": deleted,
        "revert_regression": regression,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--clean-binary", required=True, type=Path)
    parser.add_argument("--json", type=Path)
    args = parser.parse_args()

    if not args.clean_binary.is_file():
        print(f"clean binary 不存在：{args.clean_binary}", file=sys.stderr)
        return 2

    # 全目录指纹在本会话运行期间**没有鉴别力**：这个会话自己就在持续往 ~/.claude/projects 写
    # 转录，指纹必然变化，留着它只会制造假警报。改用一个真能区分的谓词：**超过 30 天的转录
    # 数量**。默认 cutoff 是 30 天，真跑过一次 sweep 会把它们全删光；而正常会话只会新增转录，
    # 不会让这个计数下降。
    stale_before = sandbox.count_stale_transcripts()

    with tempfile.TemporaryDirectory(dir="/tmp", prefix="unbun-sgc-oracle-") as raw:
        tmproot = Path(raw)

        # 屏障必须先自证，再放任何东西进去跑。
        barrier = sandbox.verify_barrier(tmproot)
        fds = sandbox.verify_fd_hygiene(tmproot)
        ipc = sandbox.verify_no_host_ipc(tmproot)
        if not (barrier.ok and fds.ok and ipc.ok):
            print(json.dumps({
                "verdict": "refused",
                "why": "隔离屏障自证未通过，拒绝执行 claude 二进制。",
                "barrier_ok": barrier.ok, "fd_ok": fds.ok, "ipc_ok": ipc.ok,
                "visible_sockets": list(ipc.visible_sockets[:10]),
            }, ensure_ascii=False, indent=2))
            return 1

        store = tmproot / "store"
        variants: dict[str, Path] = {}
        for label in ("clean", "patched", "reverted"):
            target = tmproot / f"claude-{label}"
            shutil.copy2(args.clean_binary, target)
            target.chmod(0o755)
            variants[label] = target

        patch_log = {}
        for feature in FEATURES:
            patch_log[f"patch:{feature}"] = run_cli(
                ["patch", "--binary", str(variants["patched"]), "--feature", feature], store
            ).returncode
        for feature in FEATURES:
            run_cli(["patch", "--binary", str(variants["reverted"]), "--feature", feature], store)
        patch_log["revert"] = run_cli(["revert", "--binary", str(variants["reverted"])], store).returncode
        patch_log["reverted_matches_clean"] = (
            variants["reverted"].read_bytes() == variants["clean"].read_bytes()
        )

        results = {label: probe(path, tmproot, label) for label, path in variants.items()}
        verdict = classify(results["clean"], results["patched"], results["reverted"])

    stale_after = sandbox.count_stale_transcripts()
    report = {
        **verdict,
        "patch_log": patch_log,
        "runs": results,
        "isolation": {
            "barrier_ok": barrier.ok,
            "fd_ok": fds.ok,
            "ipc_visible_sockets": len(ipc.visible_sockets),
            "ipc_docker_reachable": ipc.docker_reachable,
        },
        # 事后核对，不是防护层。判据是「超 30 天的转录一个都没少」——真 sweep 会把它们全删光，
        # 而本会话正常写转录只会让这个数不降。全目录指纹在会话运行期间无鉴别力，故不用它。
        "stale_transcripts_before": stale_before,
        "stale_transcripts_after": stale_after,
        "real_claude_untouched": stale_after >= stale_before,
    }
    text = json.dumps(report, ensure_ascii=False, indent=2)
    print(text)
    if args.json:
        args.json.write_text(text + "\n")
    return 0 if verdict["verdict"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
