from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from test.e2e.worktree_admission.recorder import (
    RecordedRequest,
    RecordedResponse,
    RecorderProtocolError,
    forward_and_record,
    load_cassette,
    record_exchange,
    route_request,
)


class RecorderTest(unittest.TestCase):
    def test_only_two_messages_post_paths_are_allowed_and_query_is_preserved(self) -> None:
        for target in (
            "/v1/messages?beta=true&trace=raw",
            "/v1/messages/count_tokens?beta=true",
        ):
            with self.subTest(target=target):
                self.assertEqual(route_request("POST", target), target)

        for method, target in (
            ("GET", "/v1/messages"),
            ("POST", "/v1/complete"),
            ("POST", "/v1/messages/extra"),
        ):
            with self.subTest(method=method, target=target):
                with self.assertRaisesRegex(RecorderProtocolError, "unsupported recorder route"):
                    route_request(method, target)

    def test_recording_removes_only_two_named_request_headers(self) -> None:
        request = RecordedRequest(
            method="POST",
            target="/v1/messages?beta=tools",
            headers=(
                ("Authorization", "Bearer complete-auth-value"),
                ("x-API-key", "complete-api-key-value"),
                ("X-Other-Token", "preserve-this-value"),
                ("anthropic-beta", "fine-grained-tool-streaming-2025-05-14"),
                ("content-type", "application/json"),
            ),
            body=b'{"prompt":"complete body","metadata":{"session_id":"session-complete"}}',
        )
        response = RecordedResponse(
            status=200,
            headers=(("content-type", "text/event-stream"),),
            chunks=(b"event: message_start\n", b"data: {}\n\n"),
        )

        with tempfile.TemporaryDirectory(prefix="unbun-recorder-") as temporary:
            cassette = record_exchange(Path(temporary), request, response)
            persisted = json.loads((cassette / "request-headers.json").read_text())
            self.assertEqual(
                persisted,
                [
                    ["X-Other-Token", "preserve-this-value"],
                    ["anthropic-beta", "fine-grained-tool-streaming-2025-05-14"],
                    ["content-type", "application/json"],
                ],
            )
            self.assertEqual((cassette / "request-body.bin").read_bytes(), request.body)
            manifest = json.loads((cassette / "manifest.json").read_text())
            self.assertEqual(manifest["method"], "POST")
            self.assertEqual(manifest["target"], request.target)
            self.assertEqual(manifest["removed_request_headers"], ["Authorization", "x-API-key"])

    def test_response_status_headers_and_chunk_boundaries_replay_exactly(self) -> None:
        request = RecordedRequest(
            method="POST",
            target="/v1/messages",
            headers=(("content-type", "application/json"),),
            body=b"{}",
        )
        response = RecordedResponse(
            status=529,
            headers=(
                ("content-type", "text/event-stream"),
                ("request-id", "req-complete"),
            ),
            chunks=(
                b"event: message_start\ndata: {\"type\":\"message_start\"}\n\n",
                b"event: message_delta\ndata: {\"type\":\"message_delta\"}\n\n",
                b"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
            ),
        )

        with tempfile.TemporaryDirectory(prefix="unbun-recorder-") as temporary:
            cassette = record_exchange(Path(temporary), request, response)
            loaded_request, replayed = load_cassette(cassette)
            self.assertEqual(loaded_request, request)
            self.assertEqual(replayed, response)
            chunk_files = sorted((cassette / "response-chunks").iterdir())
            self.assertEqual([path.read_bytes() for path in chunk_files], list(response.chunks))

    def test_forwarding_preserves_the_complete_request_before_recording(self) -> None:
        request = RecordedRequest(
            "POST",
            "/v1/messages?trace=complete",
            (
                ("Authorization", "Bearer complete-auth-value"),
                ("X-Api-Key", "complete-api-key-value"),
                ("X-Other", "preserved"),
            ),
            b'{"complete":"body"}',
        )
        response = RecordedResponse(200, (("content-type", "text/event-stream"),), (b"one", b"two"))
        observed: list[RecordedRequest] = []

        with tempfile.TemporaryDirectory(prefix="unbun-recorder-") as temporary:
            cassette, forwarded = forward_and_record(
                Path(temporary),
                request,
                lambda actual: observed.append(actual) or response,
            )
            self.assertEqual(observed, [request])
            self.assertEqual(forwarded, response)
            persisted, replayed = load_cassette(cassette)
            self.assertEqual(
                persisted.headers,
                (("X-Other", "preserved"),),
            )
            self.assertEqual(persisted.body, request.body)
            self.assertEqual(replayed, response)

    def test_unknown_route_fails_before_upstream_and_upstream_errors_leave_no_cassette(self) -> None:
        called = False

        def upstream(_request: RecordedRequest) -> RecordedResponse:
            nonlocal called
            called = True
            raise RuntimeError("upstream exploded")

        with tempfile.TemporaryDirectory(prefix="unbun-recorder-") as temporary:
            root = Path(temporary)
            unknown = RecordedRequest("POST", "/v1/unknown", (), b"{}")
            with self.assertRaises(RecorderProtocolError):
                forward_and_record(root, unknown, upstream)
            self.assertFalse(called)
            self.assertEqual(list(root.iterdir()), [])

            valid = RecordedRequest("POST", "/v1/messages", (), b"{}")
            with self.assertRaisesRegex(RuntimeError, "upstream exploded"):
                forward_and_record(root, valid, upstream)
            self.assertTrue(called)
            self.assertEqual(list(root.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
