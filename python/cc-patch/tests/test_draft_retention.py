import json
from pathlib import Path

import pytest

from cc_patch import features
from cc_patch.features import draft_retention
from cc_patch.models import ProbeSlice


DRAFT_CLEAN = b'let{q:n,ts:i}=r.data;if(Date.now()-i>qef)return;return{q:n}}async function bYo(){return Vc("job_sweep_drafts",async()=>{await Promise.all(e.filter((r)=>r.startsWith(".draft-")).map(async(r)=>{}))})}'
SWEEP_PATCHED = DRAFT_CLEAN.replace(b'".draft-"', b'"/draft-"')
READ_TTL_PATCHED = DRAFT_CLEAN.replace(b"Date.now()", b"(-1/0)/**/")
ALL_PATCHED = SWEEP_PATCHED.replace(b"Date.now()", b"(-1/0)/**/")
REPO_ROOT = Path(__file__).resolve().parents[3]
METADATA_VECTOR = json.loads(
    (REPO_ROOT / "contract/vectors/claude-feature-metadata-v1.json").read_text(
        encoding="utf-8"
    )
)
METADATA_BY_NAME = {entry["name"]: entry for entry in METADATA_VECTOR["features"]}


def test_registered_metadata_matches_shared_contract_vector():
    feature = features.REGISTRY["draft-retention"]
    expected = METADATA_BY_NAME["draft-retention"]
    assert METADATA_VECTOR["schema_version"] == 1
    assert feature is draft_retention.FEATURE
    assert {
        "name": feature.name,
        "title": feature.title,
        "description": feature.description,
        "requires": feature.requires,
        "reversible": feature.reversible,
    } == expected


def test_site_replacements_are_equal_length_and_distinct():
    for site in draft_retention.SITES:
        assert len(site.clean) == len(site.patched)
        assert site.clean != site.patched


def test_shared_anchor_produces_both_sites_or_neither():
    assert DRAFT_CLEAN.count(draft_retention.DRAFT_ANCHOR) == 1
    assert [site.identity for site in draft_retention.FEATURE.observe_substates(DRAFT_CLEAN)] == [
        "draft-retention:sweep:0",
        "draft-retention:read-ttl:0",
    ]
    missing = b"no sweep anchor"
    assert draft_retention.FEATURE.observe_substates(missing) == []
    status = draft_retention.FEATURE.detect(missing)
    assert status.state == "unsupported"
    assert status.detail_codes == (draft_retention.UNKNOWN_VARIANT_CODE,)
    for operation in (draft_retention.FEATURE.apply, draft_retention.FEATURE.reverse):
        candidate = bytearray(missing)
        with pytest.raises(ValueError, match=draft_retention.UNKNOWN_VARIANT_CODE):
            operation(candidate)
        assert bytes(candidate) == missing


@pytest.mark.parametrize(
    ("slot", "identifier"),
    [
        ("sweep-first", b"T"),
        ("sweep-first", b"$z9"),
        ("sweep-second", b"w"),
        ("sweep-second", b"_x9"),
        ("read-timestamp", b"qq7"),
        ("read-timestamp", b"$"),
        ("read-ttl", b"T"),
        ("read-ttl", b"_x9"),
    ],
)
def test_draft_identifier_slots_accept_generic_identifiers(slot: str, identifier: bytes):
    data = DRAFT_CLEAN
    if slot == "sweep-first":
        data = data.replace(b".filter((r)=>r.startsWith(", b".filter((" + identifier + b")=>r.startsWith(")
        expected = b".filter((" + identifier + b")=>r.startsWith("
    elif slot == "sweep-second":
        data = data.replace(b".filter((r)=>r.startsWith(", b".filter((r)=>" + identifier + b".startsWith(")
        expected = b".filter((r)=>" + identifier + b".startsWith("
    elif slot == "read-timestamp":
        data = data.replace(b"Date.now()-i>", b"Date.now()-" + identifier + b">")
        expected = b"Date.now()-" + identifier + b">"
    else:
        data = data.replace(b">qef)return;", b">" + identifier + b")return;")
        expected = b">" + identifier + b")return;"
    assert expected in data
    status = draft_retention.FEATURE.detect(data)
    assert status.state == "clean"
    assert status.sites == 2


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
    ("case", "data"),
    [
        (
            "sweep search window",
            DRAFT_CLEAN.replace(b"async()=>{await", b"async()=>{" + b"x" * 401 + b"await"),
        ),
        ("sweep arrow", DRAFT_CLEAN.replace(b".filter((r)=>", b".filter((r)=x")),
        ("sweep startsWith", DRAFT_CLEAN.replace(b"r.startsWith(", b"r.startsWitH(")),
        (
            "sweep tail",
            DRAFT_CLEAN.replace(b'startsWith(".draft-"))', b'startsWith(".draft-") )'),
        ),
        ("read-ttl head", DRAFT_CLEAN.replace(b";if(Date.now()", b";iF(Date.now()")),
        (
            "read-ttl search window",
            DRAFT_CLEAN.replace(b"}async function bYo()", b"x" * 201 + b"}async function bYo()"),
        ),
        ("read-ttl minus", DRAFT_CLEAN.replace(b"Date.now()-i", b"Date.now()+i")),
        (
            "read-ttl comparator",
            DRAFT_CLEAN.replace(b">qef)return;return{", b"+qef)return;return{"),
        ),
        ("read-ttl tail", DRAFT_CLEAN.replace(b")return;return{", b")return ;return{")),
    ],
)
def test_present_anchor_with_unrecognized_grammar_fails_closed(case: str, data: bytes):
    assert case
    assert data.count(draft_retention.DRAFT_ANCHOR) == 1
    raw = draft_retention.FEATURE.observe_raw_sites(data)
    assert any(record.state == "unsupported" for record in raw)
    status = draft_retention.FEATURE.detect(data)
    assert status.state == "unsupported"
    assert status.detail_codes == (draft_retention.UNKNOWN_VARIANT_CODE,)
    before = bytes(data)
    for operation in (draft_retention.FEATURE.apply, draft_retention.FEATURE.reverse):
        candidate = bytearray(data)
        with pytest.raises(ValueError, match=draft_retention.UNKNOWN_VARIANT_CODE):
            operation(candidate)
        assert bytes(candidate) == before


