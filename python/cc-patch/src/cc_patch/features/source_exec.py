import struct
from dataclasses import dataclass

from cc_patch.features import register
from cc_patch.features.bytes_util import find_all
from cc_patch.features.replay import SubstateReplayError, validate_replay
from cc_patch.models import FeatureStatus, FeatureSubstate, ProbeSlice


BUN_TAG_PREFIX = b"// @bun "
BUN_BYTECODE_MARKER = b"@bytecode"
BUN_SOURCE_FALLBACK_MARKER = b"@source__"
SOURCE_EXEC_CLEAN_SITE = b" " + BUN_BYTECODE_MARKER
SOURCE_EXEC_PATCHED_SITE = b" " + BUN_SOURCE_FALLBACK_MARKER
PROBE_WINDOW = 8_000
UNSUPPORTED_CODE = "source_exec_variant_unsupported"
GRAPH_UNPARSABLE = "source_exec_module_graph_unparsable"
LAYOUT_UNAUDITED = "source_exec_bytecode_layout_unaudited"
RECORD_UNAUDITED = "source_exec_bytecode_record_unaudited"
# tag 是 essential；bytecode 非 essential 只为容纳「根本没有 Bun trailer」的输入（合成语料、非 SFX）。trailer 一旦存在，记录解析失败或布局未审计都 fail closed 成 unsupported，不会退化成「只剩 tag」。
SITES = (
    {"kind": "tag", "essential": True},
    {"kind": "bytecode", "essential": False},
)

# ── Module-graph bytecode records ────────────────────────────────────────────────────────────
#
# 为什么 tag 翻转不够（2026-11-04 实测，Claude 2.1.314–2.1.318，内嵌 Bun v1.4.4）：Bun 编译期把每个模块源码的 hash 预算进表（`HAS_SOURCE_HASHES`），从 bytecode 启动时不再读源码，所以改源码不会让 bytecode 失效，`@bytecode` → `@source__` 的翻转也没有运行时效果。Bun 只在 `record.bytecode.length > 0` 时使用 bytecode，v2 的开关就是这个 u32 字段。
#
# 可逆性来自 linked payload 的序列化规则（`HAS_LINKED_BYTECODE_PAYLOAD`）：记录写成 `offset = payload.offset + entry`、`length = payload.length - entry`，clean length 恒等于 `payload_end - offset`，置 0 后能精确算回。没有 linked payload 的布局里 length 是各自的精确长度，置 0 即丢失信息，按未审计处理、绝不写入。
TRAILER = b"\n---- Bun! ----\n"
OFFSETS_SIZE = 32
RECORD_SIZE = 52
RECORD_BYTECODE_OFFSET = 24
RECORD_BYTECODE_LENGTH = 28
RECORD_ORIGIN_LENGTH = 44
REGION_COUNT = 6
# 可选记录紧跟模块表、按 Flags 位序链式排列。bit 0–4 与 bit 10（`CROSS_COMPILED_BYTECODE`）是纯布尔标志、无附加记录；只走到 linked payload，更高位的记录排在它后面，不影响这里。
FLAG_SOURCE_HASHES = 1 << 5
FLAG_BUILTIN_BYTECODE = 1 << 6
FLAG_BYTECODE_STRING_TABLE = 1 << 7
FLAG_STARTUP_MODULE_COUNT = 1 << 8
FLAG_MODULE_INFO_STRING_TABLE = 1 << 9
FLAG_PRELINKED_MODULE_GRAPH = 1 << 11
FLAG_RUNTIME_OPTIONS = 1 << 12
FLAG_LINKED_BYTECODE_PAYLOAD = 1 << 13
FLAG_COMPILED_PROGRAM = 1 << 14
_FIXED_RECORDS = (
    (FLAG_BYTECODE_STRING_TABLE, 8),
    (FLAG_STARTUP_MODULE_COUNT, 4),
    (FLAG_MODULE_INFO_STRING_TABLE, 8),
)


@dataclass(frozen=True)
class _Site:
    kind: str
    offset: int
    local: int
    length: int
    state: str
    clean_value: int = 0


@dataclass(frozen=True)
class _Graph:
    trailer: int
    code: str | None
    incomplete: bool
    sites: tuple[_Site, ...]


def _locate_sites(data: bytes) -> list[int]:
    """定位 ``// @bun @bytecode``（或已改过的 ``@source__``）标记位置。"""
    sites = []
    span = len(SOURCE_EXEC_CLEAN_SITE)
    for off in find_all(data, BUN_TAG_PREFIX):
        site = off + len(BUN_TAG_PREFIX) - 1
        tag = data[site : site + span]
        if tag in (SOURCE_EXEC_CLEAN_SITE, SOURCE_EXEC_PATCHED_SITE):
            sites.append(site)
    return sites


