from cc_patch.features import register
from cc_patch.features.bytes_util import find_all
import re

from cc_patch.features.replay import SubstateReplayError, validate_replay
from cc_patch.models import FeatureStatus, FeatureSubstate, ProbeSlice


# Agent 工具 model 参数的真实结构（实测 2.1.214~2.1.217）形如：
#   <VAR>.enum(["sonnet","opus","haiku","fable"]).optional().describe(`Optional model override for this agent. ...`)
# 其中 <VAR> 是 bun 每次 build 都会重命名的 minified 变量（实测 S/E/A 轮换），**绝不**把它纳入锚点——旧实现把 `E` 写死在锚点与替换串里，一旦 bun 换名整个 feature 就静默降级为 unsupported。改为：
#   - 锚点用其后紧跟的**稳定 describe 文本**（`DESCRIBE_SUFFIX`），跨版本不变且全局唯一；
#   - 只把 `enum([...])` 段等长替换为 `string()`，`<VAR>.` 前缀原样保留、无需知道它是什么。
ENUM_CORE = b'enum(["sonnet","opus","haiku","fable"])'
FACTORY_ARGS = b'(["sonnet","opus","haiku","fable"])'
REPLACE_CORE_BASE = b"string()"
# describe 文本紧跟在 enum(...) 之后，clean 与 patched 两态共有，作为定位/探测锚点。
# 只取到 `agent` 为止，避免把易变的后续产品文案纳入锚点。
DESCRIBE_SUFFIX = b".optional().describe(`Optional model override for this agent"
PROBE_WINDOW = 8_000
UNKNOWN_VARIANT_CODE = "agent_model_variant_unsupported"
UNKNOWN_LOOKBACK = 512
SITES = ({"kind": "schema", "essential": True},)


def build_replacement() -> bytes:
    """构造与 ``ENUM_CORE`` **等长**的替换串：``string()`` + 块注释补齐。

    形如 ``string()/* any model ... */`` 并用点号补足，保证等长替换（偏移不变）。
    """
    pad_len = len(ENUM_CORE) - len(REPLACE_CORE_BASE)
    if pad_len < 4:  # 至少放得下 /* */
        raise RuntimeError("Anchor shorter than replacement; equal-length swap impossible")
    inner = b" any model "  # 注释内容
    fill = pad_len - len(b"/*") - len(b"*/")
    if len(inner) > fill:
        inner = b""
    comment = b"/*" + inner + b"." * (fill - len(inner)) + b"*/"
    rep = REPLACE_CORE_BASE + comment
    assert len(rep) == len(ENUM_CORE), (len(rep), len(ENUM_CORE))
    return rep


REPLACE_CORE = build_replacement()
# 完整锚点（含变量无关的 core + 稳定 describe 后缀），供探测与断言使用。
ENUM_ANCHOR = ENUM_CORE + DESCRIBE_SUFFIX
PATCHED_ANCHOR = REPLACE_CORE + DESCRIBE_SUFFIX


def _locate_clean_sites(data: bytes) -> list[int]:
    """返回未补丁站点 ``enum([...])`` 核心的起始偏移（以稳定 describe 后缀反向定位）。"""
    sites = []
    for suffix_off in find_all(data, DESCRIBE_SUFFIX):
        core = suffix_off - len(ENUM_CORE)
        if core >= 0 and data[core:suffix_off] == ENUM_CORE:
            sites.append(core)
    return sites


def _locate_patched_sites(data: bytes) -> list[int]:
    """返回已被替换为 ``string()...`` 的站点核心起始偏移。"""
    sites = []
    for suffix_off in find_all(data, DESCRIBE_SUFFIX):
        core = suffix_off - len(REPLACE_CORE)
        if core >= 0 and data[core:suffix_off] == REPLACE_CORE:
            sites.append(core)
    return sites


def _receiver_at(data: bytes, core_offset: int) -> str | None:
    """Return the model receiver preceding a schema core, when the local form is valid."""
    if core_offset == 0 or data[core_offset - 1] != ord("."):
        return None
    model_offset = data.rfind(b"model:", max(0, core_offset - 128), core_offset - 1)
    if model_offset == -1:
        return None
    return data[model_offset + len(b"model:") : core_offset - 1].decode("latin-1")


