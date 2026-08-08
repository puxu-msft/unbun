from __future__ import annotations

import json
import unittest

from test.e2e.worktree_admission.mock_upstream import (
    MessagesProtocolError,
    build_text_stream,
    build_tool_use_stream,
    require_tool_result,
)


def parse_sse(payload: bytes) -> list[tuple[str, dict[str, object]]]:
    frames: list[tuple[str, dict[str, object]]] = []
    for raw_frame in payload.split(b"\n\n"):
        if not raw_frame:
            continue
        lines = raw_frame.splitlines()
        if len(lines) != 2 or not lines[0].startswith(b"event: ") or not lines[1].startswith(b"data: "):
            raise AssertionError(f"malformed SSE frame: {raw_frame!r}")
        event = lines[0].removeprefix(b"event: ").decode("ascii")
        data = json.loads(lines[1].removeprefix(b"data: "))
        if data.get("type") != event:
            raise AssertionError((event, data))
        frames.append((event, data))
    return frames


def assert_lifecycle(test: unittest.TestCase, frames: list[tuple[str, dict[str, object]]]) -> None:
    events = [event for event, _data in frames]
    test.assertEqual(events[0], "message_start")
    test.assertEqual(events[-2:], ["message_delta", "message_stop"])
    starts: dict[int, int] = {}
    stops: dict[int, int] = {}
    for position, (event, data) in enumerate(frames):
        if event == "content_block_start":
            index = int(data["index"])
            test.assertNotIn(index, starts)
            starts[index] = position
        elif event == "content_block_delta":
            index = int(data["index"])
            test.assertIn(index, starts)
            test.assertNotIn(index, stops)
        elif event == "content_block_stop":
            index = int(data["index"])
            test.assertIn(index, starts)
            test.assertNotIn(index, stops)
            stops[index] = position
    test.assertEqual(sorted(starts), list(range(len(starts))))
    test.assertEqual(stops.keys(), starts.keys())
    for index in starts:
        test.assertLess(starts[index], stops[index])


class MessagesSseBuilderTest(unittest.TestCase):
    def test_text_stream_has_complete_lifecycle(self) -> None:
        frames = parse_sse(build_text_stream(model="claude-opus-5", text="captured"))
        assert_lifecycle(self, frames)
        self.assertEqual(frames[1][1]["content_block"], {"type": "text", "text": ""})
        self.assertEqual(frames[2][1]["delta"], {"type": "text_delta", "text": "captured"})
        self.assertEqual(frames[-2][1]["delta"]["stop_reason"], "end_turn")

    def test_multiple_text_blocks_use_contiguous_indexes(self) -> None:
        frames = parse_sse(
            build_text_stream(model="claude-opus-5", text=["first", "second"])
        )
        assert_lifecycle(self, frames)
        starts = [data["index"] for event, data in frames if event == "content_block_start"]
        stops = [data["index"] for event, data in frames if event == "content_block_stop"]
        self.assertEqual(starts, [0, 1])
        self.assertEqual(stops, [0, 1])
        deltas = [data["delta"]["text"] for event, data in frames if event == "content_block_delta"]
        self.assertEqual(deltas, ["first", "second"])

    def test_tool_use_stream_uses_current_dynamic_id_and_input_json_delta(self) -> None:
        frames = parse_sse(
            build_tool_use_stream(
                model="claude-opus-5",
                tool_name="EnterWorktree",
                tool_use_id="toolu_current_42",
                tool_input={"path": "/repo/.worktree/linked"},
            )
        )
        assert_lifecycle(self, frames)
        block = frames[1][1]["content_block"]
        self.assertEqual(
            block,
            {"type": "tool_use", "id": "toolu_current_42", "name": "EnterWorktree", "input": {}},
        )
        deltas = [data["delta"] for event, data in frames if event == "content_block_delta"]
        self.assertEqual([delta["type"] for delta in deltas], ["input_json_delta"])
        self.assertEqual(json.loads("".join(delta["partial_json"] for delta in deltas)), {"path": "/repo/.worktree/linked"})
        self.assertEqual(frames[-2][1]["delta"]["stop_reason"], "tool_use")

    def test_tool_result_must_reference_the_current_tool_use_id(self) -> None:
        request = {
            "messages": [
                {
                    "role": "assistant",
                    "content": [
                        {"type": "tool_use", "id": "toolu_current_42", "name": "EnterWorktree", "input": {"path": "/repo/A"}}
                    ],
                },
                {
                    "role": "user",
                    "content": [
                        {"type": "tool_result", "tool_use_id": "toolu_current_42", "content": "entered /repo/A"}
                    ],
                },
            ]
        }
        result = require_tool_result(request, expected_tool_use_id="toolu_current_42")
        self.assertEqual(result["content"], "entered /repo/A")

        with self.assertRaisesRegex(MessagesProtocolError, "stale or missing tool_result"):
            require_tool_result(request, expected_tool_use_id="toolu_old_recording")

    def test_invalid_lifecycles_are_rejected_before_serialization(self) -> None:
        for empty in (None, []):
            with self.subTest(empty=empty):
                with self.assertRaisesRegex(MessagesProtocolError, "at least one content block"):
                    build_text_stream(model="claude-opus-5", text=empty)
        with self.assertRaisesRegex(MessagesProtocolError, "tool_use_id"):
            build_tool_use_stream(
                model="claude-opus-5",
                tool_name="EnterWorktree",
                tool_use_id="",
                tool_input={"path": "/repo/A"},
            )

    def test_independent_parser_rejects_missing_content_block_stop(self) -> None:
        payload = build_text_stream(model="claude-opus-5", text="captured")
        frames = parse_sse(payload)
        damaged = [(event, data) for event, data in frames if event != "content_block_stop"]
        with self.assertRaises(AssertionError):
            assert_lifecycle(self, damaged)


if __name__ == "__main__":
    unittest.main()
