import pytest

from cc_patch import features
from cc_patch.features import session_gc
from cc_patch.models import ProbeSlice


CUTOFF_CLEAN = b"function RG(e){let r=(us()||{}).cleanupPeriodDays??etf;if(r===0)return null;if(e!==void 0&&e<r)r=e}"
CUTOFF_PATCHED = CUTOFF_CLEAN.replace(b"if(r===0)", b"if(r||!0)")
IMAGE_CLEAN = b"for(let o of n){try{await e.rm(i,{recursive:!0,force:!0}),w(`Cleaned up old image cache: ${i}`)}catch{}}"
IMAGE_PATCHED = IMAGE_CLEAN.replace(b"{recursive:!0", b"{recursive:!1")
FILLER = b"x" * 64


def corpus(*, cutoff: bytes = CUTOFF_CLEAN, image: bytes = IMAGE_CLEAN) -> bytes:
    data = FILLER.join((b"", image, cutoff, b""))
    counts = structure_counts(data)
    if cutoff:
        assert counts["cutoff-anchor"] > 0
    if image:
        assert counts["image-anchor"] > 0
    return data


def structure_counts(data: bytes) -> dict[str, int]:
    return {
        "cutoff-anchor": data.count(session_gc.CUTOFF_ANCHOR),
        "image-anchor": data.count(session_gc.IMAGE_CACHE_ANCHOR),
    }


def test_registered_metadata_and_equal_length_constants():
    feature = features.REGISTRY["session-gc"]
    assert feature is session_gc.FEATURE
    assert feature.title == "Session retention sweep"
    assert feature.description == (
        "Stop the cleanupPeriodDays retention sweep and the startup image-cache purge "
        "from deleting anything."
    )
    assert feature.requires == []
    assert feature.reversible is True
    for site in session_gc.SITES:
        assert len(site.clean) == len(site.patched)
        assert site.clean != site.patched


def test_fixture_contains_both_structures():
    assert structure_counts(corpus()) == {
        "cutoff-anchor": 1,
        "image-anchor": 1,
    }


def test_detects_clean_patched_and_mixed():
    clean = corpus()
    patched = corpus(cutoff=CUTOFF_PATCHED, image=IMAGE_PATCHED)
    mixed = corpus(cutoff=CUTOFF_PATCHED)
    status = session_gc.FEATURE.detect(clean)
    assert status.state == "clean"
    assert status.sites == 2
    assert [site.identity for site in status.substates] == [
        "session-gc:cutoff:0",
        "session-gc:image-cache:0",
    ]
    assert session_gc.FEATURE.detect(patched).state == "patched"
    assert session_gc.FEATURE.detect(mixed).state == "mixed"


@pytest.mark.parametrize(
    ("anchor_key", "data"),
    [
        ("cutoff-anchor", corpus(cutoff=b"")),
        ("image-anchor", corpus(image=b"")),
    ],
)
def test_each_missing_essential_anchor_is_unsupported(anchor_key: str, data: bytes):
    assert structure_counts(data)[anchor_key] == 0
    status = session_gc.FEATURE.detect(data)
    assert status.state == "unsupported"
    assert status.detail_codes == (session_gc.UNKNOWN_VARIANT_CODE,)


@pytest.mark.parametrize(
    ("anchor_key", "data"),
    [
        ("cutoff-anchor", corpus(cutoff=CUTOFF_CLEAN.replace(b"if(r===0)", b"if(r==!1)"))),
        ("image-anchor", corpus(image=IMAGE_CLEAN.replace(b"{recursive:!0", b"{recursive:?0"))),
    ],
)
def test_present_anchor_with_unrecognized_grammar_fails_closed(anchor_key: str, data: bytes):
    assert structure_counts(data)[anchor_key] == 1
    status = session_gc.FEATURE.detect(data)
    assert status.state == "unsupported"
    assert status.detail_codes == (session_gc.UNKNOWN_VARIANT_CODE,)
    with pytest.raises(ValueError, match=session_gc.UNKNOWN_VARIANT_CODE):
        session_gc.FEATURE.apply(bytearray(data))


def test_absent_branch_remains_testable_for_future_optional_sites():
    raw = session_gc.FEATURE.observe_raw_sites(corpus(image=b""))
    observed = session_gc.FEATURE.aggregate_raw_sites(raw, len(corpus(image=b"")), {"cutoff"})
    absent = next(site for site in observed if site.identity == "session-gc:image-cache:absent")
    assert absent.state == "absent"
    assert absent.length == 0
    assert absent.essential is False


def test_apply_reverse_is_byte_exact_and_apply_is_idempotent():
    original = corpus()
    data = bytearray(original)
    assert session_gc.FEATURE.apply(data) == 2
    assert bytes(data) == corpus(cutoff=CUTOFF_PATCHED, image=IMAGE_PATCHED)
    assert session_gc.FEATURE.apply(data) == 0
    assert session_gc.FEATURE.reverse(data) == 2
    assert bytes(data) == original


def test_replay_accepts_its_own_observation():
    original = corpus()
    data = bytearray(original)
    observed = session_gc.FEATURE.observe_substates(original)
    assert session_gc.FEATURE.replay_substates(data, observed) == 0
    assert bytes(data) == original


def test_windowed_detection_matches_full_and_sites_are_distributed():
    data = IMAGE_CLEAN + b"z" * 20_000 + CUTOFF_CLEAN
    ranges = session_gc.FEATURE.probe_windows(data)
    assert ranges is not None
    windows = [ProbeSlice(lo, data[lo:hi]) for lo, hi in ranges]
    per_window = [len(session_gc.FEATURE.observe_raw_sites(window.data)) for window in windows]
    assert all(count > 0 for count in per_window)
    assert max(per_window) < 2
    full = session_gc.FEATURE.detect(data)
    windowed = session_gc.FEATURE.detect_windows(windows)
    assert windowed.state == full.state
    assert windowed.sites == full.sites == 2
    assert [site.identity for site in windowed.substates] == [
        site.identity for site in full.substates
    ]
