from __future__ import annotations

import os
import unittest

from test.e2e.worktree_admission.harness import (
    run_admission_scenario,
    run_git_guard_scenario,
    run_live_lock_case,
    run_resolver_corpus,
)


@unittest.skipUnless(
    os.environ.get("UNBUN_CC_ALLOW_BINARY_EXECUTION") == "1",
    "set UNBUN_CC_ALLOW_BINARY_EXECUTION=1 to run real Claude worktree admission E2E",
)
class WorktreeAdmissionE2ETest(unittest.TestCase):
    def test_clean_binary_is_a_targeted_negative_control(self) -> None:
        result = run_admission_scenario(patched=False, legacy_three_site=True)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.tool_use_ids, result.tool_result_ids)
        self.assertEqual(result.tool_result_errors, [False, True, True, False])
        self.assertIn("managed by Claude Code", result.tool_result_contents[1])
        self.assertFalse(result.marker_b_exists)
        self.assertTrue(result.marker_a_exists)
        self.assertEqual(result.worktree_porcelain_after, result.worktree_porcelain_before)

    def test_patched_binary_switches_twice_and_relocates_the_write_root(self) -> None:
        result = run_admission_scenario(patched=True)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.patch_applied, ["source-exec", "worktree-admission"])
        self.assertEqual(result.patch_edits, 12)
        self.assertEqual(result.tool_use_ids, result.tool_result_ids)
        self.assertEqual(result.tool_use_ids, [
            "toolu_enter_a",
            "toolu_enter_b",
            "toolu_write_b",
            "toolu_write_a",
        ])
        self.assertEqual(result.tool_result_errors, [False, False, False, True])
        self.assertIn("Entered worktree", result.tool_result_contents[0])
        self.assertIn("Entered worktree", result.tool_result_contents[1])
        self.assertIn("File created successfully", result.tool_result_contents[2])
        self.assertIn("isolated in the worktree", result.tool_result_contents[3])
        self.assertTrue(result.marker_b_exists)
        self.assertEqual(result.marker_b_content, "B marker\n")
        self.assertFalse(result.marker_a_exists)
        self.assertEqual(result.worktree_porcelain_after, result.worktree_porcelain_before)
        self.assertEqual(result.a_head_after, result.a_head_before)
        self.assertEqual(result.b_head_after, result.b_head_before)
        self.assertEqual(result.a_branch_after, result.a_branch_before)
        self.assertEqual(result.b_branch_after, result.b_branch_before)
        self.assertEqual(result.final_result, "scenario complete")

    def test_clean_git_guard_blocks_explicit_targets_and_unverifiable_forms(self) -> None:
        result = run_git_guard_scenario(patched=False)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.tool_use_ids, result.tool_result_ids)
        self.assertEqual(
            result.tool_result_errors,
            [False, True, True, True, True, True, True],
        )
        for content in result.tool_result_contents[1:5]:
            self.assertIn("git operations must target its own worktree", content)
        self.assertIn("changes directory to the shared checkout", result.tool_result_contents[5])
        # `&&` 会被切成两个命令段，故这一条由 `-C` 分支先行拦下，而不是「同一命令里 git 出现两次」。
        self.assertIn("must target its own worktree", result.tool_result_contents[6])

    def test_patched_git_guard_admits_every_previously_refused_form(self) -> None:
        # 第 7 站点中和的是拒绝分支本身，因此 22 条分支一并失效——包括 shell chdir 与「无法验证」两类。真实越界的剩余防线是 PFd cwd 护栏与 git-preference 插件。
        result = run_git_guard_scenario(patched=True)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.patch_applied, ["source-exec", "worktree-admission"])
        self.assertEqual(result.patch_edits, 12)
        self.assertEqual(result.tool_use_ids, result.tool_result_ids)
        self.assertEqual(result.tool_result_errors, [False] * 7)
        for content in result.tool_result_contents:
            self.assertNotIn("must target its own worktree", content)

    def test_registered_nested_repo_and_invalid_resolver_targets(self) -> None:
        results = {result.case_id: result for result in run_resolver_corpus()}
        self.assertEqual(
            set(results),
            {
                "nested-registered",
                "main-worktree",
                "current-directory",
                "unregistered-directory",
                "external-repository",
                "prunable-worktree",
                "broken-backlink",
            },
        )

        nested = results["nested-registered"]
        self.assertTrue(nested.registered_before)
        self.assertFalse(nested.is_error, nested.content)
        self.assertIn("Entered worktree", nested.content)

        expected_errors = {
            "main-worktree": "main working tree",
            "current-directory": "current working directory",
            "unregistered-directory": "not a registered worktree",
            "external-repository": "not a registered worktree",
            "prunable-worktree": "marked prunable by git",
            "broken-backlink": "git identity could not be verified",
        }
        for case_id, expected in expected_errors.items():
            with self.subTest(case_id=case_id):
                result = results[case_id]
                self.assertTrue(result.is_error, result.content)
                self.assertIn(expected, result.content)
        self.assertFalse(results["unregistered-directory"].registered_before)
        self.assertFalse(results["external-repository"].registered_before)
        self.assertTrue(
            results["prunable-worktree"].prunable_before,
            "prunable probe never entered the resolver's prunable condition",
        )

        for result in results.values():
            with self.subTest(ids=result.case_id):
                self.assertEqual(result.tool_use_id, result.tool_result_id)
                self.assertEqual(result.porcelain_after, result.porcelain_before)

    def test_worktree_locked_by_a_live_claude_session_is_rejected(self) -> None:
        result = run_live_lock_case()

        self.assertTrue(result.registered_before)
        self.assertTrue(result.locked_before)
        self.assertTrue(result.is_error, result.content)
        self.assertIn("another running Claude Code session", result.content)
        self.assertEqual(result.tool_use_id, result.tool_result_id)
        self.assertEqual(result.porcelain_after, result.porcelain_before)


if __name__ == "__main__":
    unittest.main()
