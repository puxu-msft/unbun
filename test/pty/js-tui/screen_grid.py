from __future__ import annotations

import errno
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unittest
from pathlib import Path

import pyte

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from normalizer import FEATURES


ROOT = Path(__file__).resolve().parents[3]
BUN = os.environ.get("JS_TUI_BUN", "bun")
DRIVER = "test/pty/js-tui/driver.mjs"


def read_pty(master: int) -> bytes:
    try:
        return os.read(master, 65536)
    except OSError as error:
        if error.errno == errno.EIO:
            return b""
        raise


class InkSession:
    def __init__(self, columns: int = 80, scenario: str = "standard", color: str = "0"):
        self.columns = columns
        self.rows = 24
        self.master, slave = pty.openpty()
        self.control_fd = os.dup(slave)
        self.initial_termios = termios.tcgetattr(slave)
        self.screen = pyte.Screen(columns, self.rows)
        self.stream = pyte.ByteStream(self.screen)
        self.output = bytearray()
        self.temp = tempfile.TemporaryDirectory(prefix="unbun-js-tui-")
        self.trace = Path(self.temp.name) / "writes.jsonl"
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", self.rows, columns, 0, 0))

        def claim_controlling_terminal() -> None:
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)

        self.process = subprocess.Popen(
            [BUN, "run", DRIVER],
            cwd=ROOT,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            env={
                **os.environ,
                "TERM": "xterm-256color",
                "FORCE_COLOR": color,
                "JS_TUI_SCENARIO": scenario,
                "JS_TUI_TRACE": str(self.trace),
            },
            close_fds=True,
            preexec_fn=claim_controlling_terminal,
        )
        os.close(slave)

    @property
    def text(self) -> str:
        return "\n".join(line.rstrip() for line in self.screen.display)

    def drain(self, timeout: float = 0.1) -> None:
        readable, _, _ = select.select([self.master], [], [], timeout)
        while readable:
            data = read_pty(self.master)
            if not data:
                return
            self.output.extend(data)
            self.stream.feed(data)
            readable, _, _ = select.select([self.master], [], [], 0)

    def wait_for(self, pattern: str, timeout: float = 5.0) -> str:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.drain()
            if re.search(pattern, self.text):
                return self.text
            if self.process.poll() is not None:
                break
        raise AssertionError(f"missing {pattern!r} in screen:\n{self.text}\nraw tail={bytes(self.output[-600:])!r}")

    def send(self, value: bytes) -> None:
        os.write(self.master, value)

    def type_text(self, value: str) -> None:
        for character in value:
            self.send(character.encode())
            self.drain(0.01)

    def resize(self, columns: int) -> None:
        self.columns = columns
        fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", self.rows, columns, 0, 0))
        self.screen.resize(self.rows, columns)
        self.process.send_signal(signal.SIGWINCH)

    def writes(self) -> list[dict[str, object]]:
        if not self.trace.exists():
            return []
        return [json.loads(line) for line in self.trace.read_text().splitlines() if line]

    def close(self, key: bytes = b"\x1b", expected_exit: int = 0) -> None:
        if self.process.poll() is None:
            self.send(key)
        try:
            self.process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=3)
        self.drain(0.05)
        try:
            restored = termios.tcgetattr(self.control_fd)
        finally:
            os.close(self.control_fd)
            os.close(self.master)
            self.temp.cleanup()
        for flag in (termios.ICANON, termios.ECHO, termios.ISIG, termios.IEXTEN):
            self.assert_flag(restored[3], self.initial_termios[3], flag)
        for flag in (termios.IXON, termios.ICRNL):
            self.assert_flag(restored[0], self.initial_termios[0], flag)
        for index in (termios.VMIN, termios.VTIME):
            if restored[6][index] != self.initial_termios[6][index]:
                raise AssertionError(f"terminal control character {index} was not restored")
        if b"\x1b[?1049h" not in self.output or b"\x1b[?1049l" not in self.output:
            raise AssertionError("alternate screen enter/leave sequence missing")
        if b"\x1b[?25h" not in self.output:
            raise AssertionError("cursor restore sequence missing")
        if self.process.returncode != expected_exit:
            raise AssertionError(f"TUI exited {self.process.returncode}, expected {expected_exit}: {bytes(self.output[-600:])!r}")

    @staticmethod
    def assert_flag(restored: int, initial: int, flag: int) -> None:
        if bool(restored & flag) != bool(initial & flag):
            raise AssertionError(f"terminal flag {flag} was not restored")


