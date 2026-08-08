from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

from cc_patch.features.bytes_util import find_all
from cc_patch.features.replay import validate_replay
from cc_patch.models import FeatureStatus, FeatureSubstate, ProbeSlice


GRAMMAR_WINDOW = 400
PROBE_WINDOW = 8_000
_IDENTIFIER_START = frozenset(range(ord("A"), ord("Z") + 1)) | frozenset(
    range(ord("a"), ord("z") + 1)
) | {ord("_"), ord("$")}
_IDENTIFIER_PART = _IDENTIFIER_START | frozenset(range(ord("0"), ord("9") + 1))


@dataclass(frozen=True)
class ParsedSite:
    core_offset: int
    clean: bytes
    patched: bytes


@dataclass(frozen=True)
class SiteSpec:
    kind: str
    essential: bool
    anchor: bytes
    clean: bytes
    patched: bytes
    parse: Callable[[bytes, int], int | ParsedSite | None]


@dataclass(frozen=True)
class RawSite:
    kind: str
    offset: int
    length: int
    state: str
    clean: bytes | None = None
    patched: bytes | None = None


def skip_identifier(data: bytes, offset: int, limit: int) -> int | None:
    if offset >= limit or data[offset] not in _IDENTIFIER_START:
        return None
    cursor = offset + 1
    while cursor < limit and data[cursor] in _IDENTIFIER_PART:
        cursor += 1
    return cursor


def rewind_identifier(data: bytes, end: int, lower: int) -> int | None:
    cursor = end - 1
    while cursor >= lower and data[cursor] in _IDENTIFIER_PART:
        cursor -= 1
    start = cursor + 1
    if start == end or data[start] not in _IDENTIFIER_START:
        return None
    return start


def _normalize_slices(windows: list[ProbeSlice | bytes]) -> list[ProbeSlice]:
    return [window if isinstance(window, ProbeSlice) else ProbeSlice(0, window) for window in windows]


