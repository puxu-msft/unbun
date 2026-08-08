from __future__ import annotations

import http.client
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from test.e2e.worktree_admission.billed import (
    BilledConfigError,
    RecorderServer,
    build_billed_argv,
    build_child_env,
    build_filesystem_state,
    build_protocol_evidence,
    classify_billed_evidence,
    load_billed_config,
    run_billed_from_environment,
    validate_billed_bundle,
    validate_recorder_origin,
    write_billed_manifest,
)


class BilledConfigTest(unittest.TestCase):
    def base_env(self, output: Path) -> dict[str, str]:
        return {
            "UNBUN_CC_ALLOW_BINARY_EXECUTION": "1",
            "UNBUN_CC_E2E_BILLED": "1",
            "UNBUN_CC_E2E_ATTEMPT_ID": "wa-billed-test",
            "UNBUN_CC_E2E_UPSTREAM_URL": "https://api.example.test/v1",
            "UNBUN_CC_E2E_AUTH_TOKEN": "complete-bearer-value",
            "UNBUN_CC_E2E_MODEL": "claude-opus-5",
            "UNBUN_CC_E2E_OUTPUT": str(output),
            "UNBUN_CC_E2E_BINARY": "/bin/true",
        }

    def test_requires_billed_and_binary_execution_flags(self) -> None:
        with tempfile.TemporaryDirectory(prefix="billed-config-") as temporary:
            env = self.base_env(Path(temporary) / "out")
            for name in ("UNBUN_CC_ALLOW_BINARY_EXECUTION", "UNBUN_CC_E2E_BILLED"):
                with self.subTest(name=name):
                    broken = dict(env)
                    broken[name] = "0"
                    with self.assertRaisesRegex(BilledConfigError, name):
                        load_billed_config(broken)

    def test_requires_absolute_http_upstream_model_attempt_and_new_output(self) -> None:
        with tempfile.TemporaryDirectory(prefix="billed-config-") as temporary:
            output = Path(temporary) / "out"
            env = self.base_env(output)
            for name, value in (
                ("UNBUN_CC_E2E_UPSTREAM_URL", "/v1/messages"),
                ("UNBUN_CC_E2E_UPSTREAM_URL", "ftp://api.example.test"),
                ("UNBUN_CC_E2E_MODEL", ""),
                ("UNBUN_CC_E2E_ATTEMPT_ID", ""),
            ):
                with self.subTest(name=name, value=value):
                    broken = dict(env)
                    broken[name] = value
                    with self.assertRaises(BilledConfigError):
                        load_billed_config(broken)
            output.mkdir()
            with self.assertRaisesRegex(BilledConfigError, "already exists"):
                load_billed_config(env)

    def test_requires_exactly_one_auth_source(self) -> None:
        with tempfile.TemporaryDirectory(prefix="billed-config-") as temporary:
            env = self.base_env(Path(temporary) / "out")
            neither = dict(env)
            neither.pop("UNBUN_CC_E2E_AUTH_TOKEN")
            with self.assertRaisesRegex(BilledConfigError, "exactly one"):
                load_billed_config(neither)
            both = dict(env)
            both["UNBUN_CC_E2E_API_KEY"] = "complete-api-key-value"
            with self.assertRaisesRegex(BilledConfigError, "exactly one"):
                load_billed_config(both)

    def test_rejects_recorder_self_target_after_listener_is_known(self) -> None:
        with tempfile.TemporaryDirectory(prefix="billed-config-") as temporary:
            env = self.base_env(Path(temporary) / "out")
            env["UNBUN_CC_E2E_UPSTREAM_URL"] = "http://127.0.0.1:43123/v1"
            config = load_billed_config(env)
            with self.assertRaisesRegex(BilledConfigError, "recorder self-target"):
                validate_recorder_origin(config, "http://127.0.0.1:43123")
            validate_recorder_origin(config, "http://127.0.0.1:43124")

    def test_billed_argv_uses_public_intent_and_contains_no_credentials(self) -> None:
        with tempfile.TemporaryDirectory(prefix="billed-config-") as temporary:
            env = self.base_env(Path(temporary) / "out")
            config = load_billed_config(env)
            prompt = (
                "Create and enter a new isolated Git worktree for this task using "
                "the most appropriate available tool. Then use the shell in that "
                "worktree to write the supplied attempt marker and stop."
            )
            argv = build_billed_argv(config, prompt)
            self.assertEqual(argv[0], "/bin/true")
            self.assertEqual(argv[argv.index("--model") + 1], "claude-opus-5")
            self.assertEqual(
                argv[argv.index("--tools") + 1], "EnterWorktree,Bash"
            )
            self.assertEqual(
                argv[argv.index("--output-format") + 1], "stream-json"
            )
            self.assertEqual(argv[argv.index("--max-turns") + 1], "4")
            self.assertEqual(
                argv[argv.index("--permission-mode") + 1], "bypassPermissions"
            )
            rendered = " ".join(argv)
            self.assertNotIn("complete-bearer-value", rendered)
            self.assertNotIn(config.upstream_url, rendered)
            self.assertNotIn("input_schema", prompt)
            self.assertNotIn('"path"', prompt)

    def test_manifest_records_identity_evidence_and_cleanup_without_credentials(self) -> None:
        with tempfile.TemporaryDirectory(prefix="billed-config-") as temporary:
            root = Path(temporary)
            output = root / "out"
            config = load_billed_config(self.base_env(output))
            argv = build_billed_argv(config, "public intent")
            output.mkdir()
            manifest_path = write_billed_manifest(
                config,
                argv=argv,
                binary_sha256="binary-sha",
                claude_version="2.1.222",
                usage={"input_tokens": 11, "output_tokens": 7},
                outcome={"outcome": "executed", "tool_use_id": "toolu_current"},
                cleanup={
                    "child_stopped": True,
                    "recorder_stopped": True,
                    "runtime_root_removed": True,
                },
                env_names=["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"],
            )
            manifest = json.loads(manifest_path.read_text())
            self.assertEqual(manifest["attempt_id"], "wa-billed-test")
            self.assertEqual(manifest["model"], "claude-opus-5")
            self.assertEqual(manifest["binary_sha256"], "binary-sha")
            self.assertEqual(manifest["usage"]["output_tokens"], 7)
            self.assertEqual(manifest["outcome"]["outcome"], "executed")
            self.assertTrue(manifest["cleanup"]["runtime_root_removed"])
            serialized = manifest_path.read_text()
            self.assertNotIn("complete-bearer-value", serialized)
            self.assertNotIn(config.auth_value, serialized)
            self.assertNotIn("UNBUN_CC_E2E_AUTH_TOKEN", manifest["env_names"])

    def test_child_sees_recorder_not_upstream_and_auth_is_not_in_argv(self) -> None:
        with tempfile.TemporaryDirectory(prefix="billed-config-") as temporary:
            env = self.base_env(Path(temporary) / "out")
            config = load_billed_config(env)
            child = build_child_env(
                config,
                recorder_url="http://127.0.0.1:43123",
                home=Path(temporary) / "home",
                config_dir=Path(temporary) / "config",
                base_env={"PATH": "/usr/bin", "HOME": "/caller"},
            )
            self.assertEqual(child["ANTHROPIC_BASE_URL"], "http://127.0.0.1:43123")
            self.assertEqual(child["ANTHROPIC_AUTH_TOKEN"], "complete-bearer-value")
            self.assertNotIn(config.upstream_url, child.values())
            self.assertNotIn("ANTHROPIC_API_KEY", child)
            self.assertEqual(child["CLAUDE_CONFIG_DIR"], str(Path(temporary) / "config"))
            self.assertEqual(child["CLAUDE_CODE_MAX_RETRIES"], "0")