def _identifier_before(data: bytes, end: int, lower: int) -> tuple[int, bytes] | None:
    start = end
    while start > lower and (
        data[start - 1 : start].isalnum() or data[start - 1 : start] in (b"_", b"$")
    ):
        start -= 1
    if start == end or not (
        data[start : start + 1].isalpha() or data[start : start + 1] in (b"_", b"$")
    ):
        return None
    return start, data[start:end]


def _factory_patched_core(enum_helper: bytes, string_helper: bytes) -> bytes | None:
    # 等长填充必须落在注释**内部**：`$()/*$r.....*/` 合法，而 `$()/*$r*/.....` 会让后随的 `.optional()` 前出现连续裸点，不是合法 JavaScript。字节 roundtrip 对此不敏感。
    clean = enum_helper + FACTORY_ARGS
    head = string_helper + b"()/*" + enum_helper
    tail = b"*/"
    if len(head) + len(tail) > len(clean):
        return None
    return head + b"." * (len(clean) - len(head) - len(tail)) + tail


def _factory_variant(
    data: bytes, suffix_offset: int
) -> tuple[int, bytes, bytes, str, str] | None:
    args_offset = suffix_offset - len(FACTORY_ARGS)
    enum_ident = (
        None
        if args_offset < 0
        else _identifier_before(data, args_offset, max(0, args_offset - 32))
    )
    model_offset = data.rfind(b"model:", max(0, suffix_offset - 256), suffix_offset)
    if enum_ident is not None and model_offset != -1:
        local_offset, enum_helper = enum_ident
        clean = enum_helper + FACTORY_ARGS
        if (
            local_offset == model_offset + len(b"model:")
            and data[local_offset:suffix_offset] == clean
        ):
            description_offset = data.rfind(b"description:", max(0, model_offset - 256), model_offset)
            call_offset = (
                -1
                if description_offset == -1
                else data.find(b"()", description_offset, model_offset)
            )
            string_ident = (
                None
                if call_offset == -1
                else _identifier_before(
                    data, call_offset, description_offset + len(b"description:")
                )
            )
            if string_ident is not None:
                _, string_helper = string_ident
                patched = _factory_patched_core(enum_helper, string_helper)
                if patched is not None and len(patched) == len(clean):
                    return (
                        local_offset,
                        clean,
                        patched,
                        f"{enum_helper.decode('latin-1')}->{string_helper.decode('latin-1')}",
                        "clean",
                    )
    if model_offset != -1:
        core_offset = model_offset + len(b"model:")
        value = data[core_offset:suffix_offset]
        match = __import__("re").fullmatch(
            rb"([A-Za-z_$][A-Za-z0-9_$]*)\(\)/\*([A-Za-z_$][A-Za-z0-9_$]*)\.*\*/",
            value,
        )
        if match is not None:
            string_helper, enum_helper = match.groups()
            clean = enum_helper + FACTORY_ARGS
            patched = _factory_patched_core(enum_helper, string_helper)
            if patched == value:
                return (
                    core_offset,
                    clean,
                    patched,
                    f"{enum_helper.decode('latin-1')}->{string_helper.decode('latin-1')}",
                    "patched",
                )
    return None


HOISTED_RECEIVER_PREFIX = "hoisted->"
_HOISTED_CLEAN = re.compile(rb"([A-Za-z_$][A-Za-z0-9_$]*)\(([A-Za-z_$][A-Za-z0-9_$]*)\)")


def _description_string_helper(data: bytes, model_offset: int) -> bytes | None:
    """同一对象里 ``description:<S>()`` 的 string helper 名；回看规则与 factory variant 相同。"""
    description_offset = data.rfind(b"description:", max(0, model_offset - 256), model_offset)
    if description_offset == -1:
        return None
    call_offset = data.find(b"()", description_offset, model_offset)
    if call_offset == -1:
        return None
    ident = _identifier_before(data, call_offset, description_offset + len(b"description:"))
    return None if ident is None else ident[1]


def _hoisted_patched_core(string_helper: bytes, length: int) -> bytes | None:
    # 至少一个空格：没有填充的 `S()` 与上游原生的 string schema 字节相同，patched 态就无从辨认。
    head = string_helper + b"()"
    if len(head) >= length:
        return None
    return head + b" " * (length - len(head))


