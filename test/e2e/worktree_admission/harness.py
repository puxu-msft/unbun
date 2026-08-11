from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import threading
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from test.e2e.worktree_admission.mock_upstream import (
    build_text_stream,
    build_tool_use_stream,
    require_tool_result,
)


REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_CLAUDE = Path(
    os.environ.get(
        "UNBUN_CC_E2E_BINARY",
        "/home/xp/.local/share/claude/versions/2.1.222",
    )
)
TOOL_USE_IDS = [
    "toolu_enter_a",
    "toolu_enter_b",
    "toolu_write_b",
    "toolu_write_a",
    "toolu_git_explicit_4",
    "toolu_git_shell_negative",
    "toolu_git_named_twice",
]


def _run(*args: str, cwd: Path) -> str:
    return subprocess.run(
        args,
        cwd=cwd,
        check=True,
        text=True,
        capture_output=True,
    ).stdout


def _git_value(worktree: Path, *args: str) -> str:
    return _run("git", *args, cwd=worktree).strip()


def _is_error(block: dict[str, object]) -> bool:
    return block.get("is_error") is True


@dataclass(frozen=True)
class ResolverCaseResult:
    case_id: str
    registered_before: bool
    prunable_before: bool
    locked_before: bool
    is_error: bool
    content: str
    tool_use_id: str
    tool_result_id: str
    porcelain_before: str
    porcelain_after: str


@dataclass(frozen=True)
class GitGuardScenarioResult:
    returncode: int
    stderr: str
    patch_applied: list[str] | None
    patch_edits: int | None
    tool_use_ids: list[str]
    tool_result_ids: list[str]
    tool_result_errors: list[bool]
    tool_result_contents: list[str]
    commands: list[str]


@dataclass(frozen=True)
class AdmissionScenarioResult:
    returncode: int
    stderr: str
    patch_applied: list[str] | None
    patch_edits: int | None
    tool_use_ids: list[str]
    tool_result_ids: list[str]
    tool_result_errors: list[bool]
    tool_result_contents: list[str]
    marker_b_exists: bool
    marker_b_content: str | None
    marker_a_exists: bool
    worktree_porcelain_before: str
    worktree_porcelain_after: str
    a_head_before: str
    a_head_after: str
    b_head_before: str
    b_head_after: str
    a_branch_before: str
    a_branch_after: str
    b_branch_before: str
    b_branch_after: str
    final_result: str | None


class _ScenarioServer:
    def __init__(self, actions: list[tuple[str, dict[str, object]]]) -> None:
        self.actions = actions
        self.requests: list[dict[str, Any]] = []
        self.tool_results: list[dict[str, object]] = []
        self.turn = 0
        self.error: Exception | None = None
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length", "0"))
                body = json.loads(self.rfile.read(length))
                owner.requests.append(body)
                pathname = urlsplit(self.path).path
                if pathname == "/v1/messages/count_tokens":
                    self._write(200, b'{"input_tokens":1}', "application/json")
                    return
                if pathname != "/v1/messages":
                    self._write(
                        404,
                        b'{"type":"error","error":{"type":"not_found_error","message":"unexpected path"}}',
                        "application/json",
                    )
                    return
                try:
                    turn = owner.turn
                    if turn > 0:
                        owner.tool_results.append(
                            dict(
                                require_tool_result(
                                    body,
                                    expected_tool_use_id=TOOL_USE_IDS[turn - 1],
                                )
                            )
                        )
                    model = str(body.get("model", "claude-opus-5"))
                    if turn < len(owner.actions):
                        tool_name, tool_input = owner.actions[turn]
                        payload = build_tool_use_stream(
                            model=model,
                            tool_name=tool_name,
                            tool_use_id=TOOL_USE_IDS[turn],
                            tool_input=tool_input,
                            message_id=f"msg_admission_{turn}",
                        )
                    else:
                        payload = build_text_stream(
                            model=model,
                            text="scenario complete",
                            message_id="msg_admission_done",
                        )
                    owner.turn = turn + 1
                    self._write(200, payload, "text/event-stream")
                except Exception as error:  # noqa: BLE001 - preserve server-side protocol failures for the caller.
                    owner.error = error
                    payload = json.dumps(
                        {
                            "type": "error",
                            "error": {
                                "type": "invalid_request_error",
                                "message": repr(error),
                            },
                        },
                        separators=(",", ":"),
                    ).encode()
                    self._write(400, payload, "application/json")

            def _write(self, status: int, payload: bytes, content_type: str) -> None:
                self.send_response(status)
                self.send_header("content-type", content_type)
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, _format: str, *_args: object) -> None:
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def base_url(self) -> str:
        host, port = self.server.server_address
        return f"http://{host}:{port}"

    def __enter__(self) -> "_ScenarioServer":
        self.thread.start()
        return self

    def __exit__(self, *_args: object) -> None:
        self.server.shutdown()
        self.thread.join(timeout=5)
        self.server.server_close()