class FilesystemStateTest(unittest.TestCase):
    def test_cwd_matches_only_an_independent_physical_path_receipt(self) -> None:
        with tempfile.TemporaryDirectory(prefix="billed-state-") as temporary:
            repo = Path(temporary) / "repo"
            worktree = repo / ".worktree" / "B"
            worktree.mkdir(parents=True)
            marker = worktree / ".enter-worktree-receipt"
            original_marker = repo / marker.name
            cwd_receipt = worktree / ".enter-worktree-cwd"
            marker.write_text("wa-billed-state\n")
            porcelain = f"worktree {repo.resolve()}\n\nworktree {worktree.resolve()}\n"

            missing = build_filesystem_state(
                marker=marker,
                original_marker=original_marker,
                cwd_receipt=cwd_receipt,
                worktree=worktree,
                attempt_id="wa-billed-state",
                worktree_porcelain=porcelain,
            )
            self.assertTrue(missing["marker_in_worktree"])
            self.assertFalse(missing["cwd_matches"])

            cwd_receipt.write_text(f"{repo.resolve()}\n")
            wrong = build_filesystem_state(
                marker=marker,
                original_marker=original_marker,
                cwd_receipt=cwd_receipt,
                worktree=worktree,
                attempt_id="wa-billed-state",
                worktree_porcelain=porcelain,
            )
            self.assertFalse(wrong["cwd_matches"])

            cwd_receipt.write_text(f"{worktree.resolve()}\n")
            matching = build_filesystem_state(
                marker=marker,
                original_marker=original_marker,
                cwd_receipt=cwd_receipt,
                worktree=worktree,
                attempt_id="wa-billed-state",
                worktree_porcelain=porcelain,
            )
            self.assertTrue(matching["cwd_matches"])
            self.assertTrue(matching["git_registered"])
            self.assertTrue(matching["marker_content_matches"])
            self.assertFalse(matching["marker_in_original"])