def _tag_sites(data: bytes, base_offset: int = 0) -> list[_Site]:
    span = len(SOURCE_EXEC_CLEAN_SITE)
    return [
        _Site(
            "tag",
            base_offset + site,
            site,
            span,
            "clean" if data[site : site + span] == SOURCE_EXEC_CLEAN_SITE else "patched",
        )
        for site in _locate_sites(data)
    ]


def _locate_graph(data: bytes, base_offset: int = 0) -> _Graph | None:
    """解析最后一个 trailer 之前的模块图；没有 trailer 返回 None。

    ``incomplete`` 只出现在窗口视角：结构的一部分落在窗口起点之前。它不是格式错误；聚合时若别的窗口完整看到同一个 trailer 就以那份为准。整个文件视角下它不可能出现（起点在 0 之前即 graph base 越界，报 unparsable）。
    """
    trailer = data.rfind(TRAILER)
    if trailer == -1:
        return None
    absolute_trailer = base_offset + trailer

    def failure(code: str, incomplete: bool = False) -> _Graph:
        return _Graph(absolute_trailer, code, incomplete, ())

    header = trailer - OFFSETS_SIZE
    if header < 0:
        return failure(GRAPH_UNPARSABLE, base_offset > 0)
    byte_count, modules_offset, modules_length, entry_point = struct.unpack_from("<QIII", data, header)
    (flags,) = struct.unpack_from("<I", data, header + 28)
    if byte_count > base_offset + header:
        return failure(GRAPH_UNPARSABLE)
    graph_base = header - byte_count
    if modules_length == 0 or modules_length % RECORD_SIZE or modules_offset + modules_length > byte_count:
        return failure(GRAPH_UNPARSABLE)
    count = modules_length // RECORD_SIZE
    if entry_point >= count:
        return failure(GRAPH_UNPARSABLE)
    records_start = graph_base + modules_offset
    if records_start < 0:
        return failure(GRAPH_UNPARSABLE, True)
    # Bun AOT（HAS_COMPILED_PROGRAM / BUNAOT01）不含可切换回源码执行的字节码记录，绝不能因引擎区残留 tag 而误报 clean。
    if flags & FLAG_COMPILED_PROGRAM:
        return failure(LAYOUT_UNAUDITED)

    def u32(local: int) -> int:
        return struct.unpack_from("<I", data, local)[0]

    at = modules_offset + modules_length

    def fits(size: int) -> bool:
        return at + size <= byte_count

    if flags & FLAG_SOURCE_HASHES:
        if not fits(count * 4):
            return failure(GRAPH_UNPARSABLE)
        at += count * 4
    if flags & FLAG_BUILTIN_BYTECODE:
        if not fits(4):
            return failure(GRAPH_UNPARSABLE)
        builtins = u32(graph_base + at)
        at += 4
        if not fits(builtins * 12):
            return failure(GRAPH_UNPARSABLE)
        at += builtins * 12
    for flag, size in _FIXED_RECORDS:
        if not flags & flag:
            continue
        if not fits(size):
            return failure(GRAPH_UNPARSABLE)
        at += size
    if flags & FLAG_PRELINKED_MODULE_GRAPH:
        if not fits(12):
            return failure(GRAPH_UNPARSABLE)
        files = u32(graph_base + at + 8)
        at += 12
        if files > count or not fits(files * 4):
            return failure(GRAPH_UNPARSABLE)
        at += files * 4
    if flags & FLAG_RUNTIME_OPTIONS:
        if not fits(8):
            return failure(GRAPH_UNPARSABLE)
        at += 8
    payload: tuple[int, int] | None = None
    if flags & FLAG_LINKED_BYTECODE_PAYLOAD:
        if not fits(8 + REGION_COUNT * 4):
            return failure(GRAPH_UNPARSABLE)
        offset = u32(graph_base + at)
        length = u32(graph_base + at + 4)
        ends = [u32(graph_base + at + 8 + index * 4) for index in range(REGION_COUNT)]
        # 与 Bun 自身的校验一致：payload 在图内、region ends 单调、末项等于 payload 长度。不合格的 payload 被 Bun 当作「编辑过的可执行文件」整体停用 bytecode，我们无法据此还原，所以拒绝。
        if not (length > 0 and offset + length <= byte_count and ends == sorted(ends) and ends[-1] == length):
            return failure(LAYOUT_UNAUDITED)
        payload = (offset, length)

    sites: list[_Site] = []
    for index in range(count):
        record = records_start + index * RECORD_SIZE
        bytecode_length = u32(record + RECORD_BYTECODE_LENGTH)
        if u32(record + RECORD_ORIGIN_LENGTH) == 0:
            if bytecode_length != 0:
                return failure(RECORD_UNAUDITED)
            continue
        if payload is None:
            return failure(LAYOUT_UNAUDITED)
        bytecode_offset = u32(record + RECORD_BYTECODE_OFFSET)
        entry = bytecode_offset - payload[0]
        if entry < 0 or entry >= payload[1]:
            return failure(RECORD_UNAUDITED)
        clean_value = payload[1] - entry
        if bytecode_length == clean_value:
            state = "clean"
        elif bytecode_length == 0:
            state = "patched"
        else:
            return failure(RECORD_UNAUDITED)
        local = record + RECORD_BYTECODE_LENGTH
        sites.append(_Site("bytecode", base_offset + local, local, 4, state, clean_value))
    return _Graph(absolute_trailer, None, False, tuple(sites))