class TestProductionInkPty(unittest.TestCase):
    def test_layout_is_stable_at_all_required_widths(self) -> None:
        session = InkSession()
        try:
            for columns in (80, 100, 120):
                if columns != 80:
                    session.resize(columns)
                text = session.wait_for(rf"VIEWPORT:{columns}x24 .* PHASE:READY")
                self.assertTrue(session.screen.display[0].endswith("RIGHT-EDGE"), session.screen.display[0])
                self.assertIn("/tmp/fixtures/stable/claude", text)
                self.assertIn("/tmp/fixtures/canary/claude", text)
                for feature in FEATURES:
                    self.assertRegex(text, rf"{feature}\s+CLEAN")
                self.assertEqual(sum("Ready" in line for line in session.screen.display), 1)
                self.assertEqual(sum("0 pending" in line for line in session.screen.display), 1)
        finally:
            session.close()

    def test_filter_visible_toggle_and_unsupported_disabled(self) -> None:
        session = InkSession()
        try:
            session.wait_for(r"PHASE:READY")
            session.send(b"/")
            session.wait_for(r"MODE:FILTER FILTER:-")
            session.type_text("canary channels")
            session.send(b"\r")
            text = session.wait_for(r"FILTER:canary channels")
            self.assertRegex(text, r"channels\s+UNSUPPORTED\s+DISABLED")
            self.assertNotIn("source-exec", text)
            session.send(b" ")
            session.send(b"a")
            self.assertRegex(session.wait_for(r"0 pending"), r"\[ \] channels\s+UNSUPPORTED\s+DISABLED")
            self.assertEqual(session.writes(), [])
        finally:
            session.close()

    def test_filter_keeps_hidden_selection_and_channels_plan_is_dependency_closed(self) -> None:
        session = InkSession()
        try:
            session.wait_for(r"PHASE:READY")
            session.send(b"/")
            session.wait_for(r"MODE:FILTER FILTER:-")
            session.type_text("stable channels")
            session.send(b"\r")
            session.wait_for(r"FILTER:stable channels")
            session.send(b" ")
            text = session.wait_for(r"patch\[source-exec,channels\]")
            self.assertIn("1 pending", text)
            session.send(b"/")
            session.wait_for(r"MODE:FILTER FILTER:-")
            session.type_text("stable agent-model")
            session.send(b"\r")
            self.assertIn("patch[source-exec,channels]", session.wait_for(r"FILTER:stable agent-model"))
        finally:
            session.close()

    def test_worktree_admission_filter_closure_submit_and_refresh(self) -> None:
        session = InkSession(columns=120)
        try:
            session.wait_for(r"PHASE:READY")
            session.send(b"/")
            session.wait_for(r"MODE:FILTER FILTER:-")
            session.type_text("stable worktree-admission")
            session.send(b"\r")
            session.wait_for(r"FILTER:stable worktree-admission")
            session.send(b" ")
            text = session.wait_for(r"patch\[source-exec,worktree-admission\]")
            self.assertRegex(text, r"\[x\] worktree-admission\s+CLEAN")
            session.send(b"\r")
            text = session.wait_for(r"Done: 1/1 succeeded \| refreshed=1")
            self.assertRegex(text, r"\[x\] worktree-admission\s+PATCHED")
            session.send(b"/")
            text = session.wait_for(r"FILTER:-")
            self.assertRegex(text, r"\[x\] source-exec\s+PATCHED")
            writes = session.writes()
            self.assertEqual(len(writes), 1)
            self.assertEqual(writes[0]["targetFeatures"], ["source-exec", "worktree-admission"])
        finally:
            session.close()

    def test_mixed_replay_double_submit_reprobe_and_second_submit(self) -> None:
        session = InkSession(scenario="mixed")
        try:
            text = session.wait_for(r"replay mixed")
            self.assertRegex(text, r"\[x\] source-exec\s+MIXED")
            session.send(b"\r")
            session.wait_for(r"PHASE:APPLYING")
            session.send(b"q")
            session.send(b"\r")
            text = session.wait_for(r"Done: 1/1 succeeded \| refreshed=1")
            self.assertRegex(text, r"\[x\] source-exec\s+PATCHED")
            self.assertEqual(len(session.writes()), 1)
            session.send(b" ")
            session.wait_for(r"revert all")
            session.send(b"\r")
            text = session.wait_for(r"Done: 1/1 succeeded \| refreshed=2")
            self.assertRegex(text, r"\[ \] source-exec\s+CLEAN")
            writes = session.writes()
            self.assertEqual(len(writes), 2)
            self.assertEqual(writes[0]["targetFeatures"], ["source-exec"])
            self.assertEqual(writes[1]["targetFeatures"], [])
        finally:
            session.close()

    def test_multi_binary_progress_and_formal_error_remain_visible(self) -> None:
        session = InkSession(scenario="error")
        try:
            session.wait_for(r"PHASE:READY")
            session.send(b"a")
            session.wait_for(r"2 pending")
            session.send(b"\r")
            session.wait_for(r"Applying 0/2")
            text = session.wait_for(r"Done: 0/2 succeeded \| refreshed=1")
            self.assertIn("ERROR target_locked: fixture transaction rejected", text)
            self.assertEqual(len(session.writes()), 2)
        finally:
            session.close(expected_exit=1)

    def test_q_and_escape_restore_terminal(self) -> None:
        for key in (b"q", b"\x1b"):
            session = InkSession()
            session.wait_for(r"PHASE:READY")
            session.close(key)


