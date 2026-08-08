import mmap

import pytest

from cc_patch.binaries import detect_binaries
from cc_patch.features import REGISTRY, session_gc
from cc_patch.models import ProbeSlice
from cc_patch.probe import quick_status


VALID_STATES = {"clean", "patched", "mixed", "unsupported"}


class _MissingWindowFeature:
    def probe_windows(self, _view):
        return None

    def detect(self, _view):
        return type("Status", (), {"state": "clean"})()


def test_anchor_ranges_fail_loud_when_supported_feature_exposes_no_windows():
    with pytest.raises(AssertionError, match="reported clean but exposed no probe windows"):
        _feature_anchor_ranges(b"fixture", {"supported": _MissingWindowFeature()})


def test_anchor_ranges_cover_sites_split_across_multiple_probe_windows():
    image = b"for(let o of n){try{await e.rm(i,{recursive:!0,force:!0}),w(`Cleaned up old image cache: ${i}`)}catch{}}"
    cutoff = b"function RG(e){let r=(us()||{}).cleanupPeriodDays??etf;if(r===0)return null;if(e!==void 0&&e<r)r=e}"
    data = image + b"x" * 20_000 + cutoff
    windows = session_gc.FEATURE.probe_windows(data)
    assert windows is not None and len(windows) == 2

    ranges = _feature_anchor_ranges(data, {"session-gc": session_gc.FEATURE})

    assert ranges is not None
    assert len(ranges["session-gc"]) == 2


def _feature_anchor_ranges(
    view: bytes,
    registry=REGISTRY,
) -> dict[str, list[tuple[int, int]]] | None:
    ranges: dict[str, list[tuple[int, int]]] = {}
    for name, feature in registry.items():
        bounds = feature.probe_windows(view)
        if bounds is None:
            full_status = feature.detect(bytes(view))
            if full_status.state == "unsupported":
                return None
            raise AssertionError(
                f"{name} reported {full_status.state} but exposed no probe windows"
            )
        windows = [
            ProbeSlice(lo, bytes(view[lo:hi]), source_size=len(view))
            for lo, hi in bounds
        ]
        status = feature.detect_windows(windows)
        if status.state == "unsupported":
            return None
        feature_ranges = sorted(
            {
                (site.offset, site.offset + site.length)
                for site in status.substates
                if site.state != "absent" and site.length > 0
            }
        )
        if not feature_ranges:
            raise AssertionError(
                f"{name} reported {status.state} but exposed no writable site ranges"
            )
        ranges[name] = feature_ranges
    return ranges


def _live_anchor_ranges(view: mmap.mmap) -> dict[str, list[tuple[int, int]]] | None:
    return _feature_anchor_ranges(view)


def test_live_read_only_probe_does_not_crash():
    binaries = detect_binaries()
    if not binaries:
        pytest.skip("本机未检测到 Claude Code 二进制")

    for binary in binaries:
        with binary.open("rb") as handle:
            with mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as view:
                statuses = quick_status(view)
        assert set(statuses) == {
            "source-exec",
            "agent-model",
            "channels",
            "session-gc",
            "draft-retention",
            "worktree-admission",
        }
        assert set(statuses.values()) <= VALID_STATES


def test_live_feature_anchor_ranges_do_not_overlap():
    binaries = detect_binaries()
    if not binaries:
        pytest.skip("本机未检测到 Claude Code 二进制")

    checked = []
    for binary in binaries:
        with binary.open("rb") as handle:
            with mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as view:
                ranges = _live_anchor_ranges(view)
        if ranges is None:
            continue
        checked.append(binary)
        named_ranges = [
            (name, start, end)
            for name, feature_ranges in ranges.items()
            for start, end in feature_ranges
        ]
        for index, (left_name, left_start, left_end) in enumerate(named_ranges):
            for right_name, right_start, right_end in named_ranges[index + 1 :]:
                if left_name == right_name:
                    continue
                assert left_end <= right_start or right_end <= left_start, (
                    binary,
                    left_name,
                    (left_start, left_end),
                    right_name,
                    (right_start, right_end),
                )

    if not checked:
        pytest.skip("本机未检测到同时支持五个 feature 的 Claude Code 二进制")