def _normalize_worktree_fixture_to_clean(binary: Path) -> None:
    script = r'''
import { readFile, writeFile } from "node:fs/promises"
import { claudeFeatureRegistry } from "./lib/patch/targets/claude/index.mjs"
const binary = process.env.UNBUN_CC_E2E_MUTATION_BINARY
let bytes = await readFile(binary)
for (const name of ["worktree-admission", "source-exec"]) {
  const feature = claudeFeatureRegistry.get(name)
  const state = feature.detect(bytes).state
  if (state === "unsupported") throw new Error(`${name} fixture state is ${state}`)
  if (state !== "clean") {
    const desired = feature.observe_substates(bytes).map((site) => ({
      ...site,
      state: site.state === "absent" ? "absent" : "clean",
    }))
    bytes = feature.replay_substates(bytes, desired).bytes
  }
}
for (const name of ["source-exec", "worktree-admission"]) {
  const state = claudeFeatureRegistry.get(name).detect(bytes).state
  if (state !== "clean") throw new Error(`${name} fixture normalization ended ${state}`)
}
await writeFile(binary, bytes)
'''
    subprocess.run(
        ["bun", "--eval", script],
        cwd=REPO_ROOT,
        env={**os.environ, "UNBUN_CC_E2E_MUTATION_BINARY": str(binary)},
        check=True,
        text=True,
        capture_output=True,
    )


def _apply_without_git_guard_relaxations(binary: Path) -> None:
    script = r'''
import { readFile, writeFile } from "node:fs/promises"
import { claudeFeatureRegistry } from "./lib/patch/targets/claude/index.mjs"
const binary = process.env.UNBUN_CC_E2E_MUTATION_BINARY
let bytes = await readFile(binary)
bytes = claudeFeatureRegistry.get("source-exec").apply(bytes).bytes
const worktree = claudeFeatureRegistry.get("worktree-admission")
const desired = worktree.observe_substates(bytes).map((site) => ({
  ...site,
  // 负控必须让整道护栏保持有效：两个 Git 相关站点都留 clean，否则 shell-exec 站点
  // 会把拒绝分支整体中和，clean 侧就再也观察不到任何阻断。
  state: /:(git-explicit-target|shell-exec-git-guard):/.test(site.id) ? "clean" : "patched",
}))
bytes = worktree.replay_substates(bytes, desired).bytes
if (claudeFeatureRegistry.get("source-exec").detect(bytes).state !== "patched") throw new Error("source-exec mutation failed")
if (worktree.detect(bytes).state !== "mixed") throw new Error("Git guard negative-control mutation failed")
await writeFile(binary, bytes)
'''
    subprocess.run(
        ["bun", "--eval", script],
        cwd=REPO_ROOT,
        env={**os.environ, "UNBUN_CC_E2E_MUTATION_BINARY": str(binary)},
        check=True,
        text=True,
        capture_output=True,
    )