def test_missing_sweep_filter_cannot_fall_through_to_a_false_tail():
    false_tail = b"x" * 8 + b'r)=>r.startsWith(".draft-"))'
    anchored_grammar = (
        b"let{q:n,ts:i}=r.data;if(Date.now()-i>qef)return;return{q:n}}"
        b'async function bYo(){return Wrap("job_sweep_drafts",async()=>{})}'
    )
    data = false_tail + b"x" * 64 + anchored_grammar + b"x" * 64
    assert data.count(draft_retention.DRAFT_ANCHOR) == 1
    assert b".filter((" not in data
    raw = draft_retention.FEATURE.observe_raw_sites(data)
    assert any(
        record.kind == "sweep" and record.state == "unsupported" for record in raw
    )
    status = draft_retention.FEATURE.detect(data)
    assert status.state == "unsupported"
    assert status.detail_codes == (draft_retention.UNKNOWN_VARIANT_CODE,)
    candidate = bytearray(data)
    with pytest.raises(ValueError, match=draft_retention.UNKNOWN_VARIANT_CODE):
        draft_retention.FEATURE.apply(candidate)
    assert bytes(candidate) == data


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


def test_empty_observation_replays_on_an_empty_historical_binary():
    data = bytearray(b"historical binary without draft-retention sites")
    assert draft_retention.FEATURE.observe_substates(bytes(data)) == []
    before = bytes(data)
    assert draft_retention.FEATURE.replay_substates(data, []) == 0
    assert bytes(data) == before


def test_duplicate_shared_anchor_preserves_identity_order_and_round_trip():
    original = DRAFT_CLEAN + b"x" * 64 + DRAFT_CLEAN
    patched = ALL_PATCHED + b"x" * 64 + ALL_PATCHED
    expected_identities = [
        "draft-retention:sweep:0",
        "draft-retention:sweep:1",
        "draft-retention:read-ttl:0",
        "draft-retention:read-ttl:1",
    ]
    assert original.count(draft_retention.DRAFT_ANCHOR) == 2
    status = draft_retention.FEATURE.detect(original)
    assert status.state == "clean"
    assert status.sites == 4
    assert [site.identity for site in status.substates] == expected_identities
    for kind in ("sweep", "read-ttl"):
        offsets = [
            site.offset
            for site in status.substates
            if site.identity.startswith(f"draft-retention:{kind}:")
        ]
        assert offsets == sorted(offsets)

    data = bytearray(original)
    assert draft_retention.FEATURE.apply(data) == 4
    assert bytes(data) == patched
    patched_observation = draft_retention.FEATURE.observe_substates(bytes(data))
    assert [site.identity for site in patched_observation] == expected_identities

    replayed = bytearray(original)
    assert draft_retention.FEATURE.replay_substates(replayed, patched_observation) == 4
    assert bytes(replayed) == patched
    assert draft_retention.FEATURE.reverse(data) == 4
    assert bytes(data) == original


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
