import json
from pathlib import Path

import pytest

from cc_patch.features import worktree_admission
from cc_patch.features.site_grammar import ParsedSite, SiteFeature, SiteSpec
from cc_patch.models import ProbeSlice


REPO_ROOT = Path(__file__).resolve().parents[3]
VECTOR_ROOT = REPO_ROOT / "contract/vectors/worktree-admission-v1/fixtures"
INPUT = json.loads((VECTOR_ROOT / "input.json").read_text(encoding="utf-8"))
EXPECTED = json.loads((VECTOR_ROOT / "expected.json").read_text(encoding="utf-8"))
FILLER = b";xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx;"


def corpus(**states: str) -> bytes:
    return FILLER.join(
        (
            INPUT["name_empty"][states.get("name_empty", "clean")].encode("latin-1"),
            INPUT["managed_root"][states.get("managed_root", "clean")].encode("latin-1"),
            INPUT["managed"][states.get("managed", "clean")].encode("latin-1"),
            INPUT["permission"][states.get("permission", "clean")].encode("latin-1"),
            INPUT["tool_prompt"][states.get("tool_prompt", "clean")].encode("latin-1"),
            *(
                ()
                if states.get("git_redirect") == "absent"
                else (
                    INPUT["git_redirect"][states.get("git_redirect", "clean")].encode("latin-1"),
                )
            ),
            INPUT["shell_exec"][states.get("shell_exec", "clean")].encode("latin-1"),
        )
    )


def projection(data: bytes) -> dict:
    status = worktree_admission.FEATURE.detect(data)
    return {
        "state": status.state,
        "sites": status.sites,
        "code": status.detail_codes[0] if status.detail_codes else None,
        "substates": [
            [site.identity, site.state]
            for site in worktree_admission.FEATURE.observe_substates(data)
        ],
    }


def test_site_feature_applies_and_reverses_grammar_derived_equal_length_cores():
    anchor = b"dynamic-anchor"
    clean_core = b"helper(repo)"
    patched_core = b"repo||helper"

    def parse(data: bytes, anchor_offset: int) -> ParsedSite | None:
        clean_offset = data.rfind(clean_core, 0, anchor_offset)
        patched_offset = data.rfind(patched_core, 0, anchor_offset)
        core_offset = max(clean_offset, patched_offset)
        return (
            None
            if core_offset == -1
            else ParsedSite(core_offset, clean_core, patched_core)
        )

    feature = SiteFeature(
        name="dynamic-core",
        title="dynamic core",
        description="fixture",
        sites=(
            SiteSpec(
                "root",
                True,
                anchor,
                b"abc(a)",
                b"a     ",
                parse,
            ),
        ),
    )
    clean = b"let root=helper(repo);dynamic-anchor"
    data = bytearray(clean)
    assert feature.apply(data) == 1
    assert bytes(data) == b"let root=repo||helper;dynamic-anchor"
    assert feature.detect(bytes(data)).state == "patched"
    assert feature.reverse(data) == 1
    assert bytes(data) == clean


def test_exposes_frozen_reversible_source_exec_dependent_metadata():
    feature = worktree_admission.FEATURE
    assert {
        "name": feature.name,
        "title": feature.title,
        "description": feature.description,
        "requires": feature.requires,
        "reversible": feature.reversible,
    } == EXPECTED["metadata"]
    assert [
        {"kind": site.kind, "essential": site.essential}
        for site in feature.sites
    ] == [
        {"kind": "name-empty-normalization", "essential": True},
        {"kind": "managed-root-fallback", "essential": True},
        {"kind": "managed-location", "essential": True},
        {"kind": "permission-auto-allow", "essential": True},
        {"kind": "tool-prompt", "essential": True},
        {"kind": "git-explicit-target", "essential": False},
        {"kind": "shell-exec-git-guard", "essential": True},
    ]


def test_classifies_clean_patched_and_mixed_states_with_stable_substates():
    assert projection(corpus()) | {"code": None} == EXPECTED["clean"] | {"code": None}
    assert projection(corpus(name_empty="patched", managed_root="patched", managed="patched", permission="patched", tool_prompt="patched", git_redirect="patched", shell_exec="patched")) | {"code": None} == EXPECTED["patched"] | {"code": None}
    assert projection(corpus(managed="patched"))["state"] == EXPECTED["mixed"]["state"]
    assert projection(corpus(managed="patched"))["sites"] == EXPECTED["mixed"]["sites"]
    assert projection(corpus(git_redirect="absent")) | {"code": None} == EXPECTED["optional_absent"] | {"code": None}


