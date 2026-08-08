import json
from pathlib import Path

import pytest

from cc_patch import features
from cc_patch.features import session_gc
from cc_patch.models import ProbeSlice


CUTOFF_CLEAN = b"function RG(e){let r=(us()||{}).cleanupPeriodDays??etf;if(r===0)return null;if(e!==void 0&&e<r)r=e}"
CUTOFF_PATCHED = CUTOFF_CLEAN.replace(b"if(r===0)", b"if(r||!0)")
IMAGE_CLEAN = b"for(let o of n){try{await e.rm(i,{recursive:!0,force:!0}),w(`Cleaned up old image cache: ${i}`)}catch{}}"
IMAGE_PATCHED = IMAGE_CLEAN.replace(b"{recursive:!0", b"{recursive:!1")
FILLER = b"x" * 64
REPO_ROOT = Path(__file__).resolve().parents[3]
METADATA_VECTOR = json.loads(
    (REPO_ROOT / "contract/vectors/claude-feature-metadata-v1.json").read_text(
        encoding="utf-8"
    )
)
METADATA_BY_NAME = {entry["name"]: entry for entry in METADATA_VECTOR["features"]}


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


def test_registered_metadata_matches_shared_contract_vector():
    feature = features.REGISTRY["session-gc"]
    expected = METADATA_BY_NAME["session-gc"]
    assert METADATA_VECTOR["schema_version"] == 1
    # 与 JS 侧同强度：不只按 name 取自己那一项，还看守**整份**向量的 feature 名单与顺序。
    # 否则向量多出一条伪 entry 时 Python 完全无感，看起来却像在验证整份共享契约。
    assert [entry["name"] for entry in METADATA_VECTOR["features"]] == [
        "session-gc",
        "draft-retention",
        "worktree-admission",
    ]
    assert feature is session_gc.FEATURE
    assert {
        "name": feature.name,
        "title": feature.title,
        "description": feature.description,
        "requires": feature.requires,
        "reversible": feature.reversible,
    } == expected


def test_site_replacements_are_equal_length_and_distinct():
    for site in session_gc.SITES:
        assert len(site.clean) == len(site.patched)
        assert site.clean != site.patched


def test_fixture_contains_both_structures():
    assert structure_counts(corpus()) == {
        "cutoff-anchor": 1,
        "image-anchor": 1,
    }


@pytest.mark.parametrize("identifier", [b"$z9", b"T", b"w", b"qq7", b"$", b"_x9"])
def test_image_cache_logger_identifier_spelling_is_irrelevant(identifier: bytes):
    image = IMAGE_CLEAN.replace(b"w(`Cleaned up old image cache:", identifier + b"(`Cleaned up old image cache:")
    data = corpus(image=image)
    assert identifier + b"(`Cleaned up old image cache:" in data
    status = session_gc.FEATURE.detect(data)
    assert status.state == "clean"
    assert status.sites == 2


@pytest.mark.parametrize(
    ("slot", "identifier"),
    [
        ("default", b"T"),
        ("default", b"$z9"),
        ("condition", b"w"),
        ("condition", b"_x9"),
    ],
)
def test_cutoff_identifier_slots_accept_generic_identifiers(slot: str, identifier: bytes):
    cutoff = CUTOFF_CLEAN
    if slot == "default":
        cutoff = cutoff.replace(b"??etf;", b"??" + identifier + b";")
        expected = b"??" + identifier + b";"
    else:
        cutoff = cutoff.replace(b";if(r===0)", b";if(" + identifier + b"===0)")
        expected = b";if(" + identifier + b"===0)"
    data = corpus(cutoff=cutoff)
    assert expected in data
    status = session_gc.FEATURE.detect(data)
    assert status.state == "clean"
    assert status.sites == 2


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
def test_each_missing_essential_anchor_is_rejected_before_writing(
    anchor_key: str, data: bytes
):
    assert structure_counts(data)[anchor_key] == 0
    assert sum(structure_counts(data).values()) == 1
    status = session_gc.FEATURE.detect(data)
    assert status.state == "unsupported"
    assert status.detail_codes == (session_gc.UNKNOWN_VARIANT_CODE,)
    for operation in (session_gc.FEATURE.apply, session_gc.FEATURE.reverse):
        candidate = bytearray(data)
        with pytest.raises(ValueError, match=session_gc.UNKNOWN_VARIANT_CODE):
            operation(candidate)
        assert bytes(candidate) == data