def _resolve_graph(graphs: list[_Graph | None]) -> _Graph | None:
    """多个窗口可能各自看到 trailer：取最靠后的那个，并优先采用完整看到它的那一份。"""
    chosen: _Graph | None = None
    for graph in graphs:
        if graph is None:
            continue
        if (
            chosen is None
            or graph.trailer > chosen.trailer
            or (graph.trailer == chosen.trailer and chosen.incomplete and not graph.incomplete)
        ):
            chosen = graph
    if chosen is not None and chosen.incomplete:
        return _Graph(chosen.trailer, GRAPH_UNPARSABLE, True, ())
    return chosen


def _substates(tags: list[_Site], graph: _Graph | None) -> list[FeatureSubstate]:
    ordered = sorted(tags, key=lambda site: site.offset)
    out = [
        FeatureSubstate(f"source-exec:tag:{index}", site.offset, site.length, site.state)
        for index, site in enumerate(ordered)
    ]
    if graph is not None and graph.code is None:
        out.extend(
            FeatureSubstate(f"source-exec:bytecode:{index}", site.offset, site.length, site.state)
            for index, site in enumerate(graph.sites)
        )
    return out


def _status(tags: list[_Site], graph: _Graph | None) -> FeatureStatus:
    substates = tuple(_substates(tags, graph))
    if graph is not None and graph.code is not None:
        return FeatureStatus(
            "source-exec",
            "unsupported",
            [f"bun module graph: {graph.code}"],
            len(tags),
            substates,
            detail_codes=(graph.code,),
        )
    if not tags:
        return FeatureStatus(
            "source-exec",
            "unsupported",
            ["bun bytecode fallback: absent"],
            len(substates),
            substates,
            detail_codes=(UNSUPPORTED_CODE,),
        )
    states = {site.state for site in substates}
    state = states.pop() if len(states) == 1 else "mixed"
    details = [f"bun bytecode fallback: {state} ({len(substates)})"]
    return FeatureStatus("source-exec", state, details, len(substates), substates)


def _normalize_slices(windows: list[ProbeSlice | bytes]) -> list[ProbeSlice]:
    return [
        window if isinstance(window, ProbeSlice) else ProbeSlice(0, window)
        for window in windows
    ]


def _graph_window(view: bytes, trailer: int) -> tuple[int, int]:
    """结构窗：记录表起点到 trailer 末尾，两侧各留一个探测半径。Offsets 头读不出合理起点时只开 trailer 附近的窗，由 detect 报 unparsable。"""
    size = len(view)
    end = min(size, trailer + len(TRAILER) + PROBE_WINDOW)
    header = trailer - OFFSETS_SIZE
    if header < 0:
        return (max(0, trailer - PROBE_WINDOW), end)
    byte_count, modules_offset = struct.unpack_from("<QI", view, header)
    if byte_count > header:
        return (max(0, header - PROBE_WINDOW), end)
    records_start = header - byte_count + modules_offset
    start = records_start if records_start <= header else header
    return (max(0, start - PROBE_WINDOW), end)