# 以下三条看守呈现层与 Python/Textual 侧的对齐（用户 2026-08-31 裁决）。
#
# 这些不变量字节级单测证不了：状态列是否真的纵向对齐、徽章是否真的以反显渲染、依赖失效提示是否真的出现在它该在的那一行——都要整屏网格才看得见。
class TestPresentationParity(unittest.TestCase):
    def status_columns(self, session: InkSession) -> list[int]:
        """返回每个 feature 行上状态词的起始列。"""
        columns = []
        for line in session.screen.display:
            match = re.search(r"\[[ x]\] (\S+)\s+([A-Z]+)", line)
            if match:
                columns.append(match.start(2))
        return columns

    def test_status_column_is_aligned_across_features_of_unequal_name_length(self) -> None:
        session = InkSession(columns=100)
        try:
            session.wait_for(r"PHASE:READY")
            session.drain(0.3)
            # 鉴别力正控：先证明这一屏确实同时有长名和短名，否则「列对齐」可能只是行数不足的空跑。
            names = re.findall(r"\[[ x]\] (\S+)", session.text)
            self.assertIn("channels", names)
            self.assertIn("worktree-admission", names)
            self.assertGreater(len({len(name) for name in names}), 1)

            columns = self.status_columns(session)
            self.assertGreaterEqual(len(columns), len(FEATURES))
            self.assertEqual(len(set(columns)), 1, f"状态列未对齐：{columns}\n{session.text}")
        finally:
            session.close()

    def test_status_badges_render_reversed_with_semantic_colors_and_a_legend(self) -> None:
        session = InkSession(columns=100, color="1")
        try:
            session.wait_for(r"worktree-admission")
            session.drain(0.3)

            reversed_cells: dict[str, set[str]] = {}
            for row_index in range(session.screen.lines):
                current: list[str] = []
                colors: set[str] = set()
                for column_index in range(session.screen.columns):
                    cell = session.screen.buffer[row_index][column_index]
                    if cell.reverse:
                        current.append(cell.data)
                        colors.add(cell.fg)
                    elif current:
                        reversed_cells.setdefault("".join(current).strip(), set()).update(colors)
                        current, colors = [], set()
                if current:
                    reversed_cells.setdefault("".join(current).strip(), set()).update(colors)

            # 徽章必须是反显的填充药丸，而不是普通文字：CLEAN 与 UNSUPPORTED 的颜色必须不同，否则色觉之外的读者读到的是同一个东西。
            self.assertIn("CLEAN", reversed_cells, f"CLEAN 徽章未以反显渲染：{sorted(reversed_cells)}")
            self.assertIn("UNSUPPORTED", reversed_cells, f"UNSUPPORTED 徽章未以反显渲染：{sorted(reversed_cells)}")
            self.assertNotEqual(reversed_cells["CLEAN"], reversed_cells["UNSUPPORTED"])

            # 图例把四种状态一次列全，且与徽章同形（否则图例解释不了它要解释的东西）。
            legend = next(line for line in session.screen.display if line.lstrip().startswith("legend"))
            for state in ("CLEAN", "PATCHED", "MIXED", "UNSUPPORTED"):
                self.assertIn(state, legend)
            self.assertIn("[!] degraded", legend)
        finally:
            session.close()

    def test_colourless_terminal_still_distinguishes_every_state(self) -> None:
        """颜色是第二通道，不是唯一通道：关掉颜色后状态词本身仍须可读。"""
        session = InkSession(columns=100, color="0", scenario="degraded")
        try:
            text = session.wait_for(r"worktree-admission")
            session.drain(0.3)
            text = session.text
            self.assertRegex(text, r"channels\s+PATCHED")
            self.assertRegex(text, r"source-exec\s+CLEAN")
            self.assertIn("legend", text)
        finally:
            session.close()

    def test_patched_feature_with_unmet_dependency_says_so_on_its_own_row(self) -> None:
        session = InkSession(columns=100, scenario="degraded")
        try:
            session.wait_for(r"worktree-admission")
            session.drain(0.3)
            row = next(line for line in session.screen.display if "channels" in line)
            # channels 是 patched，而它依赖的 source-exec 还是 clean——补丁在字节上打上了、运行时却不生效。
            self.assertRegex(row, r"channels\s+PATCHED")
            self.assertIn("[!] dependency source-exec not in effect", row)
            # 负控：依赖已满足的行不得挂这个提示，否则它退化成装饰。
            clean_row = next(line for line in session.screen.display if "agent-model" in line)
            self.assertNotIn("[!] dependency", clean_row)
        finally:
            session.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)