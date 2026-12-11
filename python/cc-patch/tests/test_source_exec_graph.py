"""source-exec semantics v2：Bun 模块图记录级 bytecode 开关。

Oracle 是独立生成器 ``contract/vectors/feature-claude-v1/_generate_source_exec_graph.py`` 按构造写出的期望，不由本实现产出。
"""

import hashlib
import json
from pathlib import Path

import pytest

from cc_patch import probe
from cc_patch.features import source_exec
from cc_patch.features.replay import SubstateReplayError
from cc_patch.models import ProbeSlice


REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURE_DIR = REPO_ROOT / "contract" / "vectors" / "feature-claude-v1" / "fixtures"
EXPECTED = json.loads((FIXTURE_DIR / "source-exec-graph-expected.json").read_text())
FEATURE = source_exec.FEATURE


def golden(name: str) -> bytes:
    return (FIXTURE_DIR / EXPECTED["cases"][name]["file"]).read_bytes()


def as_records(substates) -> list[dict]:
    return [
        {"id": site.identity, "offset": site.offset, "length": site.length, "state": site.state}
        for site in substates
    ]


def test_expected_file_matches_the_golden_bytes_it_describes():
    for name, case in EXPECTED["cases"].items():
        assert hashlib.sha256(golden(name)).hexdigest() == case["sha256"], name
    assert EXPECTED["semantics_version"] == FEATURE.semantics_version == 2


@pytest.mark.parametrize("name", sorted(EXPECTED["cases"]))
def test_full_windowed_and_probe_detection_match_the_oracle(name):
    case = EXPECTED["cases"][name]
    data = golden(name)

    status = FEATURE.detect(data)

    assert status.state == case["state"]
    assert status.sites == case["sites"]
    assert status.detail_codes == ((case["code"],) if case["code"] else ())
    assert as_records(status.substates) == case["substates"]
    assert as_records(FEATURE.observe_substates(data)) == case["substates"]
    assert FEATURE.detect_windows([ProbeSlice(0, data, source_size=len(data))]) == status
    assert probe.detect_features(data)["source-exec"] == status


@pytest.mark.parametrize("direction", ["apply", "reverse"])
def test_transforms_reproduce_the_oracle_bytes(direction):
    for source, target in EXPECTED["transforms"][direction].items():
        data = bytearray(golden(source))
        getattr(FEATURE, direction)(data)
        assert hashlib.sha256(data).hexdigest() == EXPECTED["cases"][target]["sha256"], (source, target)


def test_replay_restores_a_single_record_exactly():
    clean = golden("graph-clean")
    target = FEATURE.observe_substates(golden("graph-one-record"))
    data = bytearray(clean)

    assert FEATURE.replay_substates(data, target) == 1
    assert bytes(data) == golden("graph-one-record")


@pytest.mark.parametrize("name", ["graph-non-linked", "graph-payload-invalid", "graph-record-unaudited", "graph-unparsable"])
def test_writes_refuse_a_graph_that_failed_its_audit(name):
    data = bytearray(golden(name))
    with pytest.raises(SubstateReplayError, match=EXPECTED["cases"][name]["code"]):
        FEATURE.apply(data)
    assert bytes(data) == golden(name)


def test_window_that_misses_the_records_is_unparsable_unless_another_window_saw_them():
    data = golden("graph-clean")
    trailer = data.rfind(source_exec.TRAILER)
    tail = ProbeSlice(trailer - 40, data[trailer - 40 :], source_size=len(data))
    whole = ProbeSlice(0, data, source_size=len(data))

    partial = FEATURE.detect_windows([tail])
    assert partial.state == "unsupported"
    assert partial.detail_codes == (source_exec.GRAPH_UNPARSABLE,)

    assert FEATURE.detect_windows([tail, whole]) == FEATURE.detect(data)


def test_probe_window_covers_records_through_trailer():
    data = golden("graph-clean")
    trailer = data.rfind(source_exec.TRAILER)
    first_site = min(site.offset for site in FEATURE.observe_substates(data) if ":bytecode:" in site.identity)

    lo, hi = FEATURE.probe_windows(data)[-1]

    assert lo <= first_site and hi >= trailer + len(source_exec.TRAILER)


def test_fails_closed_on_invalid_payload_without_origins_originless_bytecode_and_tagless_writes():
    import struct

    def records_offset(buf: bytes) -> int:
        header = buf.rfind(source_exec.TRAILER) - source_exec.OFFSETS_SIZE
        byte_count, modules_offset = struct.unpack_from("<QI", buf, header)
        return header - byte_count + modules_offset

    invalid_payload = bytearray(golden("graph-payload-invalid"))
    recs = records_offset(invalid_payload)
    for index in range(3):
        struct.pack_into("<I", invalid_payload, recs + index * source_exec.RECORD_SIZE + source_exec.RECORD_ORIGIN_LENGTH, 0)
    status = FEATURE.detect(bytes(invalid_payload))
    assert status.state == "unsupported"
    assert status.detail_codes == (source_exec.LAYOUT_UNAUDITED,)
    with pytest.raises(SubstateReplayError):
        FEATURE.apply(invalid_payload)

    originless = bytearray(golden("graph-clean"))
    recs = records_offset(originless)
    struct.pack_into("<I", originless, recs + source_exec.RECORD_ORIGIN_LENGTH, 0)
    status = FEATURE.detect(bytes(originless))
    assert status.state == "unsupported"
    assert status.detail_codes == (source_exec.RECORD_UNAUDITED,)

    tagless = bytearray(golden("graph-clean").replace(b"@bytecode", b"@unknown!"))
    snapshot = bytes(tagless)
    assert FEATURE.detect(snapshot).detail_codes == (source_exec.UNSUPPORTED_CODE,)
    with pytest.raises(SubstateReplayError):
        FEATURE.apply(tagless)
    with pytest.raises(SubstateReplayError):
        FEATURE.reverse(tagless)
    with pytest.raises(SubstateReplayError):
        FEATURE.replay_substates(tagless, FEATURE.observe_substates(snapshot))
    assert bytes(tagless) == snapshot

    # Bun AOT（HAS_COMPILED_PROGRAM = bit 14）：即使所有记录均无 bytecode，也必须 fail-closed 拒绝，不能因引擎区残留 tag 误报 clean。
    aot = bytearray(golden("graph-clean"))
    aot_header = aot.rfind(source_exec.TRAILER) - source_exec.OFFSETS_SIZE
    aot_recs = records_offset(aot)
    for index in range(3):
        struct.pack_into("<I", aot, aot_recs + index * source_exec.RECORD_SIZE + source_exec.RECORD_BYTECODE_LENGTH, 0)
        struct.pack_into("<I", aot, aot_recs + index * source_exec.RECORD_SIZE + source_exec.RECORD_ORIGIN_LENGTH, 0)
    (flags,) = struct.unpack_from("<I", aot, aot_header + 28)
    struct.pack_into("<I", aot, aot_header + 28, (flags & ~(1 << 13)) | (1 << 14))
    aot_status = FEATURE.detect(bytes(aot))
    assert aot_status.state == "unsupported"
    assert aot_status.detail_codes == (source_exec.LAYOUT_UNAUDITED,)
    with pytest.raises(SubstateReplayError):
        FEATURE.apply(aot)