class SourceExecFeature:
    name = "source-exec"
    title = "Source execution"
    description = (
        "Make Bun execute the embedded JavaScript source instead of precompiled bytecode, "
        "so source-level patches take effect."
    )
    requires: list[str] = []
    reversible = True
    semantics_version = 2
    sites = SITES

    def _analyze(self, data: bytes) -> tuple[list[_Site], _Graph | None]:
        return _tag_sites(data), _locate_graph(data)

    def observe_substates(self, data: bytes, base_offset: int = 0) -> list[FeatureSubstate]:
        return _substates(_tag_sites(data, base_offset), _locate_graph(data, base_offset))

    def detect(self, data: bytes) -> FeatureStatus:
        return _status(*self._analyze(data))

    def probe_windows(self, view: bytes) -> list[tuple[int, int]] | None:
        """全文件锚点 census：对每个有效 `// @bun` 命中开一个 ±8,000 的小窗，另给最后一个 Bun trailer 的整段模块图结构开一个窗。

        旧实现只扫首尾各 32,000,000 bytes，中段的标记会被**静默漏掉**——而 ``candidates_complete`` 只检查候选是否跨越 discovery 边界、不检查「有没有从未扫过的区域」，所以连 fail-closed 回落都不会触发，直接违反「不允许返回较少站点的快速近似」。改为全文件反查：``find`` 走 mmap 只触及页缓存，比回落整读再逐字节解码便宜得多。
        """
        windows: list[tuple[int, int]] = []
        tag = 0
        while (tag := view.find(BUN_TAG_PREFIX, tag)) != -1:
            lo = max(0, tag - PROBE_WINDOW)
            hi = min(
                len(view),
                tag + len(BUN_TAG_PREFIX) + len(BUN_BYTECODE_MARKER) + PROBE_WINDOW,
            )
            if _locate_sites(bytes(view[lo:hi])):
                windows.append((lo, hi))
            tag += 1
        trailer = view.rfind(TRAILER)
        if trailer != -1:
            windows.append(_graph_window(view, trailer))
        return windows or None

    def probe_window(self, view: bytes) -> tuple[int, int] | None:
        """返回最后一个探测窗，兼容只需定位单个锚点的调用方。"""
        windows = self.probe_windows(view)
        return None if windows is None else windows[-1]

    def detect_windows(self, windows: list[ProbeSlice | bytes]) -> FeatureStatus:
        tags: dict[int, _Site] = {}
        graphs: list[_Graph | None] = []
        for window in _normalize_slices(windows):
            for site in _tag_sites(window.data, window.offset):
                tags.setdefault(site.offset, site)
            graphs.append(_locate_graph(window.data, window.offset))
        return _status(list(tags.values()), _resolve_graph(graphs))

    def _auditable(self, data: bytearray) -> tuple[list[_Site], _Graph | None]:
        tags, graph = self._analyze(data)
        if graph is not None and graph.code is not None:
            raise SubstateReplayError(f"module graph is not auditable ({graph.code})")
        if not tags and graph is not None and graph.sites:
            raise SubstateReplayError(f"essential tag is absent ({UNSUPPORTED_CODE})")
        return tags, graph

    def replay_substates(
        self,
        data: bytearray,
        substates: list[FeatureSubstate] | tuple[FeatureSubstate, ...],
        target_state: str | None = None,
    ) -> int:
        tags, graph = self._auditable(data)
        current_substates = _substates(tags, graph)
        desired_substates = [
            FeatureSubstate(
                site.identity,
                site.offset,
                site.length,
                target_state or site.state,
            )
            for site in substates
        ]
        validate_replay(current_substates, desired_substates)
        sites = sorted(tags, key=lambda site: site.offset) + list(graph.sites if graph else ())
        replacements = {
            "clean": SOURCE_EXEC_CLEAN_SITE,
            "patched": SOURCE_EXEC_PATCHED_SITE,
        }
        edits = 0
        for site, substate in zip(sites, desired_substates, strict=True):
            if site.kind == "tag":
                replacement = replacements[substate.state]
            else:
                replacement = struct.pack("<I", 0 if substate.state == "patched" else site.clean_value)
            current = bytes(data[site.local : site.local + site.length])
            if site.kind == "tag" and current not in replacements.values():
                raise ValueError(f"source-exec site mismatch: {substate.identity}")
            if current != replacement:
                data[site.local : site.local + site.length] = replacement
                edits += 1
        return edits

    def apply(self, data: bytearray, log=lambda _message: None) -> int:
        """关闭 bytecode：tag 改为 ``@source__``，并把每条模块记录的 bytecode length 置 0。"""
        substates = self.observe_substates(data)
        edits = self.replay_substates(data, substates, "patched")
        for site in substates:
            log(f"  OK bun bytecode fallback @{site.offset}")
        return edits

    def reverse(self, data: bytearray, log=lambda _message: None) -> int:
        substates = self.observe_substates(data)
        edits = self.replay_substates(data, substates, "clean")
        for site in substates:
            log(f"  OK bun source fallback reverse @{site.offset}")
        return edits


FEATURE = SourceExecFeature()
register(FEATURE)