@pytest.mark.parametrize(
    ("case", "anchor_key", "data"),
    [
        (
            "cutoff branch head",
            "cutoff-anchor",
            corpus(cutoff=CUTOFF_CLEAN.replace(b";if(", b";iF(")),
        ),
        (
            "cutoff tail",
            "cutoff-anchor",
            corpus(cutoff=CUTOFF_CLEAN.replace(b")return null;", b")return  null;")),
        ),
        (
            "image-cache logger call",
            "image-anchor",
            corpus(image=IMAGE_CLEAN.replace(b"w(`Cleaned", b"w[`Cleaned")),
        ),
        (
            "image-cache head",
            "image-anchor",
            corpus(image=IMAGE_CLEAN.replace(b"{recursive:!", b"{recursive :!")),
        ),
        (
            "image-cache tail",
            "image-anchor",
            corpus(image=IMAGE_CLEAN.replace(b",force:!0}),", b",forcE:!0}),")),
        ),
    ],
)
def test_present_anchor_with_unrecognized_grammar_fails_closed(
    case: str, anchor_key: str, data: bytes
):
    assert case
    assert structure_counts(data)[anchor_key] == 1
    raw = session_gc.FEATURE.observe_raw_sites(data)
    assert any(record.state == "unsupported" for record in raw)
    status = session_gc.FEATURE.detect(data)
    assert status.state == "unsupported"
    assert status.detail_codes == (session_gc.UNKNOWN_VARIANT_CODE,)
    before = bytes(data)
    for operation in (session_gc.FEATURE.apply, session_gc.FEATURE.reverse):
        candidate = bytearray(data)
        with pytest.raises(ValueError, match=session_gc.UNKNOWN_VARIANT_CODE):
            operation(candidate)
        assert bytes(candidate) == before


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


def test_empty_observation_replays_on_an_empty_historical_binary():
    data = bytearray(b"historical binary without session-gc sites")
    assert session_gc.FEATURE.observe_substates(bytes(data)) == []
    before = bytes(data)
    assert session_gc.FEATURE.replay_substates(data, []) == 0
    assert bytes(data) == before


@pytest.mark.parametrize(
    ("original", "patched", "expected_identities"),
    [
        (
            corpus(cutoff=CUTOFF_CLEAN + FILLER + CUTOFF_CLEAN),
            corpus(
                cutoff=CUTOFF_PATCHED + FILLER + CUTOFF_PATCHED,
                image=IMAGE_PATCHED,
            ),
            [
                "session-gc:cutoff:0",
                "session-gc:cutoff:1",
                "session-gc:image-cache:0",
            ],
        ),
        (
            corpus(image=IMAGE_CLEAN + FILLER + IMAGE_CLEAN),
            corpus(
                image=IMAGE_PATCHED + FILLER + IMAGE_PATCHED,
                cutoff=CUTOFF_PATCHED,
            ),
            [
                "session-gc:cutoff:0",
                "session-gc:image-cache:0",
                "session-gc:image-cache:1",
            ],
        ),
    ],
)
def test_duplicate_site_kind_preserves_identity_order_and_round_trip(
    original: bytes, patched: bytes, expected_identities: list[str]
):
    status = session_gc.FEATURE.detect(original)
    assert status.state == "clean"
    assert status.sites == 3
    assert [site.identity for site in status.substates] == expected_identities
    for kind in ("cutoff", "image-cache"):
        offsets = [
            site.offset
            for site in status.substates
            if site.identity.startswith(f"session-gc:{kind}:")
        ]
        assert offsets == sorted(offsets)

    data = bytearray(original)
    assert session_gc.FEATURE.apply(data) == 3
    assert bytes(data) == patched
    patched_observation = session_gc.FEATURE.observe_substates(bytes(data))
    assert [site.identity for site in patched_observation] == expected_identities

    replayed = bytearray(original)
    assert session_gc.FEATURE.replay_substates(replayed, patched_observation) == 3
    assert bytes(replayed) == patched
    assert session_gc.FEATURE.reverse(data) == 3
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
