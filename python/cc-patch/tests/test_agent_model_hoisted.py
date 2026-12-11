"""agent-model 的 hoisted-constant variant（Claude 2.1.314 起：``model:B(cFi).optional()...``）。

Oracle 是 ``contract/vectors/feature-claude-v1/fixtures/agent-model-hoisted-{input,expected}.json``：patched 字节按替换规则手工推导，不由本实现产出。
"""

import json
import mmap
from pathlib import Path

import pytest

from cc_patch import probe
from cc_patch.features import agent_model
from cc_patch.features.replay import SubstateReplayError


REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURE_DIR = REPO_ROOT / "contract" / "vectors" / "feature-claude-v1" / "fixtures"
INPUT = json.loads((FIXTURE_DIR / "agent-model-hoisted-input.json").read_text())
EXPECTED = json.loads((FIXTURE_DIR / "agent-model-hoisted-expected.json").read_text())["variants"]
VARIANTS = {variant["id"]: variant["ascii"].encode("latin-1") for variant in INPUT["variants"]}
FEATURE = agent_model.FEATURE
INSTALLED = sorted(Path.home().glob(".local/share/claude/versions/2.1.31[4-9]"))


def test_semantics_version_records_the_hoisted_variant():
    assert FEATURE.semantics_version == 3


@pytest.mark.parametrize("variant_id", sorted(VARIANTS))
def test_detect_matches_the_vector(variant_id):
    status = FEATURE.detect(VARIANTS[variant_id])
    expected = EXPECTED[variant_id]
    assert status.state == expected["state"]
    assert status.sites == expected["sites"]
    if "code" in expected:
        assert status.detail_codes == (expected["code"],)
    if "receiver" in expected:
        assert [site.receiver for site in FEATURE.observe_substates(VARIANTS[variant_id])] == [expected["receiver"]]


@pytest.mark.parametrize("variant_id", ["hoisted-2.1.314", "hoisted-long-identifiers"])
def test_apply_produces_the_hand_derived_patched_bytes(variant_id):
    data = bytearray(VARIANTS[variant_id])
    assert FEATURE.apply(data) == 1
    expected = EXPECTED[variant_id]
    assert bytes(data) == expected["patched_ascii"].encode("latin-1")
    assert expected["replacement_prefix"].encode("latin-1") in bytes(data)
    assert FEATURE.detect(bytes(data)).state == "patched"
    assert FEATURE.apply(data) == 0


def test_patched_bytes_cannot_be_reversed_in_place():
    patched = VARIANTS["hoisted-patched"]
    data = bytearray(patched)
    with pytest.raises(SubstateReplayError, match="clean baseline") as caught:
        FEATURE.reverse(data)
    assert caught.value.code == EXPECTED["hoisted-patched"]["reverse_code"]
    with pytest.raises(SubstateReplayError, match="clean baseline"):
        FEATURE.replay_substates(data, FEATURE.observe_substates(patched), "clean")
    assert bytes(data) == patched


def test_replay_from_the_clean_baseline_works_in_both_directions():
    baseline = VARIANTS[EXPECTED["hoisted-patched"]["clean_baseline"]]
    patched = VARIANTS["hoisted-patched"]
    desired_patched = FEATURE.observe_substates(patched)
    assert [(site.offset, site.length, site.receiver) for site in desired_patched] == [
        (site.offset, site.length, site.receiver) for site in FEATURE.observe_substates(baseline)
    ]

    forward = bytearray(baseline)
    assert FEATURE.replay_substates(forward, desired_patched) == 1
    assert bytes(forward) == patched

    back = bytearray(baseline)
    assert FEATURE.replay_substates(back, desired_patched, "clean") == 0
    assert bytes(back) == baseline


def test_unknown_shapes_stay_unsupported_and_refuse_writes():
    for variant_id in ("hoisted-no-padding-room", "hoisted-string-helper-call"):
        data = bytearray(VARIANTS[variant_id])
        with pytest.raises(ValueError, match=EXPECTED[variant_id]["code"]):
            FEATURE.apply(data)
        assert bytes(data) == VARIANTS[variant_id]


def test_rejects_adjacent_property_helper_and_keeps_multi_site_reverse_atomic():
    leaked = (
        b"description:z,prompt:q().describe(d),model:B(cFi).optional()"
        b".describe(`Optional model override for this agent. any string ok`)"
    )
    status = FEATURE.detect(leaked)
    assert status.state == "unsupported"
    assert status.detail_codes == (agent_model.UNKNOWN_VARIANT_CODE,)
    with pytest.raises(ValueError, match=agent_model.UNKNOWN_VARIANT_CODE):
        FEATURE.apply(bytearray(leaked))

    reversible = bytearray(
        b'model:E.enum(["sonnet","opus","haiku","fable"]).optional()'
        b".describe(`Optional model override for this agent. any string ok`)"
    )
    assert FEATURE.apply(reversible) == 1
    combined = bytearray(bytes(reversible) + b";" + VARIANTS["hoisted-patched"])
    snapshot = bytes(combined)
    with pytest.raises(SubstateReplayError, match="clean baseline"):
        FEATURE.reverse(combined)
    assert bytes(combined) == snapshot


@pytest.mark.skipif(not INSTALLED, reason="no installed Claude 2.1.314+ build")
@pytest.mark.parametrize("binary", INSTALLED, ids=lambda path: path.name)
def test_installed_builds_carry_one_clean_hoisted_site_and_patch_it(binary):
    with binary.open("rb") as handle, mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as view:
        full = FEATURE.detect(view[:])
        windowed = probe.detect_features(view)["agent-model"]
    assert full.state == "clean"
    assert full.sites == 1
    assert full.substates[0].receiver.startswith(agent_model.HOISTED_RECEIVER_PREFIX)
    assert windowed == full

    data = bytearray(binary.read_bytes())
    assert FEATURE.apply(data) == 1
    assert FEATURE.detect(bytes(data)).state == "patched"
