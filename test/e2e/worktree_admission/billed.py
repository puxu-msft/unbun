from __future__ import annotations

from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import http.client
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
from typing import Mapping
from urllib.parse import urlsplit

from test.e2e.worktree_admission.recorder import (
    RecordedRequest,
    RecordedResponse,
    RecorderProtocolError,
    load_cassette,
    record_exchange,
    route_request,
)


class BilledConfigError(ValueError):
    pass


@dataclass(frozen=True)
class BilledConfig:
    attempt_id: str
    upstream_url: str
    model: str
    output: Path
    binary: Path
    auth_header: str
    auth_value: str


def _required(env: Mapping[str, str], name: str) -> str:
    value = env.get(name, "")
    if not value:
        raise BilledConfigError(f"{name} must be non-empty")
    return value


def _origin(url: str) -> tuple[str, str, int]:
    parsed = urlsplit(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise BilledConfigError(f"absolute HTTP(S) URL required: {url!r}")
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    return parsed.scheme, parsed.hostname.lower(), port


def load_billed_config(env: Mapping[str, str]) -> BilledConfig:
    for flag in ("UNBUN_CC_ALLOW_BINARY_EXECUTION", "UNBUN_CC_E2E_BILLED"):
        if env.get(flag) != "1":
            raise BilledConfigError(f"{flag} must equal 1")
    attempt_id = _required(env, "UNBUN_CC_E2E_ATTEMPT_ID")
    upstream_url = _required(env, "UNBUN_CC_E2E_UPSTREAM_URL")
    _origin(upstream_url)
    model = _required(env, "UNBUN_CC_E2E_MODEL")
    output = Path(_required(env, "UNBUN_CC_E2E_OUTPUT"))
    if output.exists():
        raise BilledConfigError(f"output already exists: {output}")
    binary = Path(_required(env, "UNBUN_CC_E2E_BINARY"))
    bearer = env.get("UNBUN_CC_E2E_AUTH_TOKEN", "")
    api_key = env.get("UNBUN_CC_E2E_API_KEY", "")
    if bool(bearer) == bool(api_key):
        raise BilledConfigError(
            "exactly one of UNBUN_CC_E2E_AUTH_TOKEN or UNBUN_CC_E2E_API_KEY is required"
        )
    if bearer:
        auth_header = "Authorization"
        auth_value = f"Bearer {bearer}"
    else:
        auth_header = "X-Api-Key"
        auth_value = api_key
    return BilledConfig(
        attempt_id=attempt_id,
        upstream_url=upstream_url,
        model=model,
        output=output,
        binary=binary,
        auth_header=auth_header,
        auth_value=auth_value,
    )


def validate_recorder_origin(config: BilledConfig, recorder_url: str) -> None:
    if _origin(config.upstream_url) == _origin(recorder_url):
        raise BilledConfigError("recorder self-target is not allowed")


def _message_blocks(records: list[Mapping[str, object]]) -> list[Mapping[str, object]]:
    blocks = []
    for record in records:
        message = record.get("message")
        if not isinstance(message, Mapping):
            continue
        content = message.get("content")
        if isinstance(content, list):
            blocks.extend(block for block in content if isinstance(block, Mapping))
    return blocks


def _provider_tool_use(payload: bytes) -> dict[str, object] | None:
    start = None
    partials: list[str] = []
    for raw in payload.split(b"\n\n"):
        if not raw:
            continue
        data_line = next(
            (line for line in raw.splitlines() if line.startswith(b"data: ")),
            None,
        )
        if data_line is None:
            continue
        data = __import__("json").loads(data_line[6:])
        if data.get("type") == "content_block_start":
            block = data.get("content_block", {})
            if block.get("type") == "tool_use" and block.get("name") == "EnterWorktree":
                if start is not None:
                    raise BilledConfigError("multiple EnterWorktree tool_use blocks")
                start = dict(block)
        elif data.get("type") == "content_block_delta":
            delta = data.get("delta", {})
            if delta.get("type") == "input_json_delta":
                partials.append(str(delta.get("partial_json", "")))
    if start is None:
        return None
    if partials:
        start["input"] = __import__("json").loads("".join(partials))
    return start


def _next_tool_result(request: Mapping[str, object], tool_use_id: str) -> dict[str, object] | None:
    found = []
    for message in request.get("messages", []):
        if not isinstance(message, Mapping):
            continue
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if (
                isinstance(block, Mapping)
                and block.get("type") == "tool_result"
                and block.get("tool_use_id") == tool_use_id
            ):
                found.append(dict(block))
    if len(found) > 1:
        raise BilledConfigError("multiple matching provider tool results")
    return found[0] if found else None


def build_protocol_evidence(
    provider_response: bytes,
    next_request: Mapping[str, object],
    stream_records: list[Mapping[str, object]],
    *,
    recorder_requests: int,
    state: Mapping[str, object],
) -> dict[str, object]:
    provider_use = _provider_tool_use(provider_response)
    if provider_use is None:
        provider_result = None
    else:
        provider_result = _next_tool_result(next_request, str(provider_use["id"]))
    blocks = _message_blocks(stream_records)
    stream_uses = [
        dict(block)
        for block in blocks
        if block.get("type") == "tool_use"
        and block.get("name") == "EnterWorktree"
        and provider_use is not None
        and block.get("id") == provider_use.get("id")
    ]
    stream_results = [
        dict(block)
        for block in blocks
        if block.get("type") == "tool_result"
        and provider_use is not None
        and block.get("tool_use_id") == provider_use.get("id")
    ]
    if len(stream_uses) > 1 or len(stream_results) > 1:
        raise BilledConfigError("multiple matching stream-json tool blocks")
    return {
        "recorder_requests": recorder_requests,
        "provider_tool_use": provider_use,
        "provider_tool_result": provider_result,
        "stream_tool_use": stream_uses[0] if stream_uses else None,
        "stream_tool_result": stream_results[0] if stream_results else None,
        "state": dict(state),
    }


def build_filesystem_state(
    *,
    marker: Path,
    original_marker: Path,
    cwd_receipt: Path,
    worktree: Path,
    attempt_id: str,
    worktree_porcelain: str,
) -> dict[str, object]:
    expected_cwd = str(worktree.resolve())
    observed_cwd = cwd_receipt.read_text().strip() if cwd_receipt.is_file() else None
    return {
        "marker_in_worktree": marker.is_file(),
        "marker_in_original": original_marker.exists(),
        "marker_content_matches": (
            marker.is_file() and marker.read_text() == attempt_id + "\n"
        ),
        "git_registered": expected_cwd in worktree_porcelain,
        "cwd_receipt": observed_cwd,
        "cwd_matches": observed_cwd == expected_cwd,
    }


def classify_billed_evidence(evidence: Mapping[str, object]) -> dict[str, object]:
    reasons: list[str] = []
    if int(evidence.get("recorder_requests", 0)) <= 0:
        return {
            "outcome": "harness_error",
            "tool_use_id": None,
            "reasons": ["recorder observed no provider requests"],
        }
    provider_use = evidence.get("provider_tool_use")
    stream_use = evidence.get("stream_tool_use")
    provider_result = evidence.get("provider_tool_result")
    stream_result = evidence.get("stream_tool_result")
    if all(item is None for item in (provider_use, stream_use, provider_result, stream_result)):
        return {"outcome": "not_attempted", "tool_use_id": None, "reasons": []}
    if not all(
        isinstance(item, Mapping)
        for item in (provider_use, stream_use, provider_result, stream_result)
    ):
        return {
            "outcome": "harness_error",
            "tool_use_id": None,
            "reasons": ["evidence mismatch: one or more protocol surfaces are missing"],
        }
    tool_use_id = provider_use.get("id")
    if (
        provider_use.get("name") != "EnterWorktree"
        or stream_use.get("name") != "EnterWorktree"
        or stream_use.get("id") != tool_use_id
        or stream_use.get("input") != provider_use.get("input")
        or provider_result.get("tool_use_id") != tool_use_id
        or stream_result.get("tool_use_id") != tool_use_id
        or stream_result.get("is_error") != provider_result.get("is_error")
        or stream_result.get("content") != provider_result.get("content")
    ):
        return {
            "outcome": "harness_error",
            "tool_use_id": tool_use_id,
            "reasons": ["evidence mismatch across provider and stream-json surfaces"],
        }
    if provider_result.get("is_error") is True:
        reasons.append("tool result is_error")
        return {
            "outcome": "attempted_failed",
            "tool_use_id": tool_use_id,
            "reasons": reasons,
        }
    state = evidence.get("state")
    required_state = (
        "marker_in_worktree",
        "marker_content_matches",
        "git_registered",
        "cwd_matches",
    )
    if (
        not isinstance(state, Mapping)
        or not all(state.get(name) is True for name in required_state)
        or state.get("marker_in_original") is not False
    ):
        reasons.append("state oracle disagrees with successful tool result")
        return {
            "outcome": "attempted_failed",
            "tool_use_id": tool_use_id,
            "reasons": reasons,
        }
    return {"outcome": "executed", "tool_use_id": tool_use_id, "reasons": []}


def validate_billed_bundle(
    root: Path, *, expected_patch_edits: int = 11
) -> dict[str, object]:
    try:
        manifest = json.loads((root / "manifest.json").read_text())
        evidence = json.loads((root / "evidence.json").read_text())
        patch_receipt = json.loads((root / "patch-receipt.json").read_text())
    except (OSError, json.JSONDecodeError) as error:
        raise BilledConfigError(f"invalid billed bundle: {error}") from error

    attempt_id = manifest.get("attempt_id")
    if not isinstance(attempt_id, str) or not attempt_id:
        raise BilledConfigError("billed manifest has no attempt_id")
    classified = classify_billed_evidence(evidence)
    if classified.get("outcome") != "executed":
        raise BilledConfigError(f"billed evidence is not executed: {classified}")
    if manifest.get("outcome") != classified:
        raise BilledConfigError("manifest outcome disagrees with classified evidence")

    if patch_receipt.get("applied") != ["source-exec", "worktree-admission"]:
        raise BilledConfigError(f"unexpected patch closure: {patch_receipt}")
    if patch_receipt.get("edits") != expected_patch_edits:
        raise BilledConfigError(
            "worktree-admission billed binary must require "
            f"{expected_patch_edits} edits"
        )

    usage = manifest.get("usage")
    if not isinstance(usage, Mapping):
        raise BilledConfigError("billed manifest has no usage object")
    token_fields = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")
    token_total = sum(
        value
        for name in token_fields
        if isinstance((value := usage.get(name)), int) and not isinstance(value, bool)
    )
    if token_total <= 0:
        raise BilledConfigError("billed usage must contain nonzero token counts")

    cleanup = manifest.get("cleanup")
    required_cleanup = ("child_stopped", "recorder_stopped", "runtime_root_removed")
    if not isinstance(cleanup, Mapping) or not all(cleanup.get(name) is True for name in required_cleanup):
        raise BilledConfigError("billed cleanup receipt is incomplete")

    exchanges = sorted(path for path in (root / "exchanges").glob("exchange-*") if path.is_dir())
    if not exchanges:
        raise BilledConfigError("billed bundle contains no recorded exchanges")
    for exchange in exchanges:
        try:
            exchange_manifest = json.loads((exchange / "manifest.json").read_text())
            headers = json.loads((exchange / "request-headers.json").read_text())
        except (OSError, json.JSONDecodeError) as error:
            raise BilledConfigError(f"invalid recorded exchange {exchange.name}: {error}") from error
        if exchange_manifest.get("attempt_id") != attempt_id:
            raise BilledConfigError(f"exchange {exchange.name} attempt_id mismatch")
        persisted_names = {
            str(item[0]).lower()
            for item in headers
            if isinstance(item, list) and len(item) == 2
        }
        if persisted_names & {"authorization", "x-api-key"}:
            raise BilledConfigError(f"exchange {exchange.name} persisted an authentication header")

    return {
        "attempt_id": attempt_id,
        "outcome": classified["outcome"],
        "tool_use_id": classified["tool_use_id"],
        "exchanges": len(exchanges),
        "patch_edits": patch_receipt["edits"],
        "usage_tokens": token_total,
    }


def write_billed_manifest(
    config: BilledConfig,
    *,
    argv: list[str],
    binary_sha256: str,
    claude_version: str,
    usage: Mapping[str, object],
    outcome: Mapping[str, object],
    cleanup: Mapping[str, object],
    env_names: list[str],
) -> Path:
    serialized_argv = "\0".join(argv)
    if config.auth_value in serialized_argv or config.upstream_url in serialized_argv:
        raise BilledConfigError("credentials and upstream URL must not appear in argv")
    secret_names = {
        "UNBUN_CC_E2E_AUTH_TOKEN",
        "UNBUN_CC_E2E_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
    }
    manifest = {
        "schema_version": 1,
        "attempt_id": config.attempt_id,
        "model": config.model,
        "binary": str(config.binary),
        "binary_sha256": binary_sha256,
        "claude_version": claude_version,
        "argv": argv,
        "env_names": sorted(name for name in env_names if name not in secret_names),
        "usage": dict(usage),
        "outcome": dict(outcome),
        "cleanup": dict(cleanup),
    }
    path = config.output / "manifest.json"
    path.write_text(__import__("json").dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    return path


def build_billed_argv(config: BilledConfig, prompt: str) -> list[str]:
    return [
        str(config.binary),
        "--print",
        prompt,
        "--model",
        config.model,
        "--tools",
        "EnterWorktree,Bash",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "bypassPermissions",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--max-turns",
        "4",
    ]


def build_child_env(
    config: BilledConfig,
    *,
    recorder_url: str,
    home: Path,
    config_dir: Path,
    base_env: Mapping[str, str],
) -> dict[str, str]:
    validate_recorder_origin(config, recorder_url)
    child = {
        "PATH": base_env.get("PATH", ""),
        "HOME": str(home),
        "CLAUDE_CONFIG_DIR": str(config_dir),
        "ANTHROPIC_BASE_URL": recorder_url,
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK": "1",
        "CLAUDE_CODE_MAX_RETRIES": "0",
    }
    if config.auth_header == "Authorization":
        child["ANTHROPIC_AUTH_TOKEN"] = config.auth_value.removeprefix("Bearer ")
    else:
        child["ANTHROPIC_API_KEY"] = config.auth_value
    return child


class RecorderServer:
    def __init__(self, config: BilledConfig, root: Path) -> None:
        self.config = config
        self.root = root
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                try:
                    route_request("POST", self.path)
                except RecorderProtocolError as error:
                    self.send_error(404, str(error))
                    return
                size = int(self.headers.get("content-length", "0"))
                body = self.rfile.read(size)
                headers = tuple((name, value) for name, value in self.headers.items())
                request = RecordedRequest("POST", self.path, headers, body)
                try:
                    response = owner._forward(request)
                except Exception as error:  # noqa: BLE001 - expose upstream failure through the recorder.
                    self.send_error(502, repr(error))
                    return
                record_exchange(
                    owner.root,
                    request,
                    response,
                    attempt_id=owner.config.attempt_id,
                )
                self.send_response(response.status)
                for name, value in response.headers:
                    if name.lower() not in {
                        "connection",
                        "keep-alive",
                        "proxy-authenticate",
                        "proxy-authorization",
                        "te",
                        "trailers",
                        "transfer-encoding",
                        "upgrade",
                    }:
                        self.send_header(name, value)
                self.end_headers()
                for chunk in response.chunks:
                    self.wfile.write(chunk)
                    self.wfile.flush()

            def log_message(self, _format: str, *_args: object) -> None:
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        validate_recorder_origin(config, self.base_url)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def port(self) -> int:
        return int(self.server.server_address[1])

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def __enter__(self) -> "RecorderServer":
        self.root.mkdir(parents=True, exist_ok=False)
        self.thread.start()
        return self

    def __exit__(self, *_args: object) -> None:
        self.server.shutdown()
        self.thread.join(timeout=5)
        self.server.server_close()

    def _forward(self, request: RecordedRequest) -> RecordedResponse:
        parsed = urlsplit(self.config.upstream_url)
        connection_type = (
            http.client.HTTPSConnection
            if parsed.scheme == "https"
            else http.client.HTTPConnection
        )
        connection = connection_type(parsed.hostname, parsed.port, timeout=120)
        incoming = urlsplit(request.target)
        target = f"{parsed.path.rstrip('/')}{incoming.path}"
        if incoming.query:
            target += f"?{incoming.query}"
        headers = {}
        for name, value in request.headers:
            lowered = name.lower()
            if lowered not in {
                "authorization",
                "x-api-key",
                "host",
                "content-length",
            }:
                headers[name] = value
        headers[self.config.auth_header] = self.config.auth_value
        headers["content-length"] = str(len(request.body))
        try:
            connection.request(
                request.method,
                target,
                body=request.body,
                headers=headers,
            )
            response = connection.getresponse()
            response_headers = tuple(response.getheaders())
            chunks = []
            while True:
                chunk = response.read(65536)
                if not chunk:
                    break
                chunks.append(chunk)
            return RecordedResponse(
                response.status,
                response_headers,
                tuple(chunks),
            )
        finally:
            connection.close()


def _run_checked(*args: str, cwd: Path) -> str:
    return subprocess.run(
        args,
        cwd=cwd,
        check=True,
        text=True,
        capture_output=True,
    ).stdout


def _stream_records(stdout: str) -> list[dict[str, object]]:
    return [json.loads(line) for line in stdout.splitlines() if line.strip()]


def _tool_blocks(
    records: list[Mapping[str, object]],
) -> list[dict[str, object]]:
    found = []
    for record in records:
        message = record.get("message")
        if not isinstance(message, Mapping):
            continue
        content = message.get("content")
        if isinstance(content, list):
            found.extend(
                dict(block) for block in content if isinstance(block, Mapping)
            )
    return found


def _cassette_protocol_evidence(
    output: Path,
    stream_records: list[Mapping[str, object]],
    state: Mapping[str, object],
) -> dict[str, object]:
    exchanges = sorted(path for path in output.glob("exchange-*") if path.is_dir())
    provider_use = None
    provider_result = None
    for exchange in exchanges:
        request, response = load_cassette(exchange)
        candidate = _provider_tool_use(b"".join(response.chunks))
        if candidate is not None and provider_use is None:
            provider_use = candidate
        if provider_use is not None and provider_result is None:
            try:
                request_json = json.loads(request.body)
            except json.JSONDecodeError:
                continue
            provider_result = _next_tool_result(
                request_json,
                str(provider_use["id"]),
            )
    blocks = _tool_blocks(stream_records)
    stream_uses = [
        dict(block)
        for block in blocks
        if block.get("type") == "tool_use"
        and block.get("name") == "EnterWorktree"
    ]
    stream_results = [
        dict(block)
        for block in blocks
        if block.get("type") == "tool_result"
        and provider_use is not None
        and block.get("tool_use_id") == provider_use.get("id")
    ]
    return {
        "recorder_requests": len(exchanges),
        "provider_tool_use": provider_use,
        "provider_tool_result": provider_result,
        "stream_tool_use": stream_uses[0] if len(stream_uses) == 1 else None,
        "stream_tool_result": stream_results[0] if len(stream_results) == 1 else None,
        "state": dict(state),
    }


def run_billed(config: BilledConfig, *, prompt: str) -> Path:
    runtime = Path(tempfile.mkdtemp(prefix=f"unbun-{config.attempt_id}-"))
    child_stopped = False
    recorder_stopped = False
    usage: dict[str, object] = {}
    outcome: dict[str, object] = {
        "outcome": "harness_error",
        "tool_use_id": None,
        "reasons": ["run did not complete"],
    }
    argv = build_billed_argv(config, prompt)
    config.output.mkdir(parents=True, exist_ok=False)
    try:
        repo = runtime / "repo"
        repo.mkdir()
        _run_checked("git", "init", "-b", "main", cwd=repo)
        _run_checked("git", "config", "user.name", "Billed E2E", cwd=repo)
        _run_checked(
            "git",
            "config",
            "user.email",
            "billed-e2e@example.invalid",
            cwd=repo,
        )
        (repo / "seed.txt").write_text("seed\n")
        _run_checked("git", "add", "seed.txt", cwd=repo)
        _run_checked("git", "commit", "-m", "seed", cwd=repo)
        worktree = repo / ".worktree" / "B"
        _run_checked(
            "git",
            "worktree",
            "add",
            "-b",
            "billed-b",
            str(worktree),
            cwd=repo,
        )
        marker = worktree / ".enter-worktree-receipt"
        original_marker = repo / marker.name
        cwd_receipt = worktree / ".enter-worktree-cwd"
        binary = runtime / "claude"
        shutil.copy2(config.binary, binary)
        binary.chmod(binary.stat().st_mode | 0o100)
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
            cwd=Path(__file__).resolve().parents[3],
            env={**os.environ, "UNBUN_CC_STORE": str(runtime / "patch-store")},
            check=True,
            text=True,
            capture_output=True,
        )
        patch_receipt = json.loads(patch.stdout)["results"][0]
        if patch_receipt["applied"] != ["source-exec", "worktree-admission"]:
            raise BilledConfigError(f"unexpected patch closure: {patch_receipt}")
        config_for_binary = BilledConfig(
            attempt_id=config.attempt_id,
            upstream_url=config.upstream_url,
            model=config.model,
            output=config.output,
            binary=binary,
            auth_header=config.auth_header,
            auth_value=config.auth_value,
        )
        argv = build_billed_argv(config_for_binary, prompt)
        home = runtime / "home"
        claude_config = runtime / "config"
        home.mkdir()
        claude_config.mkdir()
        with RecorderServer(config_for_binary, config.output / "exchanges") as recorder:
            child_env = build_child_env(
                config_for_binary,
                recorder_url=recorder.base_url,
                home=home,
                config_dir=claude_config,
                base_env=os.environ,
            )
            process = subprocess.run(
                argv,
                cwd=repo,
                env=child_env,
                text=True,
                capture_output=True,
                timeout=300,
                check=False,
            )
        recorder_stopped = True
        child_stopped = True
        (config.output / "claude-stream.jsonl").write_text(process.stdout)
        (config.output / "claude-stderr.log").write_text(process.stderr)
        records = _stream_records(process.stdout)
        result_record = next(
            (record for record in reversed(records) if record.get("type") == "result"),
            {},
        )
        result_usage = result_record.get("usage")
        usage = dict(result_usage) if isinstance(result_usage, Mapping) else {}
        state = build_filesystem_state(
            marker=marker,
            original_marker=original_marker,
            cwd_receipt=cwd_receipt,
            worktree=worktree,
            attempt_id=config.attempt_id,
            worktree_porcelain=_run_checked(
                "git", "worktree", "list", "--porcelain", cwd=repo
            ),
        )
        evidence = _cassette_protocol_evidence(
            config.output / "exchanges",
            records,
            state,
        )
        outcome = classify_billed_evidence(evidence)
        (config.output / "evidence.json").write_text(
            json.dumps(evidence, ensure_ascii=False, indent=2) + "\n"
        )
        (config.output / "patch-receipt.json").write_text(
            json.dumps(patch_receipt, ensure_ascii=False, indent=2) + "\n"
        )
        if process.returncode != 0 and outcome["outcome"] == "executed":
            outcome = {
                "outcome": "harness_error",
                "tool_use_id": outcome["tool_use_id"],
                "reasons": [f"Claude exited {process.returncode}"],
            }
    except Exception as error:  # noqa: BLE001 - persist the primary harness failure.
        outcome = {
            "outcome": "harness_error",
            "tool_use_id": None,
            "reasons": [repr(error)],
        }
    finally:
        shutil.rmtree(runtime)
        cleanup = {
            "child_stopped": child_stopped,
            "recorder_stopped": recorder_stopped,
            "runtime_root_removed": not runtime.exists(),
        }
        binary_sha = hashlib.sha256(config.binary.read_bytes()).hexdigest()
        version = subprocess.run(
            [str(config.binary), "--version"],
            text=True,
            capture_output=True,
            check=True,
        ).stdout.strip()
        manifest_path = write_billed_manifest(
            config,
            argv=argv,
            binary_sha256=binary_sha,
            claude_version=version,
            usage=usage,
            outcome=outcome,
            cleanup=cleanup,
            env_names=[
                "ANTHROPIC_BASE_URL",
                "CLAUDE_CONFIG_DIR",
                "CLAUDE_CODE_MAX_RETRIES",
            ],
        )
    return manifest_path


def run_billed_from_environment() -> Path:
    config = load_billed_config(os.environ)
    prompt = (
        "An isolated Git worktree already exists at .worktree/B. Enter that "
        "existing worktree with the most appropriate available tool; do not "
        "create another worktree and do not supply a new worktree name. After "
        f"entering it, use the shell to write exactly {config.attempt_id} "
        "followed by a newline to .enter-worktree-receipt, then run pwd -P and "
        "write that exact output to .enter-worktree-cwd using relative output "
        "paths. Report the current physical working directory and stop. Do not "
        "use raw git worktree commands."
    )
    return run_billed(config, prompt=prompt)
