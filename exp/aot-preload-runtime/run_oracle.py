#!/usr/bin/env python3
"""Dual-mode Bun AOT (BUNAOT01, Claude 2.1.339+) runtime oracle inside the bubblewrap barrier.

Builds two temporary copies using the repository's own production CLI (`unbun cc aot unlock` and `unbun cc aot embed --preload agent-model`) alongside the untouched clean copy, then runs all three against the isolated mock Messages API from `exp/agent-model-runtime/runtime_probe.py`:

- `clean`: untouched binary (with `BUN_OPTIONS` set to prove `--no-env-options` blocks preload, enum stays restricted, and no `gpt-5.5` subagent request is sent).
- `mode1-unlock`: 18-byte equal-length unlock + `BUN_OPTIONS="--preload=lib/patch/preloads/agent-model.js"`.
- `mode2-embed`: self-contained ELF `.bun` embedded preload, run with NO `BUN_OPTIONS` at all.

Usage: UNBUN_CC_ALLOW_BINARY_EXECUTION=1 python3 -I exp/aot-preload-runtime/run_oracle.py <clean-aot-claude-binary>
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
PRELOAD_SCRIPT = REPO / "lib" / "patch" / "preloads" / "agent-model.js"
sys.path.insert(0, str(REPO / "exp" / "session-gc-runtime"))


def run_one(binary: Path, name: str, state, base_url: str, root: Path, bun_options: str | None) -> dict:
    home = root / f"home-{name}"
    home.mkdir(parents=True, exist_ok=True)
    state.activate(name)
    env = {
        "HOME": str(home),
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "ANTHROPIC_BASE_URL": base_url,
        "ANTHROPIC_API_KEY": "sk-ant-probe",
        "DISABLE_AUTOUPDATER": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "UNBUN_PRELOAD_SENTINEL": "1",
    }
    if bun_options is not None:
        env["BUN_OPTIONS"] = bun_options
    timed_out = False
    try:
        proc = subprocess.run(
            [str(binary), "-p", "--no-session-persistence", "--output-format", "json", "probe"],
            env=env,
            cwd=str(home),
            capture_output=True,
            text=True,
            timeout=90,
        )
        exit_code, stderr = proc.returncode, proc.stderr
    except subprocess.TimeoutExpired as exc:
        timed_out = True
        exit_code = -1
        stderr = (exc.stderr or b"").decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")

    reqs = state.requests.get(name, [])
    agent_schema = None
    for req in reqs:
        for tool in (req.get("body") or {}).get("tools") or []:
            if tool.get("name") == "Agent":
                agent_schema = tool.get("input_schema")
                break
        if agent_schema is not None:
            break
    model_schema = ((agent_schema or {}).get("properties") or {}).get("model")
    return {
        "exit_code": exit_code,
        "timed_out": timed_out,
        "preload_sentinel_seen": "__UNBUN_PRELOAD_OK__" in stderr,
        "agent_tool_advertised": agent_schema is not None,
        "model_schema": model_schema,
        "tool_use_sent": len(reqs) >= 2,
        "subagent_request_observed": any((req.get("body") or {}).get("model") == "gpt-5.5" for req in reqs),
        "models": [(req.get("body") or {}).get("model") for req in reqs],
        "stderr": stderr[-600:],
    }


def inside(root: Path) -> int:
    sys.path.insert(0, str(root / "harness"))
    import runtime_probe as probe

    state = probe.MockState()
    server = ThreadingHTTPServer(("127.0.0.1", 0), probe.MockHandler)
    server.state = state  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    base_url = f"http://{host}:{port}"
    preload_copy = root / "harness" / "agent-model.js"
    results = {}
    try:
        variants = root / "variants"
        results["clean"] = run_one(variants / "claude-clean", "clean", state, base_url, root, f"--preload={preload_copy}")
        results["mode1-unlock"] = run_one(variants / "claude-mode1", "mode1-unlock", state, base_url, root, f"--preload={preload_copy}")
        results["mode2-embed"] = run_one(variants / "claude-mode2", "mode2-embed", state, base_url, root, None)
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

    root = Path(tempfile.mkdtemp(prefix="unbun-aot-preload-runtime-", dir="/tmp"))
    try:
        variants = root / "variants"
        variants.mkdir()
        clean_copy = variants / "claude-clean"
        shutil.copy2(binary, clean_copy)
        clean_copy.chmod(0o755)
        subprocess.run(
            ["bun", "cli.mjs", "cc", "aot", "unlock", "--binary", str(binary), "--out", str(variants / "claude-mode1")],
            check=True,
            cwd=REPO,
            stdout=subprocess.DEVNULL,
        )
        subprocess.run(
            ["bun", "cli.mjs", "cc", "aot", "embed", "--binary", str(binary), "--preload", "agent-model", "--out", str(variants / "claude-mode2")],
            check=True,
            cwd=REPO,
            stdout=subprocess.DEVNULL,
        )

        harness = root / "harness"
        harness.mkdir()
        shutil.copy2(HERE / "run_oracle.py", harness / "run_oracle.py")
        shutil.copy2(REPO / "exp" / "agent-model-runtime" / "runtime_probe.py", harness / "runtime_probe.py")
        shutil.copy2(PRELOAD_SCRIPT, harness / "agent-model.js")

        completed = sandbox.run(["python3", "-I", str(harness / "run_oracle.py"), "--inside", str(root)], tmproot=root, timeout=600)
        if completed.returncode != 0:
            print(completed.stdout, completed.stderr, file=sys.stderr)
            return completed.returncode

        results = json.loads((root / "result.json").read_text())
        print(json.dumps({"binary": str(binary), "root": str(root), "results": results}, indent=2))
        trial_ok = lambda name: results[name]["exit_code"] == 0 and not results[name]["timed_out"] and results[name]["tool_use_sent"] and results[name]["agent_tool_advertised"]
        enum_schema = lambda name: (results[name]["model_schema"] or {}).get("type") == "string" and isinstance((results[name]["model_schema"] or {}).get("enum"), list) and len(results[name]["model_schema"]["enum"]) > 0
        string_schema = lambda name: (results[name]["model_schema"] or {}).get("type") == "string" and "enum" not in (results[name]["model_schema"] or {})
        ok = (
            trial_ok("clean")
            and not results["clean"]["preload_sentinel_seen"]
            and enum_schema("clean")
            and not results["clean"]["subagent_request_observed"]
            and trial_ok("mode1-unlock")
            and results["mode1-unlock"]["preload_sentinel_seen"]
            and string_schema("mode1-unlock")
            and results["mode1-unlock"]["subagent_request_observed"]
            and trial_ok("mode2-embed")
            and results["mode2-embed"]["preload_sentinel_seen"]
            and string_schema("mode2-embed")
            and results["mode2-embed"]["subagent_request_observed"]
        )
        return 0 if ok else 1
    finally:
        shutil.rmtree(root / "variants", ignore_errors=True)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--inside":
        raise SystemExit(inside(Path(sys.argv[2])))
    raise SystemExit(outside(Path(sys.argv[1])))