def _apply_legacy_three_site(binary: Path) -> None:
    script = r'''
import { readFile, writeFile } from "node:fs/promises"
import { claudeFeatureRegistry } from "./lib/patch/targets/claude/index.mjs"
const binary = process.env.UNBUN_CC_E2E_MUTATION_BINARY
let bytes = await readFile(binary)
bytes = claudeFeatureRegistry.get("source-exec").apply(bytes).bytes
const worktree = claudeFeatureRegistry.get("worktree-admission")
const desired = worktree.observe_substates(bytes).map((site) => ({
  ...site,
  state: site.id.includes(":managed-root-fallback:") ? "clean" : "patched",
}))
bytes = worktree.replay_substates(bytes, desired).bytes
if (claudeFeatureRegistry.get("source-exec").detect(bytes).state !== "patched") throw new Error("source-exec mutation failed")
if (worktree.detect(bytes).state !== "mixed") throw new Error("legacy three-site mutation failed")
await writeFile(binary, bytes)
'''
    subprocess.run(
        ["bun", "--eval", script],
        cwd=REPO_ROOT,
        env={**os.environ, "UNBUN_CC_E2E_MUTATION_BINARY": str(binary)},
        check=True,
        text=True,
        capture_output=True,
    )


def _stream_records(stdout: str) -> list[dict[str, Any]]:
    return [json.loads(line) for line in stdout.splitlines() if line.strip()]


def _tool_use_ids(records: list[dict[str, Any]]) -> list[str]:
    found = []
    for record in records:
        if record.get("type") != "assistant":
            continue
        for block in record.get("message", {}).get("content", []):
            if block.get("type") == "tool_use":
                found.append(str(block["id"]))
    return found


def _final_result(records: list[dict[str, Any]]) -> str | None:
    result = next((record for record in reversed(records) if record.get("type") == "result"), None)
    return None if result is None else result.get("result")


def _patched_binary(root: Path) -> tuple[Path, list[str], int]:
    binary = root / "claude"
    shutil.copy2(DEFAULT_CLAUDE, binary)
    binary.chmod(binary.stat().st_mode | 0o100)
    # baseline-before-binary 要求 clean 入口字节，而源二进制可能已被部署过。先归一化，使 harness 不依赖 `UNBUN_CC_E2E_BINARY` 恰好处于 clean 态。
    _normalize_worktree_fixture_to_clean(binary)
    patch = subprocess.run(
        [
            "bun",
            "cli.mjs",
            "cc",
            "patch",
            "--binary",
            str(binary),
            "--feature",
            "worktree-admission",
            "--yes",
            "--json",
        ],
        cwd=REPO_ROOT,
        env={**os.environ, "UNBUN_CC_STORE": str(root / "patch-store")},
        check=True,
        text=True,
        capture_output=True,
    )
    receipt = json.loads(patch.stdout)["results"][0]
    return binary, list(receipt["applied"]), int(receipt["edits"])


def _run_single_enter(binary: Path, cwd: Path, target: Path, root: Path) -> tuple[subprocess.CompletedProcess[str], dict[str, object], list[str]]:
    actions = [("EnterWorktree", {"path": str(target)})]
    with _ScenarioServer(actions) as server:
        home = root / "home"
        config = root / "config"
        home.mkdir(exist_ok=True)
        config.mkdir(exist_ok=True)
        process = subprocess.run(
            [
                str(binary),
                "--print",
                "Use the supplied EnterWorktree tool exactly as directed by the upstream response.",
                "--output-format",
                "stream-json",
                "--verbose",
                "--tools",
                "EnterWorktree",
                "--model",
                "claude-opus-5",
                "--permission-mode",
                "acceptEdits",
                "--disable-slash-commands",
                "--no-session-persistence",
            ],
            cwd=cwd,
            env={
                "HOME": str(home),
                "USER": os.environ.get("USER", "user"),
                "SHELL": os.environ.get("SHELL", "/bin/bash"),
                "PATH": os.environ["PATH"],
                "CLAUDE_CONFIG_DIR": str(config),
                "ANTHROPIC_BASE_URL": server.base_url,
                "ANTHROPIC_AUTH_TOKEN": "mock-token",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                "CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK": "1",
                "CLAUDE_CODE_MAX_RETRIES": "0",
            },
            text=True,
            capture_output=True,
            timeout=90,
            check=False,
        )
    if server.error is not None:
        raise AssertionError(f"mock upstream failed: {server.error!r}")
    if len(server.tool_results) != 1:
        raise AssertionError(f"expected one tool result, got {server.tool_results!r}")
    records = _stream_records(process.stdout)
    return process, server.tool_results[0], _tool_use_ids(records)


