import pytest

from cc_patch import features
from cc_patch.features import draft_retention
from cc_patch.models import ProbeSlice


DRAFT_CLEAN = b'let{q:n,ts:i}=r.data;if(Date.now()-i>qef)return;return{q:n}}async function bYo(){return Vc("job_sweep_drafts",async()=>{await Promise.all(e.filter((r)=>r.startsWith(".draft-")).map(async(r)=>{}))})}'
SWEEP_PATCHED = DRAFT_CLEAN.replace(b'".draft-"', b'"/draft-"')
READ_TTL_PATCHED = DRAFT_CLEAN.replace(b"Date.now()", b"(-1/0)/**/")
ALL_PATCHED = SWEEP_PATCHED.replace(b"Date.now()", b"(-1/0)/**/")


def test_registered_metadata_and_equal_length_constants():
    feature = features.REGISTRY["draft-retention"]
    assert feature is draft_retention.FEATURE
    assert feature.title == "Unsent prompt drafts"
    assert feature.description == (
        "Keep unsent input-box drafts on disk and let the agent view restore them "
        "regardless of age."
    )
    assert feature.requires == []
    assert feature.reversible is True
    for site in draft_retention.SITES:
        assert len(site.clean) == len(site.patched)
        assert site.clean != site.patched


def test_shared_anchor_produces_both_sites_or_neither():
    assert DRAFT_CLEAN.count(draft_retention.DRAFT_ANCHOR) == 1
    assert [site.identity for site in draft_retention.FEATURE.observe_substates(DRAFT_CLEAN)] == [
        "draft-retention:sweep:0",
        "draft-retention:read-ttl:0",
    ]
    assert draft_retention.FEATURE.observe_substates(b"no sweep anchor") == []
    assert draft_retention.FEATURE.detect(b"no sweep anchor").state == "unsupported"


def test_detects_clean_patched_and_independent_mixed_states():
    assert draft_retention.FEATURE.detect(DRAFT_CLEAN).state == "clean"
    assert draft_retention.FEATURE.detect(ALL_PATCHED).state == "patched"
    for data, patched_identity, clean_identity in (
        (SWEEP_PATCHED, "draft-retention:sweep:0", "draft-retention:read-ttl:0"),
        (READ_TTL_PATCHED, "draft-retention:read-ttl:0", "draft-retention:sweep:0"),
    ):
        status = draft_retention.FEATURE.detect(data)
        by_identity = {site.identity: site.state for site in status.substates}
        assert status.state == "mixed"
        assert by_identity[patched_identity] == "patched"
        assert by_identity[clean_identity] == "clean"


@pytest.mark.parametrize(
    "data",
    [
        DRAFT_CLEAN.replace(b".filter((r)=>", b".filter((7)=>"),
        DRAFT_CLEAN.replace(b"Date.now()-i", b"Date.now()+i"),
    ],
)
def test_present_anchor_with_unrecognized_grammar_fails_closed(data: bytes):
    assert data.count(draft_retention.DRAFT_ANCHOR) == 1
    status = draft_retention.FEATURE.detect(data)
    assert status.state == "unsupported"
    assert status.detail_codes == (draft_retention.UNKNOWN_VARIANT_CODE,)
    with pytest.raises(ValueError, match=draft_retention.UNKNOWN_VARIANT_CODE):
        draft_retention.FEATURE.apply(bytearray(data))


def test_apply_reverse_is_byte_exact_and_apply_is_idempotent():
    data = bytearray(DRAFT_CLEAN)
    assert draft_retention.FEATURE.apply(data) == 2
    assert bytes(data) == ALL_PATCHED
    assert draft_retention.FEATURE.apply(data) == 0
    assert draft_retention.FEATURE.reverse(data) == 2
    assert bytes(data) == DRAFT_CLEAN


def test_replay_accepts_its_own_observation():
    data = bytearray(DRAFT_CLEAN)
    observed = draft_retention.FEATURE.observe_substates(bytes(data))
    assert draft_retention.FEATURE.replay_substates(data, observed) == 0
    assert bytes(data) == DRAFT_CLEAN


def test_windowed_detection_matches_full_with_shared_anchor():
    data = b"x" * 20_000 + DRAFT_CLEAN + b"y" * 20_000
    ranges = draft_retention.FEATURE.probe_windows(data)
    assert ranges is not None
    windows = [ProbeSlice(lo, data[lo:hi]) for lo, hi in ranges]
    full = draft_retention.FEATURE.detect(data)
    windowed = draft_retention.FEATURE.detect_windows(windows)
    assert windowed.state == full.state
    assert windowed.sites == full.sites == 2
    assert [site.identity for site in windowed.substates] == [
        site.identity for site in full.substates
    ]