class ProtocolEvidenceTest(unittest.TestCase):
    def test_builds_matching_provider_and_stream_surfaces(self) -> None:
        provider_response = (
            b'event: message_start\ndata: {"type":"message_start","message":{"content":[]}}\n\n'
            b'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_current","name":"EnterWorktree","input":{}}}\n\n'
            b'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"/repo/.worktree/B\\"}"}}\n\n'
            b'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'
            b'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n'
            b'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        )
        next_request = {
            "messages": [
                {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "toolu_current",
                            "name": "EnterWorktree",
                            "input": {"path": "/repo/.worktree/B"},
                        }
                    ],
                },
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "toolu_current",
                            "is_error": False,
                            "content": "entered",
                        }
                    ],
                },
            ]
        }
        stream = [
            {
                "type": "assistant",
                "message": {
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "toolu_decoy_retry",
                            "name": "EnterWorktree",
                            "input": {"name": "retry"},
                        }
                    ]
                },
            },
            {
                "type": "assistant",
                "message": {
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "toolu_current",
                            "name": "EnterWorktree",
                            "input": {"path": "/repo/.worktree/B"},
                        }
                    ]
                },
            },
            {
                "type": "user",
                "message": {
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "toolu_current",
                            "is_error": False,
                            "content": "entered",
                        }
                    ]
                },
            },
        ]
        evidence = build_protocol_evidence(
            provider_response,
            next_request,
            stream,
            recorder_requests=2,
            state={
                "marker_in_worktree": True,
                "marker_in_original": False,
                "marker_content_matches": True,
                "git_registered": True,
                "cwd_matches": True,
            },
        )
        result = classify_billed_evidence(evidence)
        self.assertEqual(result["outcome"], "executed")
        self.assertEqual(evidence["provider_tool_use"]["input"]["path"], "/repo/.worktree/B")