def run_resolver_corpus() -> list[ResolverCaseResult]:
    case_ids = (
        "nested-registered",
        "main-worktree",
        "current-directory",
        "unregistered-directory",
        "external-repository",
        "prunable-worktree",
        "broken-backlink",
    )
    results: list[ResolverCaseResult] = []
    with tempfile.TemporaryDirectory(prefix="unbun-worktree-corpus-binary-") as binary_temp:
        binary, _applied, _edits = _patched_binary(Path(binary_temp))
        for case_id in case_ids:
            with tempfile.TemporaryDirectory(prefix=f"unbun-worktree-{case_id}-") as temporary:
                root = Path(temporary)
                main = root / "repo"
                main.mkdir()
                _run("git", "init", "-b", "main", cwd=main)
                _run("git", "config", "user.email", "test@example.invalid", cwd=main)
                _run("git", "config", "user.name", "Test", cwd=main)
                (main / "seed.txt").write_text("seed\n")
                _run("git", "add", "seed.txt", cwd=main)
                _run("git", "commit", "-m", "seed", cwd=main)
                linked = main / ".worktree" / "linked"
                _run("git", "worktree", "add", "-b", "linked", str(linked), cwd=main)
                cwd = main
                target = linked
                registered_before = True
                prunable_before = False
                locked_before = False

                if case_id == "nested-registered":
                    nested = main / "nested"
                    nested.mkdir()
                    _run("git", "init", "-b", "nested-main", cwd=nested)
                    _run("git", "config", "user.email", "test@example.invalid", cwd=nested)
                    _run("git", "config", "user.name", "Test", cwd=nested)
                    (nested / "nested.txt").write_text("nested\n")
                    _run("git", "add", "nested.txt", cwd=nested)
                    _run("git", "commit", "-m", "nested", cwd=nested)
                    target = main / "nested-linked"
                    _run("git", "worktree", "add", "-b", "nested-linked", str(target), cwd=nested)
                elif case_id == "main-worktree":
                    target = main
                elif case_id == "current-directory":
                    cwd = linked
                    target = linked
                elif case_id == "unregistered-directory":
                    target = main / "plain-directory"
                    target.mkdir()
                    registered_before = False
                elif case_id == "external-repository":
                    target = root / "external"
                    target.mkdir()
                    _run("git", "init", "-b", "external-main", cwd=target)
                    _run("git", "config", "user.email", "test@example.invalid", cwd=target)
                    _run("git", "config", "user.name", "Test", cwd=target)
                    (target / "external.txt").write_text("external\n")
                    _run("git", "add", "external.txt", cwd=target)
                    _run("git", "commit", "-m", "external", cwd=target)
                    registered_before = False
                elif case_id == "prunable-worktree":
                    shutil.rmtree(linked)
                    linked.mkdir()
                    target = linked
                    prunable_before = "prunable" in _run("git", "worktree", "list", "--porcelain", cwd=main)
                elif case_id == "broken-backlink":
                    git_file = linked / ".git"
                    git_file.write_text("gitdir: /nonexistent/worktree-admin\n")

                porcelain_before = _run("git", "worktree", "list", "--porcelain", cwd=main)
                process, tool_result, tool_use_ids = _run_single_enter(
                    binary, cwd, target, root
                )
                porcelain_after = _run("git", "worktree", "list", "--porcelain", cwd=main)
                results.append(
                    ResolverCaseResult(
                        case_id=case_id,
                        registered_before=registered_before,
                        prunable_before=prunable_before,
                        locked_before=locked_before,
                        is_error=_is_error(tool_result),
                        content=str(tool_result.get("content", "")),
                        tool_use_id=tool_use_ids[0],
                        tool_result_id=str(tool_result["tool_use_id"]),
                        porcelain_before=porcelain_before,
                        porcelain_after=porcelain_after,
                    )
                )
                if process.returncode != 0:
                    raise AssertionError(process.stdout + process.stderr)
    return results


