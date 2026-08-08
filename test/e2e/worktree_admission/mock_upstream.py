from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any


class MessagesProtocolError(ValueError):
    pass


def _sse(event: str, data: Mapping[str, object]) -> bytes:
    if data.get("type") != event:
        raise MessagesProtocolError(f"SSE event/type mismatch: {event}")
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'), ensure_ascii=False)}\n\n".encode()


def _message_start(model: str, message_id: str) -> tuple[str, dict[str, object]]:
    return (
        "message_start",
        {
            "type": "message_start",
            "message": {
                "id": message_id,
                "type": "message",
                "role": "assistant",
                "model": model,
                "content": [],
                "stop_reason": None,
                "stop_sequence": None,
                "usage": {"input_tokens": 1, "output_tokens": 0},
            },
        },
    )


def _serialize_lifecycle(
    *,
    model: str,
    message_id: str,
    blocks: Sequence[tuple[dict[str, object], Sequence[dict[str, object]]]],
    stop_reason: str,
) -> bytes:
    if not blocks:
        raise MessagesProtocolError("a Messages stream needs at least one content block")
    frames: list[tuple[str, dict[str, object]]] = [_message_start(model, message_id)]
    for index, (content_block, deltas) in enumerate(blocks):
        frames.append(
            (
                "content_block_start",
                {"type": "content_block_start", "index": index, "content_block": content_block},
            )
        )
        for delta in deltas:
            frames.append(
                (
                    "content_block_delta",
                    {"type": "content_block_delta", "index": index, "delta": delta},
                )
            )
        frames.append(
            (
                "content_block_stop",
                {"type": "content_block_stop", "index": index},
            )
        )
    frames.extend(
        (
            (
                "message_delta",
                {
                    "type": "message_delta",
                    "delta": {"stop_reason": stop_reason, "stop_sequence": None},
                    "usage": {"output_tokens": 1},
                },
            ),
            ("message_stop", {"type": "message_stop"}),
        )
    )
    return b"".join(_sse(event, data) for event, data in frames)


def build_text_stream(
    *,
    model: str,
    text: str | Sequence[str] | None,
    message_id: str = "msg_mock_text",
) -> bytes:
    if text is None:
        raise MessagesProtocolError("a Messages stream needs at least one content block")
    texts = [text] if isinstance(text, str) else list(text)
    if not texts:
        raise MessagesProtocolError("a Messages stream needs at least one content block")
    if any(not isinstance(value, str) for value in texts):
        raise MessagesProtocolError("text content blocks must contain strings")
    return _serialize_lifecycle(
        model=model,
        message_id=message_id,
        blocks=[
            ({"type": "text", "text": ""}, [{"type": "text_delta", "text": value}])
            for value in texts
        ],
        stop_reason="end_turn",
    )


def build_tool_use_stream(
    *,
    model: str,
    tool_name: str,
    tool_use_id: str,
    tool_input: Mapping[str, object],
    message_id: str = "msg_mock_tool_use",
) -> bytes:
    if not tool_use_id:
        raise MessagesProtocolError("tool_use_id must be non-empty")
    if not tool_name:
        raise MessagesProtocolError("tool_name must be non-empty")
    partial_json = json.dumps(tool_input, separators=(",", ":"), ensure_ascii=False)
    return _serialize_lifecycle(
        model=model,
        message_id=message_id,
        blocks=[
            (
                {"type": "tool_use", "id": tool_use_id, "name": tool_name, "input": {}},
                [{"type": "input_json_delta", "partial_json": partial_json}],
            )
        ],
        stop_reason="tool_use",
    )


def require_tool_result(
    request: Mapping[str, Any], *, expected_tool_use_id: str
) -> Mapping[str, object]:
    for message in reversed(request.get("messages", [])):
        if message.get("role") != "user":
            continue
        content = message.get("content", [])
        if not isinstance(content, list):
            continue
        for block in content:
            if (
                isinstance(block, Mapping)
                and block.get("type") == "tool_result"
                and block.get("tool_use_id") == expected_tool_use_id
            ):
                return block
    raise MessagesProtocolError(
        f"stale or missing tool_result for {expected_tool_use_id}"
    )