class SiteFeature:
    reversible = True

    def __init__(
        self,
        *,
        name: str,
        title: str,
        description: str,
        sites: tuple[SiteSpec, ...],
        requires: list[str] | None = None,
    ) -> None:
        if not sites:
            raise ValueError("a site feature needs at least one site")
        for site in sites:
            if len(site.clean) != len(site.patched):
                raise ValueError(f"site {site.kind} clean/patched must be equal length")
            if site.clean == site.patched:
                raise ValueError(f"site {site.kind} clean/patched must differ")
        self.name = name
        self.title = title
        self.description = description
        self.requires = list(requires or [])
        self.sites = sites
        self.site_kinds = tuple(site.kind for site in sites)
        self.unsupported_code = f"{name.replace('-', '_')}_variant_unsupported"
        self._by_kind = {site.kind: site for site in sites}
        self._essential_kinds = {site.kind for site in sites if site.essential}

    def observe_raw_sites(self, data: bytes, base_offset: int = 0) -> list[RawSite]:
        records: list[RawSite] = []
        for site in self.sites:
            for anchor_offset in find_all(data, site.anchor):
                parsed = site.parse(data, anchor_offset)
                if parsed is None:
                    records.append(
                        RawSite(
                            site.kind,
                            base_offset + anchor_offset,
                            len(site.anchor),
                            "unsupported",
                        )
                    )
                    continue
                core_offset = parsed.core_offset if isinstance(parsed, ParsedSite) else parsed
                clean = parsed.clean if isinstance(parsed, ParsedSite) else site.clean
                patched = parsed.patched if isinstance(parsed, ParsedSite) else site.patched
                if len(clean) != len(patched) or clean == patched:
                    records.append(
                        RawSite(site.kind, base_offset + core_offset, 0, "unsupported")
                    )
                    continue
                value = data[core_offset : core_offset + len(clean)]
                state = (
                    "clean"
                    if value == clean
                    else "patched"
                    if value == patched
                    else "unsupported"
                )
                records.append(
                    RawSite(
                        site.kind,
                        base_offset + core_offset,
                        len(clean),
                        state,
                        clean,
                        patched,
                    )
                )
        return sorted(records, key=lambda record: (record.offset, record.kind))

    def aggregate_raw_sites(
        self,
        raw: list[RawSite],
        size: int,
        essential_kinds: set[str] | None = None,
    ) -> list[FeatureSubstate]:
        essential = self._essential_kinds if essential_kinds is None else essential_kinds
        unique = {
            (record.kind, record.offset, record.length): record
            for record in raw
        }
        records = sorted(unique.values(), key=lambda record: (record.offset, record.kind))
        if not essential.issubset({record.kind for record in records}):
            return []
        substates: list[FeatureSubstate] = []
        for kind in self.site_kinds:
            matching = [record for record in records if record.kind == kind]
            if not matching:
                substates.append(
                    FeatureSubstate(
                        f"{self.name}:{kind}:absent",
                        size,
                        0,
                        "absent",
                        essential=False,
                    )
                )
                continue
            spec = self._by_kind[kind]
            for index, record in enumerate(matching):
                substates.append(
                    FeatureSubstate(
                        f"{self.name}:{kind}:{index}",
                        record.offset,
                        record.length,
                        record.state,
                        self.unsupported_code if record.state == "unsupported" else None,
                        spec.essential,
                    )
                )
        return substates

    def observe_substates(self, data: bytes, base_offset: int = 0) -> list[FeatureSubstate]:
        return self.aggregate_raw_sites(
            self.observe_raw_sites(data, base_offset), base_offset + len(data)
        )

    def _status_from_substates(self, substates: list[FeatureSubstate]) -> FeatureStatus:
        if not substates:
            return FeatureStatus(
                self.name,
                "unsupported",
                [f"{self.name}: essential anchor not found"],
                0,
                detail_codes=(self.unsupported_code,),
            )
        if any(site.state == "unsupported" for site in substates):
            return FeatureStatus(
                self.name,
                "unsupported",
                [f"{self.name}: audited variant not found"],
                0,
                tuple(substates),
                (self.unsupported_code,),
            )
        present = [site for site in substates if site.state != "absent"]
        states = {site.state for site in present}
        state = states.pop() if len(states) == 1 else "mixed"
        details = [
            f"{kind}: {next((site.state for site in substates if site.identity.startswith(f'{self.name}:{kind}:')), 'absent')}"
            for kind in self.site_kinds
        ]
        return FeatureStatus(self.name, state, details, len(present), tuple(substates))

    def detect(self, data: bytes) -> FeatureStatus:
        return self._status_from_substates(self.observe_substates(data))

    def probe_windows(self, view: bytes) -> list[tuple[int, int]] | None:
        hits: set[int] = set()
        for anchor in {site.anchor for site in self.sites}:
            end = len(view)
            while (offset := view.rfind(anchor, 0, end)) != -1:
                hits.add(offset)
                end = offset
        if not hits:
            return None
        anchor_length = max(len(site.anchor) for site in self.sites)
        return [
            (
                max(0, offset - PROBE_WINDOW - GRAMMAR_WINDOW),
                min(len(view), offset + anchor_length + GRAMMAR_WINDOW + PROBE_WINDOW),
            )
            for offset in sorted(hits)
        ]

    def probe_window(self, view: bytes) -> tuple[int, int] | None:
        windows = self.probe_windows(view)
        return None if windows is None else windows[-1]

    def detect_windows(self, windows: list[ProbeSlice | bytes]) -> FeatureStatus:
        normalized = _normalize_slices(windows)
        raw = [
            record
            for window in normalized
            for record in self.observe_raw_sites(window.data, window.offset)
        ]
        observed_end = max(
            (window.offset + len(window.data) for window in normalized), default=0
        )
        declared_sizes = {
            window.source_size
            for window in normalized
            if window.source_size is not None
        }
        if len(declared_sizes) > 1:
            raise ValueError("probe slices disagree on source size")
        source_size = declared_sizes.pop() if declared_sizes else observed_end
        if source_size < observed_end:
            raise ValueError("probe slice extends beyond its declared source size")
        return self._status_from_substates(
            self.aggregate_raw_sites(raw, source_size)
        )

    def replay_substates(
        self,
        data: bytearray,
        substates: list[FeatureSubstate] | tuple[FeatureSubstate, ...],
        target_state: str | None = None,
    ) -> int:
        if target_state not in (None, "clean", "patched"):
            raise ValueError(f"unsupported {self.name} target state: {target_state}")
        current = self.observe_substates(bytes(data))
        if any(site.state == "unsupported" for site in current):
            raise ValueError(f"{self.unsupported_code}: baseline contains an unaudited guard")
        desired = [
            FeatureSubstate(
                site.identity,
                site.offset,
                site.length,
                target_state if target_state is not None and site.state != "absent" else site.state,
                site.detail_code,
                site.essential,
            )
            for site in substates
        ]
        validate_replay(current, desired, allow_absent=True)
        for current_site, desired_site in zip(current, desired, strict=True):
            if desired_site.state == "absent" and current_site.state != "absent":
                raise ValueError(
                    f"substate_unreplayable: absent state for present site {desired_site.identity}"
                )
        raw_by_span = {
            (site.offset, site.length): site
            for site in self.observe_raw_sites(bytes(data))
        }
        edits = 0
        for current_site, desired_site in zip(current, desired, strict=True):
            if current_site.state == "absent":
                continue
            kind = current_site.identity[len(self.name) + 1 :].rsplit(":", 1)[0]
            spec = self._by_kind[kind]
            raw = raw_by_span.get((current_site.offset, current_site.length))
            clean = raw.clean if raw is not None and raw.clean is not None else spec.clean
            patched = (
                raw.patched
                if raw is not None and raw.patched is not None
                else spec.patched
            )
            replacement = patched if desired_site.state == "patched" else clean
            actual = bytes(data[current_site.offset : current_site.offset + current_site.length])
            if actual not in (clean, patched):
                raise ValueError(f"{self.name} site mismatch: {current_site.identity}")
            if actual != replacement:
                data[current_site.offset : current_site.offset + current_site.length] = replacement
                edits += 1
        return edits

    def apply(self, data: bytearray, log=lambda _message: None) -> int:
        status = self.detect(bytes(data))
        if status.state == "unsupported":
            raise ValueError(f"FAIL: {self.unsupported_code}")
        edits = self.replay_substates(data, status.substates, "patched")
        if self.detect(bytes(data)).state != "patched":
            raise ValueError(f"FAIL: {self.name} post-verification did not reach patched state")
        return edits

    def reverse(self, data: bytearray, log=lambda _message: None) -> int:
        status = self.detect(bytes(data))
        if status.state == "unsupported":
            raise ValueError(f"FAIL: {self.unsupported_code}")
        return self.replay_substates(data, status.substates, "clean")