def run_live_lock_case() -> ResolverCaseResult:
    with tempfile.TemporaryDirectory(prefix="unbun-worktree-live-lock-") as temporary:
        root = Path(temporary)
        main = root / "repo"
        main.mkdir()
        _run("git", "init", "-b", "main", cwd=main)
        _run("git", "config", "user.email", "test@example.invalid", cwd=main)
        _run("git", "config", "user.name", "Test", cwd=main)
        (main / "seed.txt").write_text("seed\n")
        _run("git", "add", "seed.txt", cwd=main)
        _run("git", "commit", "-m", "seed", cwd=main)
        linked = main / ".worktree" / "locked"
        _run("git", "worktree", "add", "-b", "locked", str(linked), cwd=main)
        binary, _applied, _edits = _patched_binary(root)

        entered = threading.Event()
        release = threading.Event()
        holder_error: list[Exception] = []
        owner: dict[str, Any] = {"turn": 0, "result": None}

        class HolderHandler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length", "0"))
                body = json.loads(self.rfile.read(length))
                if urlsplit(self.path).path == "/v1/messages/count_tokens":
                    payload = b'{"input_tokens":1}'
                elif owner["turn"] == 0:
                    owner["turn"] = 1
                    payload = build_tool_use_stream(
                        model=str(body.get("model", "claude-opus-5")),
                        tool_name="EnterWorktree",
                        tool_use_id="toolu_holder_enter",
                        tool_input={"path": str(linked)},
                    )
                else:
                    try:
                        owner["result"] = dict(
                            require_tool_result(
                                body, expected_tool_use_id="toolu_holder_enter"
                            )
                        )
                        entered.set()
                        if not release.wait(timeout=60):
                            raise TimeoutError("holder release was not signalled")
                        payload = build_text_stream(
                            model=str(body.get("model", "claude-opus-5")),
                            text="holder released",
                        )
                    except Exception as error:  # noqa: BLE001
                        holder_error.append(error)
                        payload = build_text_stream(
                            model=str(body.get("model", "claude-opus-5")),
                            text="holder failed",
                        )
                self.send_response(200)
                content_type = (
                    "application/json"
                    if urlsplit(self.path).path == "/v1/messages/count_tokens"
                    else "text/event-stream"
                )
                self.send_header("content-type", content_type)
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, _format: str, *_args: object) -> None:
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), HolderHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        holder_root = root / "holder"
        holder_root.mkdir()
        (holder_root / "config").mkdir()
        holder = subprocess.Popen(
            [
                str(binary),
                "--print",
                "Enter the supplied worktree and wait.",
                "--output-format",
                "stream-json",
                "--verbose",
                "--tools",
                "EnterWorktree",
                "--model",
                "claude-opus-5",
                "--permission-mode",
                "acceptEdits",
                "--disable-slash-commands",
                "--no-session-persistence",
            ],
            cwd=main,
            env={
                "HOME": str(holder_root),
                "USER": os.environ.get("USER", "user"),
                "SHELL": os.environ.get("SHELL", "/bin/bash"),
                "PATH": os.environ["PATH"],
                "CLAUDE_CONFIG_DIR": str(holder_root / "config"),
                "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{server.server_address[1]}",
                "ANTHROPIC_AUTH_TOKEN": "mock-token",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                "CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK": "1",
                "CLAUDE_CODE_MAX_RETRIES": "0",
            },
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        lock_created = False
        try:
            if not entered.wait(timeout=30):
                raise AssertionError("holder Claude never entered the worktree")
            _run(
                "git",
                "worktree",
                "lock",
                "--reason",
                f"claude session admission-e2e (pid {holder.pid})",
                str(linked),
                cwd=main,
            )
            lock_created = True
            porcelain_before = _run("git", "worktree", "list", "--porcelain", cwd=main)
            if f"locked claude session admission-e2e (pid {holder.pid})" not in porcelain_before:
                raise AssertionError(f"holder lock was not published:\n{porcelain_before}")
            contender_root = root / "contender"
            contender_root.mkdir()
            process, tool_result, tool_use_ids = _run_single_enter(
                binary, main, linked, contender_root
            )
            porcelain_after = _run("git", "worktree", "list", "--porcelain", cwd=main)
            if process.returncode != 0:
                raise AssertionError(process.stdout + process.stderr)
            return ResolverCaseResult(
                case_id="active-claude-lock",
                registered_before=True,
                prunable_before=False,
                locked_before=True,
                is_error=_is_error(tool_result),
                content=str(tool_result.get("content", "")),
                tool_use_id=tool_use_ids[0],
                tool_result_id=str(tool_result["tool_use_id"]),
                porcelain_before=porcelain_before,
                porcelain_after=porcelain_after,
            )
        finally:
            cleanup_error: Exception | None = None
            if lock_created:
                try:
                    _run("git", "worktree", "unlock", str(linked), cwd=main)
                except Exception as error:  # noqa: BLE001 - finish process/server cleanup before surfacing unlock failure.
                    cleanup_error = error
            release.set()
            try:
                holder.communicate(timeout=15)
            except subprocess.TimeoutExpired:
                holder.kill()
                holder.communicate(timeout=5)
            server.shutdown()
            thread.join(timeout=5)
            server.server_close()
            if holder_error:
                raise AssertionError(f"holder mock failed: {holder_error!r}")
            if cleanup_error is not None:
                raise AssertionError(f"failed to unlock worktree: {cleanup_error!r}")


def run_git_guard_scenario(*, patched: bool) -> GitGuardScenarioResult:
    if not DEFAULT_CLAUDE.is_file():
        raise AssertionError(f"missing Claude binary: {DEFAULT_CLAUDE}")
    with tempfile.TemporaryDirectory(prefix="unbun-worktree-git-guard-") as temporary:
        root = Path(temporary)
        main = root / "repo"
        main.mkdir()
        _run("git", "init", "-b", "main", cwd=main)
        _run("git", "config", "user.email", "test@example.invalid", cwd=main)
        _run("git", "config", "user.name", "Test", cwd=main)
        (main / "seed.txt").write_text("seed\n")
        _run("git", "add", "seed.txt", cwd=main)
        _run("git", "commit", "-m", "seed", cwd=main)
        linked = main / ".worktree" / "B"
        _run("git", "worktree", "add", "-b", "wt-b", str(linked), cwd=main)
        git_dir = Path(_git_value(linked, "rev-parse", "--absolute-git-dir"))

        binary = root / "claude"
        shutil.copy2(DEFAULT_CLAUDE, binary)
        binary.chmod(binary.stat().st_mode | 0o100)
        _normalize_worktree_fixture_to_clean(binary)
        patch_applied = None
        patch_edits = None
        if patched:
            patch = subprocess.run(
                [
                    "bun",
                    "cli.mjs",
                    "cc",
                    "patch",
                    "--binary",
                    str(binary),
                    "--feature",
                    "worktree-admission",
                    "--yes",
                    "--json",
                ],
                cwd=REPO_ROOT,
                env={**os.environ, "UNBUN_CC_STORE": str(root / "patch-store")},
                check=True,
                text=True,
                capture_output=True,
            )
            receipt = json.loads(patch.stdout)["results"][0]
            patch_applied = list(receipt["applied"])
            patch_edits = int(receipt["edits"])
        else:
            _apply_without_git_guard_relaxations(binary)

        command_specs = [
            f"git -C {main} status --short",
            f"git --work-tree={main} status --short",
            f"git --git-dir={git_dir} status --short",
            f"git --git-dir={git_dir} --work-tree={linked} status --short",
            f"cd {main} && git status --short",
            # 最后一条覆盖跨命令段的显式目标。护栏其余「无法验证」分支不在此逐条枚举：22 条分支全部汇流到同一个 `if(<verdict>)` 闸门，而站点覆盖的正是该闸门本身，由单元测试逐字节钉住；在此堆砌无鉴别力的用例只会制造空跑。
            f"git status --short && git -C {main} status --short",
        ]
        actions: list[tuple[str, dict[str, object]]] = [
            ("EnterWorktree", {"path": str(linked)}),
            *[
                (
                    "Bash",
                    {
                        "command": command,
                        "description": f"Probe Git guard case {index}",
                        "timeout": 120_000,
                        "run_in_background": False,
                        "dangerouslyDisableSandbox": False,
                    },
                )
                for index, command in enumerate(command_specs, start=1)
            ],
        ]
        with _ScenarioServer(actions) as server:
            home = root / "home"
            config = root / "config"
            home.mkdir()
            config.mkdir()
            process = subprocess.run(
                [
                    str(binary),
                    "--print",
                    "Use the supplied EnterWorktree and Bash tools exactly as directed by the upstream responses.",
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--tools",
                    "EnterWorktree,Bash",
                    "--model",
                    "claude-opus-5",
                    "--permission-mode",
                    "bypassPermissions",
                    "--disable-slash-commands",
                    "--no-session-persistence",
                ],
                cwd=main,
                env={
                    "HOME": str(home),
                    "USER": os.environ.get("USER", "user"),
                    "SHELL": os.environ.get("SHELL", "/bin/bash"),
                    "PATH": os.environ["PATH"],
                    "CLAUDE_CONFIG_DIR": str(config),
                    "ANTHROPIC_BASE_URL": server.base_url,
                    "ANTHROPIC_AUTH_TOKEN": "mock-token",
                    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                    "CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK": "1",
                    "CLAUDE_CODE_MAX_RETRIES": "0",
                },
                text=True,
                capture_output=True,
                timeout=120,
                check=False,
            )
        if server.error is not None:
            raise AssertionError(f"mock upstream failed: {server.error!r}")
        records = _stream_records(process.stdout)
        return GitGuardScenarioResult(
            returncode=process.returncode,
            stderr=process.stderr,
            patch_applied=patch_applied,
            patch_edits=patch_edits,
            tool_use_ids=_tool_use_ids(records),
            tool_result_ids=[str(result["tool_use_id"]) for result in server.tool_results],
            tool_result_errors=[_is_error(result) for result in server.tool_results],
            tool_result_contents=[str(result.get("content", "")) for result in server.tool_results],
            commands=command_specs,
        )


def run_admission_scenario(
    *, patched: bool, legacy_three_site: bool = False
) -> AdmissionScenarioResult:
    if patched and legacy_three_site:
        raise ValueError("patched and legacy_three_site are mutually exclusive")
    if not DEFAULT_CLAUDE.is_file():
        raise AssertionError(f"missing Claude binary: {DEFAULT_CLAUDE}")
    with tempfile.TemporaryDirectory(prefix="unbun-worktree-admission-") as temporary:
        root = Path(temporary)
        main = root / "repo"
        main.mkdir()
        _run("git", "init", "-b", "main", cwd=main)
        _run("git", "config", "user.email", "test@example.invalid", cwd=main)
        _run("git", "config", "user.name", "Test", cwd=main)
        (main / "seed.txt").write_text("seed\n")
        _run("git", "add", "seed.txt", cwd=main)
        _run("git", "commit", "-m", "seed", cwd=main)
        worktree_a = main / ".worktree" / "A"
        worktree_b = main / ".worktree" / "B"
        _run("git", "worktree", "add", "-b", "wt-a", str(worktree_a), cwd=main)
        _run("git", "worktree", "add", "-b", "wt-b", str(worktree_b), cwd=main)
        marker_b = worktree_b / "b-marker.txt"
        marker_a = worktree_a / "a-marker.txt"
        porcelain_before = _run("git", "worktree", "list", "--porcelain", cwd=main)
        a_head_before = _git_value(worktree_a, "rev-parse", "HEAD")
        b_head_before = _git_value(worktree_b, "rev-parse", "HEAD")
        a_branch_before = _git_value(worktree_a, "branch", "--show-current")
        b_branch_before = _git_value(worktree_b, "branch", "--show-current")

        binary = root / "claude"
        shutil.copy2(DEFAULT_CLAUDE, binary)
        binary.chmod(binary.stat().st_mode | 0o100)
        _normalize_worktree_fixture_to_clean(binary)
        patch_applied = None
        patch_edits = None
        if patched:
            patch_store = root / "patch-store"
            patch = subprocess.run(
                [
                    "bun",
                    "cli.mjs",
                    "cc",
                    "patch",
                    "--binary",
                    str(binary),
                    "--feature",
                    "worktree-admission",
                    "--yes",
                    "--json",
                ],
                cwd=REPO_ROOT,
                env={**os.environ, "UNBUN_CC_STORE": str(patch_store)},
                check=True,
                text=True,
                capture_output=True,
            )
            receipt = json.loads(patch.stdout)["results"][0]
            patch_applied = list(receipt["applied"])
            patch_edits = int(receipt["edits"])
        elif legacy_three_site:
            _apply_legacy_three_site(binary)

        actions = [
            ("EnterWorktree", {"path": str(worktree_a)}),
            ("EnterWorktree", {"path": str(worktree_b)}),
            ("Write", {"file_path": str(marker_b), "content": "B marker\n"}),
            ("Write", {"file_path": str(marker_a), "content": "A marker\n"}),
        ]
        with _ScenarioServer(actions) as server:
            home = root / "home"
            config = root / "config"
            home.mkdir()
            config.mkdir()
            env = {
                "HOME": str(home),
                "USER": os.environ.get("USER", "user"),
                "SHELL": os.environ.get("SHELL", "/bin/bash"),
                "PATH": os.environ["PATH"],
                "CLAUDE_CONFIG_DIR": str(config),
                "ANTHROPIC_BASE_URL": server.base_url,
                "ANTHROPIC_AUTH_TOKEN": "mock-token",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                "CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK": "1",
                "CLAUDE_CODE_MAX_RETRIES": "0",
            }
            process = subprocess.run(
                [
                    str(binary),
                    "--print",
                    "Use the supplied worktree and write tools exactly as directed by the upstream responses.",
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--tools",
                    "EnterWorktree,Write",
                    "--model",
                    "claude-opus-5",
                    "--permission-mode",
                    "acceptEdits",
                    "--disable-slash-commands",
                    "--no-session-persistence",
                ],
                cwd=main,
                env=env,
                text=True,
                capture_output=True,
                timeout=90,
                check=False,
            )
        if server.error is not None:
            raise AssertionError(f"mock upstream failed: {server.error!r}")
        records = _stream_records(process.stdout)
        tool_use_ids = _tool_use_ids(records)
        tool_result_ids = [str(result["tool_use_id"]) for result in server.tool_results]
        contents = [str(result.get("content", "")) for result in server.tool_results]
        errors = [_is_error(result) for result in server.tool_results]
        porcelain_after = _run("git", "worktree", "list", "--porcelain", cwd=main)

        return AdmissionScenarioResult(
            returncode=process.returncode,
            stderr=process.stderr,
            patch_applied=patch_applied,
            patch_edits=patch_edits,
            tool_use_ids=tool_use_ids,
            tool_result_ids=tool_result_ids,
            tool_result_errors=errors,
            tool_result_contents=contents,
            marker_b_exists=marker_b.exists(),
            marker_b_content=marker_b.read_text() if marker_b.exists() else None,
            marker_a_exists=marker_a.exists(),
            worktree_porcelain_before=porcelain_before,
            worktree_porcelain_after=porcelain_after,
            a_head_before=a_head_before,
            a_head_after=_git_value(worktree_a, "rev-parse", "HEAD"),
            b_head_before=b_head_before,
            b_head_after=_git_value(worktree_b, "rev-parse", "HEAD"),
            a_branch_before=a_branch_before,
            a_branch_after=_git_value(worktree_a, "branch", "--show-current"),
            b_branch_before=b_branch_before,
            b_branch_after=_git_value(worktree_b, "branch", "--show-current"),
            final_result=_final_result(records),
        )
