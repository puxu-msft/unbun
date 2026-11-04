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