def _hoisted_variant(
    data: bytes, suffix_offset: int
) -> tuple[int, bytes | None, bytes, str, str] | None:
    """2.1.314 起的形态：enum 数组提升成别的 chunk 导出的常量，schema 写成 ``model:<E>(<C>)``。

    clean 核心 ``E(C)`` 只有 ``len(E)+len(C)+2`` 字节，容不下一个能自证还原的等长 patched 形态，所以 patched 是 ``S()`` 加空格补齐：E 与 C 从此不可从字节恢复，返回的 clean 为 ``None``，还原只能走 clean baseline。常量 C 的内容不在审计范围内——它在另一个 chunk 里，而无论它列了哪些模型，替换后都是 string schema。
    """
    model_offset = data.rfind(b"model:", max(0, suffix_offset - 256), suffix_offset)
    if model_offset == -1:
        return None
    core_offset = model_offset + len(b"model:")
    core = data[core_offset:suffix_offset]
    string_helper = _description_string_helper(data, model_offset)
    if string_helper is None or not core:
        return None
    receiver = HOISTED_RECEIVER_PREFIX + string_helper.decode("latin-1")
    match = _HOISTED_CLEAN.fullmatch(core)
    if match is not None:
        enum_helper, _constant = match.groups()
        patched = _hoisted_patched_core(string_helper, len(core))
        if enum_helper == string_helper or patched is None:
            return None
        return core_offset, core, patched, receiver, "clean"
    head = string_helper + b"()"
    if core.startswith(head) and len(core) > len(head) and core[len(head):] == b" " * (len(core) - len(head)):
        return core_offset, None, core, receiver, "patched"
    return None


def _hoisted_sites(data: bytes) -> list[tuple[int, bytes | None, bytes, str, str]]:
    found = []
    for suffix_offset in find_all(data, DESCRIBE_SUFFIX):
        if _factory_variant(data, suffix_offset) is not None:
            continue
        variant = _hoisted_variant(data, suffix_offset)
        if variant is not None:
            found.append(variant)
    return found


def _factory_sites(data: bytes) -> list[tuple[int, bytes, bytes, str, str]]:
    found = []
    for suffix_offset in find_all(data, DESCRIBE_SUFFIX):
        variant = _factory_variant(data, suffix_offset)
        if variant is not None:
            found.append(variant)
    return found


def _locate_unknown_sites(data: bytes) -> list[tuple[int, int, str]]:
    known_suffixes = {
        site + len(ENUM_CORE) for site in _locate_clean_sites(data)
    } | {
        site + len(REPLACE_CORE) for site in _locate_patched_sites(data)
    } | {
        site + len(clean)
        for site, clean, _patched, _receiver, _state in _factory_sites(data)
    } | {
        site + len(patched)
        for site, _clean, patched, _receiver, _state in _hoisted_sites(data)
    }
    sites: list[tuple[int, int, str]] = []
    for suffix_off in find_all(data, DESCRIBE_SUFFIX):
        if suffix_off in known_suffixes:
            continue
        model_off = data.rfind(
            b"model:", max(0, suffix_off - UNKNOWN_LOOKBACK), suffix_off
        )
        if model_off == -1:
            continue
        model_core_off = model_off + len(b"model:")
        dot_off = data.find(b".", model_core_off, suffix_off)
        if dot_off != -1 and dot_off < suffix_off - 1:
            core_off = dot_off + 1
            receiver = data[model_core_off:dot_off].decode("latin-1")
            sites.append((core_off, suffix_off - core_off, receiver))
            continue
        call_off = data.find(b"(", model_core_off, suffix_off)
        helper = (
            None
            if call_off == -1
            else _identifier_before(data, call_off, model_core_off)
        )
        if helper is None or helper[0] != model_core_off:
            continue
        sites.append(
            (
                model_core_off,
                suffix_off - model_core_off,
                helper[1].decode("latin-1"),
            )
        )
    return sites


