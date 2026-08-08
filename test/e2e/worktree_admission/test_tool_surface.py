from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from test.e2e.worktree_admission.mock_upstream import build_text_stream


CLAUDE_2_1_222 = Path(
    os.environ.get(
        "UNBUN_CC_SURFACE_BINARY",
        "/home/xp/.local/share/claude/versions/2.1.222",
    )
)
REPO_ROOT = Path(__file__).resolve().parents[3]


class _CaptureServer:
    def __init__(self) -> None:
        self.requests: list[dict[str, object]] = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length", "0"))
                body = self.rfile.read(length)
                parsed = json.loads(body)
                owner.requests.append(
                    {
                        "path": self.path,
                        "headers": dict(self.headers.items()),
                        "body": parsed,
                    }
                )
                pathname = urlsplit(self.path).path
                if pathname == "/v1/messages/count_tokens":
                    payload = b'{"input_tokens":1}'
                    self.send_response(200)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                if pathname != "/v1/messages":
                    payload = b'{"type":"error","error":{"type":"not_found_error","message":"unexpected path"}}'
                    self.send_response(404)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                payload = build_text_stream(
                    model=str(parsed.get("model", "claude-opus-5")),
                    text="captured",
                    message_id="msg_surface_capture",
                )
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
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

    def __enter__(self) -> "_CaptureServer":
        self.thread.start()
        return self

    def __exit__(self, *_args: object) -> None:
        self.server.shutdown()
        self.thread.join(timeout=5)
        self.server.server_close()


@unittest.skipUnless(
    os.environ.get("UNBUN_CC_ALLOW_BINARY_EXECUTION") == "1",
    "set UNBUN_CC_ALLOW_BINARY_EXECUTION=1 to run the real Claude surface probe",
)
class EnterWorktreeToolSurfaceTest(unittest.TestCase):
    def test_public_messages_tool_contract_allows_any_registered_worktree(self) -> None:
        self.assertTrue(CLAUDE_2_1_222.is_file())
        with tempfile.TemporaryDirectory(prefix="unbun-worktree-surface-") as temporary:
            config = Path(temporary) / "config"
            home = Path(temporary) / "home"
            config.mkdir()
            home.mkdir()
            with _CaptureServer() as capture:
                env = {
                    "HOME": str(home),
                    "USER": os.environ.get("USER", "user"),
                    "SHELL": os.environ.get("SHELL", "/bin/bash"),
                    "PATH": os.environ["PATH"],
                    "CLAUDE_CONFIG_DIR": str(config),
                    "ANTHROPIC_BASE_URL": capture.base_url,
                    "ANTHROPIC_AUTH_TOKEN": "surface-capture-token",
                    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                    "CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK": "1",
                    "CLAUDE_CODE_MAX_RETRIES": "0",
                }
                result = subprocess.run(
                    [
                        str(CLAUDE_2_1_222),
                        "--print",
                        "Inspect the EnterWorktree contract, then answer captured.",
                        "--output-format",
                        "stream-json",
                        "--verbose",
                        "--tools",
                        "EnterWorktree",
                        "--model",
                        "claude-opus-5",
                        "--permission-mode",
                        "bypassPermissions",
                        "--disable-slash-commands",
                        "--no-session-persistence",
                    ],
                    cwd=REPO_ROOT,
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=60,
                    check=False,
                )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        messages = [request for request in capture.requests if urlsplit(str(request["path"])).path == "/v1/messages"]
        self.assertTrue(messages, capture.requests)
        tools = messages[0]["body"].get("tools", [])
        target = next((tool for tool in tools if tool.get("name") == "EnterWorktree"), None)
        self.assertIsNotNone(target, "tool_surface_absent: EnterWorktree missing from Messages request")
        description = target["description"]
        path_description = target["input_schema"]["properties"]["path"]["description"]
        self.assertNotIn(
            "target must be a worktree under `.claude/worktrees/`",
            description,
            "tool_contract_surface_managed_only",
        )
        self.assertIn("any Git-registered linked worktree", description)
        self.assertIn("git worktree list", path_description)
        self.assertIn("current repo", path_description)


if __name__ == "__main__":
    unittest.main()
