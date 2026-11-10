from __future__ import annotations

import json
import subprocess
from collections import OrderedDict
from copy import deepcopy
from dataclasses import dataclass, field
from pathlib import Path

import pytest

from cc_patch.feature_set import (
    FeatureSetMismatchError,
    assert_feature_set,
    canonicalize,
    describe_registry,
    feature_set,
    feature_set_digest,
)


REPO_ROOT = Path(__file__).resolve().parents[3]
GRAPH_FIXTURE_DIR = REPO_ROOT / "contract" / "vectors" / "feature-claude-v1" / "fixtures"
JS_FEATURE_SET = REPO_ROOT / "lib/patch/store/feature-set.mjs"


@dataclass
class FakeSite:
    kind: str
    essential: bool


@dataclass
class FakeFeature:
    name: str
    requires: list[str] = field(default_factory=list)
    reversible: bool = True
    semantics_version: int = 1


def registry(*features: FakeFeature) -> OrderedDict[str, FakeFeature]:
    return OrderedDict((feature.name, feature) for feature in features)


def base_registry() -> OrderedDict[str, FakeFeature]:
    return registry(
        FakeFeature("source-exec"),
        FakeFeature("agent-model"),
        FakeFeature("channels", ["source-exec"], False),
        FakeFeature("session-gc"),
    )


BASE_SITES = {
    "session-gc": [
        FakeSite("cutoff", True),
        FakeSite("image-cache", True),
    ]
}


def test_canonicalize_uses_compact_sorted_utf8_json_for_the_jcs_subset():
    value = {
        "z": [3, 2, 1],
        "a": {"enabled": True, "label": "草稿"},
        "sites": None,
    }

    assert canonicalize(value) == (
        '{"a":{"enabled":true,"label":"草稿"},"sites":null,"z":[3,2,1]}'
    )


@pytest.mark.parametrize("unsupported", [1.5, float("inf"), {"bad": b"bytes"}])
def test_canonicalize_rejects_values_outside_the_supported_jcs_subset(unsupported):
    with pytest.raises((TypeError, ValueError)):
        canonicalize(unsupported)


def test_registry_description_binds_every_behavior_field():
    described = describe_registry(base_registry(), BASE_SITES)
    by_name = {feature["name"]: feature for feature in described}

    assert by_name["channels"] == {
        "name": "channels",
        "semantics_version": 1,
        "requires": ["source-exec"],
        "replay_rank": 2,
        "reversible": False,
        "sites": None,
    }
    assert by_name["session-gc"]["sites"] == [
        {"kind": "cutoff", "essential": True},
        {"kind": "image-cache", "essential": True},
    ]


def test_actual_registry_description_includes_declared_site_tables():
    from cc_patch.features import REGISTRY
    from cc_patch.features import draft_retention, session_gc

    described = describe_registry(
        REGISTRY,
        {
            "session-gc": session_gc.SITES,
            "draft-retention": draft_retention.SITES,
        },
    )
    by_name = {feature["name"]: feature for feature in described}

    assert set(by_name) == set(REGISTRY)
    assert by_name["session-gc"]["sites"] == [
        {"kind": "cutoff", "essential": True},
        {"kind": "image-cache", "essential": True},
    ]
    assert by_name["draft-retention"]["sites"] == [
        {"kind": "sweep", "essential": True},
        {"kind": "read-ttl", "essential": True},
    ]
    assert by_name["source-exec"]["semantics_version"] == 2
    assert by_name["source-exec"]["sites"] == [
        {"kind": "tag", "essential": True},
        {"kind": "bytecode", "essential": False},
    ]
    # 3：新增 2.1.314 起的 hoisted-constant variant，其 patched 形态只能经 clean baseline 还原。
    assert by_name["agent-model"]["semantics_version"] == 3
    assert by_name["agent-model"]["sites"] == [
        {"kind": "schema", "essential": True},
    ]
    assert by_name["channels"]["sites"] == [
        {"kind": "decision", "essential": True},
        {"kind": "feature-flag", "essential": True},
        {"kind": "permissions", "essential": False},
        {"kind": "cap-strip", "essential": False},
    ]
    assert by_name["worktree-admission"] == {
        "name": "worktree-admission",
        "semantics_version": 1,
        "requires": ["source-exec"],
        "replay_rank": 5,
        "reversible": True,
        "sites": [
            {"kind": "name-empty-normalization", "essential": True},
            {"kind": "managed-root-fallback", "essential": True},
            {"kind": "managed-location", "essential": True},
            {"kind": "permission-auto-allow", "essential": True},
            {"kind": "tool-prompt", "essential": True},
            {"kind": "git-explicit-target", "essential": False},
            {"kind": "shell-exec-git-guard", "essential": True},
        ],
    }


def test_worktree_admission_digest_changes_if_a_site_is_omitted():
    from cc_patch.features import REGISTRY

    complete = feature_set_digest(REGISTRY)
    incomplete = feature_set_digest(
        REGISTRY,
        {
            "worktree-admission": [
                {"kind": "managed-root-fallback", "essential": True},
                {"kind": "managed-location", "essential": True},
                {"kind": "permission-auto-allow", "essential": True},
            ]
        },
    )
    assert incomplete != complete