def _status_from_substates(substates: list[FeatureSubstate]) -> FeatureStatus:
    unsupported = [site for site in substates if site.state == "unsupported"]
    recognized = [site for site in substates if site.state in ("clean", "patched")]
    if unsupported:
        return FeatureStatus(
            "agent-model",
            "unsupported",
            ["model enum: audited variant not found"],
            0,
            tuple(substates),
            (UNKNOWN_VARIANT_CODE,),
        )
    if not recognized:
        return FeatureStatus(
            "agent-model",
            "unsupported",
            ["model enum: anchor not found (version structure may have changed)"],
            0,
            detail_codes=(UNKNOWN_VARIANT_CODE,),
        )
    states = {site.state for site in recognized}
    state = states.pop() if len(states) == 1 else "mixed"
    if state == "mixed":
        detail = "model enum: mixed (clean={}, patched={})".format(
            sum(site.state == "clean" for site in recognized),
            sum(site.state == "patched" for site in recognized),
        )
    else:
        detail = f"model enum: {state} ({len(recognized)})"
    return FeatureStatus(
        "agent-model", state, [detail], len(recognized), tuple(recognized)
    )


def _normalize_slices(windows: list[ProbeSlice | bytes]) -> list[ProbeSlice]:
    return [
        window if isinstance(window, ProbeSlice) else ProbeSlice(0, window)
        for window in windows
    ]