def test_fails_closed_when_any_essential_grammar_is_unaudited():
    for kind, value in INPUT["unknown"].items():
        key = "tool_prompt" if kind == "tool_prompt" else kind
        clean = corpus()
        anchor = INPUT[key]["clean"].encode("latin-1")
        offset = clean.index(anchor)
        unknown = value.encode("latin-1")
        data = clean[:offset] + unknown + clean[offset + len(anchor) :]
        assert projection(data)["state"] == EXPECTED["unknown"]["state"]
        assert projection(data)["code"] == EXPECTED["unknown"]["code"]
        with pytest.raises(ValueError, match="worktree_admission_variant_unsupported"):
            worktree_admission.FEATURE.apply(bytearray(data))


def test_normalizes_only_the_whole_empty_optional_name_while_retaining_nonempty_guards():
    data = bytearray(corpus())
    assert worktree_admission.FEATURE.apply(data) == 7
    assert b'e&&!nameRx.test(segment)' in data
    assert b'segment=="."||segment==".."' in data
    assert b'replace(/\\.+$/,"")==".git"' in data
    assert b'if(!nameRx.test(segment))' not in data


def test_allows_explicit_git_targeting_while_retaining_the_rest_of_the_guard():
    data = bytearray(corpus())
    assert worktree_admission.FEATURE.apply(data) == 7
    assert b"for(let{flag:G,dir:V}of targets)if(chk(r,r))return reject" in data
    assert b"if(chk(V,r))return reject" not in data
    assert b"redirects git to the shared checkout via ${G}" in data


def test_neutralizes_the_shell_exec_verdict_while_keeping_its_declaration():
    # 被覆盖的标识符从紧邻且从不被改写的 `let <verdict>=r==="bash"?` 声明恢复，reverse 才成立。
    data = bytearray(corpus())
    assert worktree_admission.FEATURE.apply(data) == 7
    assert b'let vd=r==="bash"?chk(pc=await prs(e),cw,rt):null;if(!1)return log(' in data
    assert b":null;if(vd)" not in data


def test_applies_idempotently_and_reverses_byte_exactly():
    clean = corpus()
    data = bytearray(clean)
    assert worktree_admission.FEATURE.apply(data) == 7
    assert len(data) == len(clean)
    assert projection(bytes(data))["state"] == EXPECTED["patched"]["state"]
    assert worktree_admission.FEATURE.apply(data) == 0
    assert worktree_admission.FEATURE.reverse(data) == 7
    assert bytes(data) == clean


def test_windowed_detection_is_identical_to_full_detection():
    data = b"x" * 20_000 + corpus(permission="patched") + b"y" * 20_000
    windows = worktree_admission.FEATURE.probe_windows(data)
    assert windows
    sliced = [
        ProbeSlice(start, data[start:end], source_size=len(data))
        for start, end in windows
    ]
    full = worktree_admission.FEATURE.detect(data)
    windowed = worktree_admission.FEATURE.detect_windows(sliced)
    assert windowed == full


def test_windowed_optional_absent_offset_uses_full_source_size():
    core = corpus(git_redirect="absent")
    prefix = b"x" * 10_000
    suffix = b"y" * 20_000
    data = prefix + core + suffix
    full = worktree_admission.FEATURE.detect(data)
    windowed = worktree_admission.FEATURE.detect_windows(
        [ProbeSlice(len(prefix), core, source_size=len(data))]
    )

    assert windowed.substates == full.substates
    absent = [site for site in windowed.substates if site.state == "absent"]
    assert [(site.identity, site.offset) for site in absent] == [
        ("worktree-admission:git-explicit-target:absent", len(data))
    ]


def test_windowed_rejects_invalid_source_size_metadata():
    core = corpus(git_redirect="absent")
    with pytest.raises(ValueError, match="disagree on source size"):
        worktree_admission.FEATURE.detect_windows(
            [
                ProbeSlice(100, core, source_size=100 + len(core)),
                ProbeSlice(1_000, core, source_size=1_000 + len(core)),
            ]
        )
    with pytest.raises(ValueError, match="extends beyond"):
        worktree_admission.FEATURE.detect_windows(
            [ProbeSlice(100, core, source_size=100 + len(core) - 1)]
        )