def test_each_actual_site_declaration_is_bound_to_unsupported_detection():
    from cc_patch.features import REGISTRY
    from tests.conftest import make_bundle

    bundle = bytes(make_bundle())
    # make_bundle 没有 Bun 模块图，bytecode 站点在那里是合法的 optional absence；它的形态只能在带 trailer 的 golden 上观测。
    graph_clean = (GRAPH_FIXTURE_DIR / "source-exec-graph-clean.bin").read_bytes()
    for feature in REGISTRY.values():
        for site in feature.sites:
            kind = site["kind"] if isinstance(site, dict) else site.kind
            essential = site["essential"] if isinstance(site, dict) else site.essential
            clean = graph_clean if (feature.name, kind) == ("source-exec", "bytecode") else bundle
            substates = feature.observe_substates(clean)
            without_site = bytearray(clean)
            matching = [
                entry
                for entry in substates
                if entry.identity.startswith(f"{feature.name}:{kind}:")
            ]
            assert matching, f"{feature.name}:{kind} fixture count"
            for entry in matching:
                without_site[entry.offset : entry.offset + entry.length] = b"x" * entry.length
            unsupported = feature.detect(bytes(without_site)).state == "unsupported"
            # 锚点位于可写 core 之外时，破坏 core 会留下 anchor，代表「文法损坏」而非 optional absence，必须 fail closed。Git 的 source-only anchor 与 channels 的能力剥离条件都是这个形态。
            # source-exec 的 bytecode 同理：trailer 与记录表还在，长度字段被写坏就是未审计的记录，而不是「没有模块图」。
            malformed_anchor_remains = (
                (feature.name == "worktree-admission" and kind == "git-explicit-target")
                or (feature.name == "channels" and kind == "cap-strip")
                or (feature.name == "source-exec" and kind == "bytecode")
            )
            assert unsupported is (essential or malformed_anchor_remains), (
                f"{feature.name}:{kind}"
            )


def test_actual_python_and_javascript_registries_have_the_same_digest():
    from cc_patch.features import REGISTRY

    script = f"""
import {{ featureSetDigest }} from {json.dumps(JS_FEATURE_SET.as_uri())}
import {{ claudeFeatureRegistry }} from {json.dumps((REPO_ROOT / "lib/patch/targets/claude/index.mjs").as_uri())}
process.stdout.write(featureSetDigest(claudeFeatureRegistry))
"""
    result = subprocess.run(
        ["bun", "--eval", script],
        text=True,
        capture_output=True,
        check=True,
        cwd=REPO_ROOT,
    )

    assert result.stdout == feature_set_digest(REGISTRY)


def test_python_and_javascript_digest_the_same_registry_description_identically():
    features = list(base_registry().values())
    site_tables = {
        name: [vars(site) for site in sites]
        for name, sites in BASE_SITES.items()
    }
    payload = {
        "features": [vars(feature) for feature in features],
        "topological_names": [feature.name for feature in features],
        "site_tables": site_tables,
    }
    script = f"""
import {{ featureSetDigest }} from {json.dumps(JS_FEATURE_SET.as_uri())}
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
const registry = {{
  features: () => input.features,
  topologicalNames: () => input.topological_names,
}}
process.stdout.write(featureSetDigest(registry, input.site_tables))
"""

    result = subprocess.run(
        ["bun", "--eval", script],
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        check=True,
        cwd=REPO_ROOT,
    )

    assert result.stdout == feature_set_digest(base_registry(), BASE_SITES)


def test_digest_changes_for_every_behavior_bearing_field():
    baseline_registry = base_registry()
    baseline_sites = deepcopy(BASE_SITES)
    baseline = feature_set_digest(baseline_registry, baseline_sites)

    dependency = base_registry()
    dependency["agent-model"].requires = ["source-exec"]

    replay_order = registry(
        FakeFeature("agent-model"),
        FakeFeature("source-exec"),
        FakeFeature("channels", ["source-exec"], False),
        FakeFeature("session-gc"),
    )

    reversible = base_registry()
    reversible["channels"].reversible = True

    semantics = base_registry()
    semantics["session-gc"].semantics_version = 2

    essential_sites = deepcopy(BASE_SITES)
    essential_sites["session-gc"][1].essential = False

    mutations = {
        "requires": feature_set_digest(dependency, baseline_sites),
        "replay_rank": feature_set_digest(replay_order, baseline_sites),
        "reversible": feature_set_digest(reversible, baseline_sites),
        "semantics_version": feature_set_digest(semantics, baseline_sites),
        "site.essential": feature_set_digest(baseline_registry, essential_sites),
    }

    assert set(mutations) == {
        "requires",
        "replay_rank",
        "reversible",
        "semantics_version",
        "site.essential",
    }
    assert all(digest != baseline for digest in mutations.values())
    assert len(set(mutations.values())) == len(mutations)


def test_mismatch_is_fail_closed_and_explains_the_only_recovery_path():
    stored = feature_set(base_registry(), BASE_SITES)
    current = base_registry()
    current["draft-retention"] = FakeFeature("draft-retention")

    with pytest.raises(FeatureSetMismatchError) as raised:
        assert_feature_set(current, stored, BASE_SITES)

    error = raised.value
    assert error.code == "feature_set_mismatch"
    assert error.exit_code == 1
    assert error.details["added"] == ["draft-retention"]
    assert stored["digest"] in str(error)
    assert feature_set_digest(current, BASE_SITES) in str(error)
    assert "clean target binary" in str(error)
    assert "channels" in str(error)
    assert "clean binary" in str(error)


def test_absent_feature_set_is_rejected_instead_of_assumed_compatible():
    for stored in (None, {}, {"digest": "absent"}):
        with pytest.raises(FeatureSetMismatchError, match="feature_set_mismatch"):
            assert_feature_set(base_registry(), stored, BASE_SITES)
