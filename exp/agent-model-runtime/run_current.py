#!/usr/bin/env python3
"""Current-build agent-model runtime oracle (Claude 2.1.314+, Bun 1.4.x), run inside the bubblewrap barrier.

The outer invocation builds three temporary copies with the repository's JavaScript features (`build_variants.mjs`) and then re-enters itself inside `exp/session-gc-runtime/sandbox.py`. Inside the sandbox the network namespace is private, so the mock Messages API from `runtime_probe.py` starts there too. Each copy runs one `-p` turn whose mock response asks for an Agent call with `model=gpt-5.5`.

Observed facts per copy: the `model` JSON schema the first request advertises for the Agent tool, and whether a child request with `model=gpt-5.5` reached the mock.

Usage: UNBUN_CC_ALLOW_BINARY_EXECUTION=1 python3 -I exp/agent-model-runtime/run_current.py <clean-claude-binary>
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(REPO / "exp" / "session-gc-runtime"))


def inside(root: Path) -> int:
    import runtime_probe as probe

    variants = json.loads((root / "variants" / "variants.json").read_text())
    state = probe.MockState()
    server = ThreadingHTTPServer(("127.0.0.1", 0), probe.MockHandler)
    server.state = state  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    results = {}
    try:
        for name, entry in variants.items():
            run = probe.run_variant(Path(entry["path"]), name, state, f"http://{host}:{port}", root, 90)
            schema = run["agent_schema"] or {}
            results[name] = {
                "states": {"source-exec": entry["source-exec"], "agent-model": entry["agent-model"]},
                "agent_tool_advertised": run["agent_tool_advertised"],
                "model_schema": (schema.get("properties") or {}).get("model"),
                "tool_use_sent": run["tool_use_sent"],
                "subagent_request_observed": run["subagent_request_observed"],
                "exit_code": run["client"]["exit_code"],
                "timed_out": run["client"]["timed_out"],
                "stderr": run["client"]["stderr"][-600:],
            }
    finally:
        server.shutdown()
        server.server_close()
    (root / "result.json").write_text(json.dumps(results, indent=2) + "\n")
    return 0


def outside(binary: Path) -> int:
    if os.environ.get("UNBUN_CC_ALLOW_BINARY_EXECUTION") != "1":
        print("refusing to execute a Claude binary without UNBUN_CC_ALLOW_BINARY_EXECUTION=1", file=sys.stderr)
        return 2
    import sandbox

    root = Path(tempfile.mkdtemp(prefix="unbun-agent-model-current-", dir="/tmp"))
    try:
        subprocess.run(["bun", str(HERE / "build_variants.mjs"), str(binary), str(root / "variants")], check=True, cwd=REPO, stdout=subprocess.DEVNULL)
        # 沙箱用空 tmpfs 盖住真实 home，仓库在其下不可见；把本脚本与 mock 所在模块复制进唯一可写的 root 再从那里运行。
        harness = root / "harness"
        harness.mkdir()
        for name in ("run_current.py", "runtime_probe.py"):
            shutil.copy2(HERE / name, harness / name)
        completed = sandbox.run(["python3", "-I", str(harness / "run_current.py"), "--inside", str(root)], tmproot=root, timeout=600)
        if completed.returncode != 0:
            print(completed.stdout, completed.stderr, file=sys.stderr)
            return completed.returncode
        results = json.loads((root / "result.json").read_text())
        print(json.dumps({"binary": str(binary), "root": str(root), "results": results}, indent=2))
        # enum 的 JSON schema 同样带 `"type": "string"`，「不受限」必须同时没有 `enum`；负对照必须跑完收到工具调用、显式观测到带 enum 的 string schema 且未发出子请求，不能把启动失败或超时当通过。
        completed_trial = lambda name: results[name]["exit_code"] == 0 and not results[name]["timed_out"] and results[name]["tool_use_sent"] and results[name]["agent_tool_advertised"]
        string_schema = lambda name: (results[name]["model_schema"] or {}).get("type") == "string" and "enum" not in (results[name]["model_schema"] or {})
        enum_schema = lambda name: (results[name]["model_schema"] or {}).get("type") == "string" and isinstance((results[name]["model_schema"] or {}).get("enum"), list) and len(results[name]["model_schema"]["enum"]) > 0
        ok = (
            completed_trial("clean")
            and enum_schema("clean")
            and not results["clean"]["subagent_request_observed"]
            and completed_trial("agent-model")
            and enum_schema("agent-model")
            and not results["agent-model"]["subagent_request_observed"]
            and completed_trial("source-exec+agent-model")
            and string_schema("source-exec+agent-model")
            and results["source-exec+agent-model"]["subagent_request_observed"]
        )
        return 0 if ok else 1
    finally:
        shutil.rmtree(root / "variants", ignore_errors=True)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--inside":
        raise SystemExit(inside(Path(sys.argv[2])))
    raise SystemExit(outside(Path(sys.argv[1])))
