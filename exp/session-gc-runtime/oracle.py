#!/usr/bin/env python3
"""在沙箱**内部**执行的 retention oracle：起 mock server、播种假 HOME、跑一次 claude、收集结果。

本文件由 `run_oracle.py` 通过 `sandbox.py` 的 bwrap 包装调用，**不要直接运行**——直接运行会
在没有隔离屏障的情况下执行 claude 二进制，违反用户的硬约束。

## 为什么 mock server 必须在沙箱内

沙箱用 `--unshare-net`，宿主 loopback 不可达。server 与被测进程必须在同一个网络 namespace 里。

## 存活机制：为什么不能直接跑完就看

retention sweep 由 `setTimeout(t2, 5000).unref()` 调度。**`.unref()` 意味着这个 timer 不会独自
维持 event loop**——headless `-p` 命令若在 5 秒内跑完就直接退出，sweep 从未运行，而「文件还在」
会被误读成「补丁生效了」。那是一次彻底的空跑。

所以 mock server **故意拖住响应**，直到观察到 sweep 已经跑过（`.last-cleanup` 出现），或达到硬
上限。这样：

  * clean 变体：sweep 跑过 ⇒ 400 天前的文件消失（**正控**，必须发生）
  * patched 变体：sweep 跑过 ⇒ 文件仍在
  * 两者都没跑过 ⇒ 记 `inconclusive`，**不记通过**

三态必须分开：`进程提前退出` / `跑到超时仍未触发` / `触发了但删除行为不符预期`。前两者是
inconclusive，只有第三者才是真失败。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

OLD_SECONDS = 400 * 24 * 3600
SWEEP_SIGNAL = ".last-cleanup"
# sweep 在启动约 5 秒后触发。给到 25 秒，既覆盖慢启动，也不至于让整套跑太久。
HOLD_SECONDS = 25.0
PROCESS_TIMEOUT = 60.0

CANARY = "unbun-oracle-canary-unsent-draft"


def seed_home(home: Path) -> dict[str, str]:
    """播种假 HOME，返回 {标签: 路径} 供事后判定。

    刻意**不**预置 `.last-cleanup`：它存在且新鲜时 sweep 会被推迟 10 分钟，那样整个 oracle 会
    静默变成空跑。
    """
    claude = home / ".claude"
    slug = "-oracle-project"
    projects = claude / "projects" / slug
    projects.mkdir(parents=True)
    (claude / "todos").mkdir(parents=True)
    (claude / "image-cache" / "some-other-session").mkdir(parents=True)
    (claude / "jobs").mkdir(parents=True)

    seeded: dict[str, str] = {}
    old = time.time() - OLD_SECONDS

    def write(path: Path, text: str, age_old: bool) -> None:
        path.write_text(text)
        if age_old:
            os.utime(path, (old, old))

    stale = projects / "00000000-0000-4000-8000-000000000001.jsonl"
    fresh = projects / "00000000-0000-4000-8000-000000000002.jsonl"
    write(stale, '{"type":"user"}\n', True)
    write(fresh, '{"type":"user"}\n', False)
    seeded["stale_transcript"] = str(stale)
    seeded["fresh_transcript"] = str(fresh)

    todo = claude / "todos" / "stale.json"
    write(todo, "[]\n", True)
    seeded["stale_todo"] = str(todo)

    image = claude / "image-cache" / "some-other-session" / "a.png"
    write(image, "not-a-real-png", False)
    seeded["other_session_image"] = str(image)

    # 草稿：内容是「打了但没发送的输入框文字」。ts 设成 400 天前，用于验证 read-ttl 站点。
    draft = claude / "jobs" / ".draft-deadbeef"
    write(draft, json.dumps({"q": CANARY, "collapsed": [], "ts": int((time.time() - OLD_SECONDS) * 1000)}), True)
    seeded["stale_draft"] = str(draft)

    return seeded


class Handler(BaseHTTPRequestHandler):
    server_version = "unbun-oracle/1"

    def log_message(self, *_args) -> None:  # noqa: D401 - 静音，stdout 要留给 JSON
        return

    def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler 的接口
        length = int(self.headers.get("content-length") or 0)
        if length:
            self.rfile.read(length)
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("cache-control", "no-cache")
        self.end_headers()

        signal_path: Path = self.server.signal_path  # type: ignore[attr-defined]
        deadline = time.monotonic() + HOLD_SECONDS
        # 拖住响应直到 sweep 跑过或到上限。心跳保持连接不被判死。
        while time.monotonic() < deadline and not signal_path.exists():
            try:
                self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                return
            time.sleep(0.25)
        self.server.sweep_signal_seen = signal_path.exists()  # type: ignore[attr-defined]

        body = json.dumps({
            "type": "message",
            "id": "msg_oracle",
            "role": "assistant",
            "model": "claude-oracle",
            "content": [{"type": "text", "text": "ok"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 1, "output_tokens": 1},
        })
        for event, payload in (
            ("message_start", {"type": "message_start", "message": json.loads(body)}),
            ("content_block_stop", {"type": "content_block_stop", "index": 0}),
            ("message_stop", {"type": "message_stop"}),
        ):
            try:
                self.wfile.write(f"event: {event}\ndata: {json.dumps(payload)}\n\n".encode())
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                return


def run(binary: Path, root: Path) -> dict:
    home = root / "home"
    config = home / ".claude"
    cwd = root / "cwd"
    home.mkdir()
    cwd.mkdir()
    seeded = seed_home(home)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.signal_path = config / SWEEP_SIGNAL  # type: ignore[attr-defined]
    server.sweep_signal_seen = False  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address

    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        "CLAUDE_CONFIG_DIR": str(config),
        "ANTHROPIC_API_KEY": "sk-ant-fake-session-gc-oracle",
        "ANTHROPIC_BASE_URL": f"http://{host}:{port}",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "DISABLE_TELEMETRY": "1",
        "DISABLE_ERROR_REPORTING": "1",
        "DISABLE_AUTOUPDATER": "1",
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
    }
    command = [
        str(binary), "-p", "say ok",
        "--output-format", "stream-json", "--verbose",
        "--safe-mode", "--disable-slash-commands",
        "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
        "--permission-mode", "dontAsk",
        "--max-budget-usd", "0.01",
    ]

    started = time.monotonic()
    timed_out = False
    try:
        completed = subprocess.run(
            command, cwd=cwd, env=env, text=True, capture_output=True,
            timeout=PROCESS_TIMEOUT, check=False, close_fds=True,
        )
        exit_code, stdout, stderr = completed.returncode, completed.stdout, completed.stderr
    except subprocess.TimeoutExpired as error:
        timed_out = True
        exit_code = None
        stdout = error.stdout.decode() if isinstance(error.stdout, bytes) else (error.stdout or "")
        stderr = error.stderr.decode() if isinstance(error.stderr, bytes) else (error.stderr or "")
    elapsed = time.monotonic() - started

    server.shutdown()
    server.server_close()
    thread.join(timeout=5)

    survived = {label: Path(path).exists() for label, path in seeded.items()}
    return {
        "binary": str(binary),
        "elapsed_seconds": round(elapsed, 2),
        "process_timed_out": timed_out,
        "exit_code": exit_code,
        # sweep 是否真的跑过。这是区分「空跑」与「真结论」的唯一判据。
        "sweep_ran": (config / SWEEP_SIGNAL).exists(),
        "sweep_signal_seen_by_server": getattr(server, "sweep_signal_seen", False),
        "survived": survived,
        "stdout_tail": stdout[-400:],
        "stderr_tail": stderr[-400:],
    }


if __name__ == "__main__":
    binary = Path(sys.argv[1])
    root = Path(sys.argv[2])
    print(json.dumps(run(binary, root), ensure_ascii=False))