class AgentModelFeature:
    name = "agent-model"
    semantics_version = 3
    title = "Agent model name"
    description = "Open up the enum whitelist of the Agent tool model parameter."
    requires: list[str] = ["source-exec"]
    reversible = True
    sites = SITES

    def observe_substates(self, data: bytes, base_offset: int = 0) -> list[FeatureSubstate]:
        found: list[tuple[int, int, str, str | None, str | None]] = []
        found.extend(
            (site, len(ENUM_CORE), "clean", None, _receiver_at(data, site))
            for site in _locate_clean_sites(data)
        )
        found.extend(
            (site, len(REPLACE_CORE), "patched", None, _receiver_at(data, site))
            for site in _locate_patched_sites(data)
        )
        found.extend(
            (site, len(clean), state, None, receiver)
            for site, clean, _patched, receiver, state in _factory_sites(data)
        )
        found.extend(
            (site, len(patched), state, None, receiver)
            for site, _clean, patched, receiver, state in _hoisted_sites(data)
        )
        found.extend(
            (site, length, "unsupported", UNKNOWN_VARIANT_CODE, receiver)
            for site, length, receiver in _locate_unknown_sites(data)
        )
        found.sort(key=lambda item: item[0])
        return [
            FeatureSubstate(
                f"agent-model:schema:{index}",
                base_offset + site,
                length,
                state,
                code,
                receiver=receiver,
            )
            for index, (site, length, state, code, receiver) in enumerate(found)
        ]

    def detect(self, data: bytes) -> FeatureStatus:
        return _status_from_substates(self.observe_substates(data))

    def probe_windows(self, view: bytes) -> list[tuple[int, int]] | None:
        """在 describe 后缀两态共有，故单次反向定位即可覆盖 clean/patched。

        用无界 ``rfind``（与 channels 一致）：反向搜索命中即止，仅触及尾部至锚点（实测锚点在 ~93%，距尾 ~18MB），不整读整个二进制；只有真正 unsupported 的版本才会反扫全程。旧实现的 16MB 尾窗过窄、够不到 ~93% 处的锚点，是导致误判 unsupported 的第二重原因，此处一并修掉。
        """
        windows: list[tuple[int, int]] = []
        end = len(view)
        while (idx := view.rfind(DESCRIBE_SUFFIX, 0, end)) != -1:
            lo = max(0, idx - PROBE_WINDOW)
            hi = min(len(view), idx + len(DESCRIBE_SUFFIX) + PROBE_WINDOW)
            if self.observe_substates(bytes(view[lo:hi])):
                windows.append((lo, hi))
            end = idx
        return windows or None

    def probe_window(self, view: bytes) -> tuple[int, int] | None:
        """返回最后一个有效探测窗，兼容只需定位单个锚点的调用方。"""
        windows = self.probe_windows(view)
        if windows is None:
            return None
        for lo, hi in windows:
            if self.detect(bytes(view[lo:hi])).state != "unsupported":
                return lo, hi
        return None

    def detect_windows(self, windows: list[ProbeSlice | bytes]) -> FeatureStatus:
        substates: list[FeatureSubstate] = []
        seen: set[tuple[int, int]] = set()
        for window in _normalize_slices(windows):
            for substate in self.observe_substates(window.data, window.offset):
                key = (substate.offset, substate.length)
                if key not in seen:
                    seen.add(key)
                    substates.append(substate)
        substates.sort(key=lambda site: site.offset)
        substates = [
            FeatureSubstate(
                f"agent-model:schema:{index}",
                site.offset,
                site.length,
                site.state,
                site.detail_code,
                site.essential,
                site.receiver,
            )
            for index, site in enumerate(substates)
        ]
        return _status_from_substates(substates)

    def replay_substates(
        self,
        data: bytearray,
        substates: list[FeatureSubstate] | tuple[FeatureSubstate, ...],
        target_state: str | None = None,
    ) -> int:
        current_substates = self.observe_substates(bytes(data))
        if any(site.state == "unsupported" for site in current_substates):
            raise ValueError(f"{UNKNOWN_VARIANT_CODE}: baseline contains unaudited variant")
        desired_substates = [
            FeatureSubstate(
                site.identity,
                site.offset,
                site.length,
                target_state or site.state,
                receiver=site.receiver,
            )
            for site in substates
        ]
        validate_replay(current_substates, desired_substates)
        edits = 0
        for index, substate in enumerate(desired_substates):
            desired = substate.state
            current = bytes(data[substate.offset : substate.offset + substate.length])
            if substate.receiver != current_substates[index].receiver:
                raise ValueError(f"receiver mismatch: {substate.receiver}")
            if (substate.receiver or "").startswith(HOISTED_RECEIVER_PREFIX):
                hoisted = {
                    site: (clean, patched)
                    for site, clean, patched, _receiver, _state in _hoisted_sites(bytes(data))
                }
                if substate.offset not in hoisted:
                    raise SubstateReplayError(f"hoisted variant mismatch for {substate.identity}")
                clean, patched = hoisted[substate.offset]
                if clean is None and desired == "clean":
                    raise SubstateReplayError(
                        f"{substate.identity} uses the hoisted-constant variant; its original enum helper and constant are not in the patched bytes, so it can only be restored from a clean baseline"
                    )
                replacements = {"clean": clean if clean is not None else current, "patched": patched}
            elif "->" in (substate.receiver or ""):
                enum_helper, string_helper = substate.receiver.split("->", 1)
                clean = enum_helper.encode("latin-1") + FACTORY_ARGS
                patched = _factory_patched_core(
                    enum_helper.encode("latin-1"), string_helper.encode("latin-1")
                )
                if patched is None:
                    raise ValueError(f"factory variant cannot remain equal length: {substate.receiver}")
                replacements = {"clean": clean, "patched": patched}
            else:
                replacements = {"clean": ENUM_CORE, "patched": REPLACE_CORE}
            replacement = replacements[desired]
            if len(replacement) != substate.length:
                raise ValueError(f"variant length mismatch: {substate.identity}")
            if current != replacement:
                data[substate.offset : substate.offset + substate.length] = replacement
                edits += 1
        return edits

    def apply(self, data: bytearray, log=lambda _message: None) -> int:
        status = self.detect(bytes(data))
        if status.state == "unsupported":
            if status.detail_codes:
                raise ValueError(f"FAIL: {status.detail_codes[0]}")
            raise ValueError("FAIL: model enum anchor not found (version structure may have changed again)")
        if status.state == "patched":
                log("  already patched, no change needed")
                return 0
        edits = self.replay_substates(data, status.substates, "patched")
        for site in status.substates:
            log(f"  OK model enum -> string() @{site.offset}")
        # 后验
        if _locate_clean_sites(bytes(data)) or any(
            state == "clean" for *_rest, state in _hoisted_sites(bytes(data))
        ):
            raise ValueError("FAIL: unreplaced enum remains after rewrite; refusing to write")
        return edits

    def reverse(self, data: bytearray, log=lambda _message: None) -> int:
        status = self.detect(bytes(data))
        patched = [site for site in status.substates if site.state == "patched"]
        if not patched:
            log("  no patch traces from this tool found")
            return 0
        edits = self.replay_substates(data, status.substates, "clean")
        for site in patched:
            log(f"  OK reverted model enum @{site.offset}")
        return edits


FEATURE = AgentModelFeature()
register(FEATURE)