class BilledEvidenceTest(unittest.TestCase):
    def executed_evidence(self) -> dict[str, object]:
        return {
            "recorder_requests": 2,
            "provider_tool_use": {
                "id": "toolu_enter_current",
                "name": "EnterWorktree",
                "input": {"path": "/repo/.worktree/B"},
            },
            "provider_tool_result": {
                "tool_use_id": "toolu_enter_current",
                "is_error": False,
                "content": "entered",
            },
            "stream_tool_use": {
                "id": "toolu_enter_current",
                "name": "EnterWorktree",
                "input": {"path": "/repo/.worktree/B"},
            },
            "stream_tool_result": {
                "tool_use_id": "toolu_enter_current",
                "is_error": False,
                "content": "entered",
            },
            "state": {
                "marker_in_worktree": True,
                "marker_in_original": False,
                "marker_content_matches": True,
                "git_registered": True,
                "cwd_matches": True,
            },
        }

    def test_classifies_executed_only_when_all_four_surfaces_and_state_agree(self) -> None:
        result = classify_billed_evidence(self.executed_evidence())
        self.assertEqual(result["outcome"], "executed")
        self.assertEqual(result["tool_use_id"], "toolu_enter_current")
        self.assertEqual(result["reasons"], [])

    def test_distinguishes_not_attempted_attempted_failed_and_harness_error(self) -> None:
        no_attempt = self.executed_evidence()
        no_attempt["provider_tool_use"] = None
        no_attempt["provider_tool_result"] = None
        no_attempt["stream_tool_use"] = None
        no_attempt["stream_tool_result"] = None
        result = classify_billed_evidence(no_attempt)
        self.assertEqual(result["outcome"], "not_attempted")

        tool_error = self.executed_evidence()
        tool_error["provider_tool_result"]["is_error"] = True
        tool_error["stream_tool_result"]["is_error"] = True
        result = classify_billed_evidence(tool_error)
        self.assertEqual(result["outcome"], "attempted_failed")
        self.assertIn("tool result is_error", result["reasons"])

        wrong_state = self.executed_evidence()
        wrong_state["state"]["marker_in_worktree"] = False
        result = classify_billed_evidence(wrong_state)
        self.assertEqual(result["outcome"], "attempted_failed")
        self.assertTrue(
            any("state oracle" in reason for reason in result["reasons"])
        )

        missing_recorder = self.executed_evidence()
        missing_recorder["recorder_requests"] = 0
        result = classify_billed_evidence(missing_recorder)
        self.assertEqual(result["outcome"], "harness_error")
        self.assertTrue(any("recorder" in reason for reason in result["reasons"]))

        mismatched_id = self.executed_evidence()
        mismatched_id["stream_tool_use"]["id"] = "toolu_wrong"
        result = classify_billed_evidence(mismatched_id)
        self.assertEqual(result["outcome"], "harness_error")
        self.assertTrue(
            any("evidence mismatch" in reason for reason in result["reasons"])
        )


class BilledBundleValidationTest(unittest.TestCase):
    def write_bundle(self, root: Path) -> Path:
        attempt_id = "wa-billed-validate"
        evidence = BilledEvidenceTest().executed_evidence()
        evidence["state"]["cwd_receipt"] = "/repo/.worktree/B"
        manifest = {
            "schema_version": 1,
            "attempt_id": attempt_id,
            "usage": {"input_tokens": 11, "output_tokens": 7},
            "outcome": {
                "outcome": "executed",
                "tool_use_id": "toolu_enter_current",
                "reasons": [],
            },
            "cleanup": {
                "child_stopped": True,
                "recorder_stopped": True,
                "runtime_root_removed": True,
            },
        }
        (root / "manifest.json").write_text(json.dumps(manifest))
        (root / "evidence.json").write_text(json.dumps(evidence))
        (root / "patch-receipt.json").write_text(
            json.dumps(
                {
                    "applied": ["source-exec", "worktree-admission"],
                    "edits": 11,
                }
            )
        )
        exchange = root / "exchanges" / "exchange-0001"
        exchange.mkdir(parents=True)
        (exchange / "manifest.json").write_text(
            json.dumps(
                {
                    "attempt_id": attempt_id,
                    "method": "POST",
                    "target": "/v1/messages?beta=true",
                    "status": 200,
                    "removed_request_headers": ["Authorization"],
                    "response_chunks": ["0000.bin"],
                }
            )
        )
        (exchange / "request-headers.json").write_text(
            json.dumps([["content-type", "application/json"]])
        )
        return root

    def test_accepts_only_a_complete_executed_bundle(self) -> None:
        with tempfile.TemporaryDirectory(prefix="billed-validate-") as temporary:
            bundle = self.write_bundle(Path(temporary))
            summary = validate_billed_bundle(bundle)
            self.assertEqual(summary["attempt_id"], "wa-billed-validate")
            self.assertEqual(summary["outcome"], "executed")
            self.assertEqual(summary["exchanges"], 1)
            self.assertEqual(summary["patch_edits"], 11)

    def test_can_validate_a_frozen_pre_git_guard_bundle_without_rewriting_history(self) -> None:
        with tempfile.TemporaryDirectory(prefix="billed-validate-") as temporary:
            bundle = self.write_bundle(Path(temporary))
            patch = json.loads((bundle / "patch-receipt.json").read_text())
            patch["edits"] = 10
            (bundle / "patch-receipt.json").write_text(json.dumps(patch))
            self.assertEqual(
                validate_billed_bundle(bundle, expected_patch_edits=10)["patch_edits"],
                10,
            )
            with self.assertRaisesRegex(BilledConfigError, "11 edits"):
                validate_billed_bundle(bundle)

    def test_rejects_stale_patch_count_and_persisted_auth_headers(self) -> None:
        with tempfile.TemporaryDirectory(prefix="billed-validate-") as temporary:
            bundle = self.write_bundle(Path(temporary))
            patch = json.loads((bundle / "patch-receipt.json").read_text())
            patch["edits"] = 10
            (bundle / "patch-receipt.json").write_text(json.dumps(patch))
            with self.assertRaisesRegex(BilledConfigError, "11 edits"):
                validate_billed_bundle(bundle)

            patch["edits"] = 11
            (bundle / "patch-receipt.json").write_text(json.dumps(patch))
            headers = bundle / "exchanges" / "exchange-0001" / "request-headers.json"
            headers.write_text(json.dumps([["X-Api-Key", "persisted"]]))
            with self.assertRaisesRegex(BilledConfigError, "authentication header"):
                validate_billed_bundle(bundle)


class RecorderServerTest(unittest.TestCase):
    def test_forwards_raw_request_records_response_and_rejects_unknown_route(self) -> None:
        observed: list[dict[str, object]] = []

        class UpstreamHandler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                body = self.rfile.read(int(self.headers["content-length"]))
                observed.append(
                    {
                        "target": self.path,
                        "authorization": self.headers.get("authorization"),
                        "other": self.headers.get("x-other"),
                        "body": body,
                    }
                )
                chunks = (
                    b'event: message_start\ndata: {"type":"message_start"}\n\n',
                    b'event: message_stop\ndata: {"type":"message_stop"}\n\n',
                )
                payload = b"".join(chunks)
                self.send_response(202)
                self.send_header("content-type", "text/event-stream")
                self.send_header("x-upstream", "preserved")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                for chunk in chunks:
                    self.wfile.write(chunk)
                    self.wfile.flush()

            def log_message(self, _format: str, *_args: object) -> None:
                return

        upstream = ThreadingHTTPServer(("127.0.0.1", 0), UpstreamHandler)
        thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory(prefix="billed-recorder-") as temporary:
                root = Path(temporary)
                output = root / "out"
                env = {
                    "UNBUN_CC_ALLOW_BINARY_EXECUTION": "1",
                    "UNBUN_CC_E2E_BILLED": "1",
                    "UNBUN_CC_E2E_ATTEMPT_ID": "wa-billed-recorder",
                    "UNBUN_CC_E2E_UPSTREAM_URL": (
                        f"http://127.0.0.1:{upstream.server_address[1]}/provider"
                    ),
                    "UNBUN_CC_E2E_AUTH_TOKEN": "complete-bearer-value",
                    "UNBUN_CC_E2E_MODEL": "claude-opus-5",
                    "UNBUN_CC_E2E_OUTPUT": str(output),
                    "UNBUN_CC_E2E_BINARY": "/bin/true",
                }
                config = load_billed_config(env)
                with RecorderServer(config, output) as recorder:
                    target = "/v1/messages?beta=true&trace=complete"
                    body = b'{"model":"claude-opus-5","metadata":{"attempt":"wa-billed-recorder"}}'
                    client = http.client.HTTPConnection(
                        "127.0.0.1", recorder.port, timeout=10
                    )
                    client.request(
                        "POST",
                        target,
                        body=body,
                        headers={
                            "authorization": "Bearer child-sentinel",
                            "content-type": "application/json",
                            "x-other": "preserve-me",
                        },
                    )
                    response = client.getresponse()
                    response_body = response.read()
                    self.assertEqual(response.status, 202)
                    self.assertEqual(response.getheader("x-upstream"), "preserved")
                    self.assertIn(b"event: message_start", response_body)
                    client.close()

                    unknown = http.client.HTTPConnection(
                        "127.0.0.1", recorder.port, timeout=10
                    )
                    unknown.request("POST", "/v1/unknown", body=b"{}")
                    unknown_response = unknown.getresponse()
                    unknown_response.read()
                    self.assertEqual(unknown_response.status, 404)
                    unknown.close()

                self.assertEqual(len(observed), 1)
                self.assertEqual(
                    observed[0]["target"],
                    "/provider/v1/messages?beta=true&trace=complete",
                )
                self.assertEqual(
                    observed[0]["authorization"], "Bearer complete-bearer-value"
                )
                self.assertEqual(observed[0]["other"], "preserve-me")
                self.assertEqual(observed[0]["body"], body)
                manifest = json.loads((output / "exchange-0001" / "manifest.json").read_text())
                self.assertEqual(manifest["attempt_id"], "wa-billed-recorder")
                persisted_headers = json.loads(
                    (output / "exchange-0001" / "request-headers.json").read_text()
                )
                self.assertNotIn("authorization", {name.lower() for name, _ in persisted_headers})
                self.assertIn(["x-other", "preserve-me"], persisted_headers)
                self.assertEqual(
                    (output / "exchange-0001" / "request-body.bin").read_bytes(), body
                )
        finally:
            upstream.shutdown()
            thread.join(timeout=5)
            upstream.server_close()


@unittest.skipUnless(
    __import__("os").environ.get("UNBUN_CC_E2E_BILLED") == "1",
    "set UNBUN_CC_E2E_BILLED=1 for the real billed EnterWorktree E2E",
)
class RealBilledE2ETest(unittest.TestCase):
    def test_real_model_selects_and_executes_enter_worktree(self) -> None:
        manifest_path = run_billed_from_environment()
        manifest = json.loads(manifest_path.read_text())
        validated = validate_billed_bundle(manifest_path.parent)
        self.assertEqual(validated["outcome"], "executed")
        self.assertTrue(validated["tool_use_id"])
        self.assertGreater(validated["usage_tokens"], 0)
        self.assertEqual(validated["patch_edits"], 11)
        self.assertEqual(manifest["outcome"]["outcome"], "executed")
        self.assertTrue(manifest["cleanup"]["child_stopped"])
        self.assertTrue(manifest["cleanup"]["recorder_stopped"])
        self.assertTrue(manifest["cleanup"]["runtime_root_removed"])


if __name__ == "__main__":
    unittest.main()
