import re

from cc_patch.features import register
from cc_patch.features.bytes_util import (
    find_all,
    find_matching_brace,
)
from cc_patch.features.replay import validate_replay
from cc_patch.models import FeatureStatus, FeatureSubstate, ProbeSlice


DECISION_WINDOW = 8_000
PROBE_WINDOW = 8_000
MAX_BLOCK_LOOKBACK = 2_500
MIN_PATCH_SITES = 1

CAPABILITY_MARKER = "claude/channel"
CAPABILITY_KIND = 'kind:"capability"'
CAPABILITY_REASON = "server did not declare claude/channel capability"
ERA_KIND = 'kind:"era"'
ERA_REASON = "connection negotiated a modern protocol revision with no unsolicited notification path"
FEATURE_MESSAGE = "channels feature is not currently available"
REGISTER_RETURN = 'return{action:"register"}'
REGISTER_RETURN_BYTES = REGISTER_RETURN.encode("latin-1")
SKIP_RETURN = 'return{action:"skip"'

FEATURE_FLAG_PREFIX = b'tengu_harbor",!'
PERMISSIONS_FLAG_PREFIX = b'tengu_harbor_permissions",!'

BYTE_TRUE = 0x31
BYTE_FALSE = 0x30

CAP_STRIP_ANCHOR = b'["claude/channel"]&&('
# 条件闭合后必须紧跟 `)delete`：那个 `)` 关掉外层 `if(`，`delete` 就是被守卫的语句本身。判据是文法而不是右括号个数——2.1.222 起条件新增了第三个析取项 `type==="connected"&&protocolEra==="modern"`，尾部随之从 `)))delete` 变成 `))delete`，而写死括号数的旧守卫从此在所有真机 build 上静默失配。
CAP_STRIP_BODY = ")delete"
# 条件体扫描跨度上限，纯粹是资源上限。达到上限仍未闭合、或条件不符受审计形态时，锚点计入 unparsable 并让整个 feature 报 unsupported——**不能**折叠成 optional absent，那会把「看不懂」伪装成「该版本没有这个站点」。
CAP_STRIP_MAX_CONDITION = 4096
CAP_STRIP_UNPARSABLE_CODE = "channels_cap_strip_unparsable"
# 受审计条件字母表里被逐出的字符。见 _condition_close 的说明。
CAP_STRIP_FORBIDDEN = frozenset("/'`\\")
PIPE_PAIR = b"||"
AMP_PAIR = b"&&"
# 标识符字符类必须逐字节写死，**不能**用 `\w`：Python `re` 的 `\w` 默认按 Unicode 解释，而 JS 的只含 ASCII，于是同一份 pattern 在两侧对合法的非 ASCII 标识符给出相反结论（实测 `!µ()||!b()`：Python clean、JS unsupported）。顺带修掉 `\w[\w$]*` 允许数字开头、却排除合法首字符 `$` 的两处错误。
CAP_STRIP_FLIP = re.compile(r"^!(?:[A-Za-z_$][A-Za-z0-9_$]*)\(\)(\|\||&&)!")

DOWNSTREAM_GATES = ('kind:"auth"', 'kind:"allowlist"', 'kind:"provider"')
ESSENTIAL_MISSING_CODE = "channels_essential_site_missing"
DECISION_MISSING_CODE = "channels_decision_site_missing"
SITES = (
    {"kind": "decision", "essential": True},
    {"kind": "feature-flag", "essential": True},
    {"kind": "permissions", "essential": False},
    {"kind": "cap-strip", "essential": False},
)
ESSENTIAL_KINDS = frozenset(site["kind"] for site in SITES if site["essential"])


def _locate_flag_sites(data: bytes, prefix: bytes) -> list[int]:
    sites = []
    for off in find_all(data, prefix):
        site = off + len(prefix)
        if site < len(data) and data[site] in (BYTE_TRUE, BYTE_FALSE):
            sites.append(site)
    return sites


def locate_feature_flag_sites(data: bytes) -> list[int]:
    """定位 ``tengu_harbor`` 功能开关默认值字节。"""
    return _locate_flag_sites(data, FEATURE_FLAG_PREFIX)


def locate_permissions_flag_sites(data: bytes) -> list[int]:
    """定位 ``tengu_harbor_permissions`` 功能开关默认值字节。"""
    return _locate_flag_sites(data, PERMISSIONS_FLAG_PREFIX)


def _condition_close(region: str, open_idx: int) -> int | None:
    """返回与 ``region[open_idx]`` 的 ``(`` 配对的 ``)`` 下标；文法越出受审计字母表时返回 None。

    条件的**闭合位置**由这个扫描器决定，所以它必须对「能藏起括号的构造」封闭。做法不是去认识它们，而是把它们逐出受审计字母表：``/``（正则字面量、除法、``//`` 与 ``/*`` 注释）、``'``、`````、``\\``，以及全部非可打印 ASCII。剩下的字母表里只有 ``"..."`` 能包住括号，而它已无转义可言，配对是平凡的——扫描器因此在它接受的输入上是**可靠的**，不是「大部分情况够用」。

    缺这条会怎样：一个合法的 ``["claude/channel"]&&(!a()||!/[))delete]/.test(s)))keep()`` 会让「跳过字符串与注释」的通用扫描器在正则字符类内部读到假闭合，紧随其后的 ``)delete`` 检查又被正则的内容满足，于是站点被误判成 cap-strip 并把一个完全无关的条件改写成已 patched。

    前件是**被检对象已经过 Bun 打包**。未经 lowering 的 JSX 能击穿这个字母表（``!<A>))delete</A>`` 里 JSX text 内的 ``)`` 会被当成真闭合），而打包会把它变成普通调用并把那段文本塞进双引号串，扫描器照常跳过。若本补丁器有朝一日开始处理未打包的源码，这条前件必须重开。
    """
    if open_idx < 0 or open_idx >= len(region) or region[open_idx] != "(":
        return None
    depth = 0
    in_string = False
    for idx in range(open_idx, len(region)):
        ch = region[idx]
        # 越界字节一律计入 unparsable：非 ASCII 不影响配对的可靠性（UTF-8 的每个字节都 ≥ 0x80，藏不住括号），拒它是刻意把受理字母表收窄到**已在真机 build 上审计过**的那一份。代价是条件里一旦出现非 ASCII 字符串就整体 unsupported；那是一句响亮的「请重新取证」，不是静默误配。
        if ch < " " or ch > "~":
            return None
        if in_string:
            if ch == "\\":
                return None
            if ch == '"':
                in_string = False
            continue
        if ch in CAP_STRIP_FORBIDDEN:
            return None
        if ch == '"':
            in_string = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return idx
    return None


def _locate_capability_strip(data: bytes) -> tuple[list[int], list[int]]:
    """返回 (站点偏移列表, 锚点在而条件读不懂的锚点偏移列表)。"""
    sites = []
    unparsable_anchors = []
    condition_open = len(CAP_STRIP_ANCHOR) - 1
    for off in find_all(data, CAP_STRIP_ANCHOR):
        # 锚点的末字符就是条件的左括号；从它出发做配对匹配，既不数右括号也不量固定字节数。
        region = bytes(
            data[off : off + len(CAP_STRIP_ANCHOR) + CAP_STRIP_MAX_CONDITION]
        ).decode("latin-1")
        close = _condition_close(region, condition_open)
        # 翻转点锚定在条件**开头**：受审计形态恒为 `!IDENT()` 紧跟第一个析取分隔符。自由搜索会选中 era 子句的 `&&!` 或字符串字面量里的假运算符。
        match = (
            None
            if close is None or not region.startswith(CAP_STRIP_BODY, close + 1)
            else CAP_STRIP_FLIP.match(region[condition_open + 1 : close])
        )
        if match is None:
            unparsable_anchors.append(off)
            continue
        sites.append(off + condition_open + 1 + match.end() - 3)
    return sites, unparsable_anchors


def locate_capability_strip_sites(data: bytes) -> list[int]:
    """定位能力剥离条件里的 ``||``（改成 ``&&`` 即可让 server: 通道的能力不被剥离）。"""
    return _locate_capability_strip(data)[0]


def locate_unparsable_capability_strip_anchors(data: bytes) -> list[int]:
    """锚点存在但条件不符受审计文法的锚点偏移；非空时该 feature 必须报 unsupported。"""
    return _locate_capability_strip(data)[1]


def count_unparsable_capability_strips(data: bytes) -> int:
    """锚点存在但条件不符受审计文法的数量；大于 0 时该 feature 必须报 unsupported。"""
    return len(_locate_capability_strip(data)[1])


def find_smallest_enclosing_block(
    text: str, marker_pos: int, capability_pos: int, register_pos: int
) -> tuple[int, int] | None:
    """找到同时包住 marker / capability / register 的 **最小** ``{...}`` 块。"""
    start = max(0, capability_pos - MAX_BLOCK_LOOKBACK)
    best: tuple[int, int] | None = None
    for open_idx in range(capability_pos, start - 1, -1):
        if text[open_idx] != "{":
            continue
        close_idx = find_matching_brace(text, open_idx)
        if close_idx is None:
            continue
        if (
            open_idx < capability_pos < close_idx
            and open_idx < marker_pos < close_idx
            and open_idx < register_pos < close_idx
        ):
            if best is None or (close_idx - open_idx) < (best[1] - best[0]):
                best = (open_idx, close_idx)
    return best


def _skip_return(
    text: str, if_pos: int, body_start: int, body_end: int
) -> tuple[int, int, int, int] | None:
    if if_pos <= body_start:
        return None
    skip_pos = text.find(SKIP_RETURN, if_pos, body_end)
    if skip_pos == -1:
        return None
    object_open = text.find("{", skip_pos, body_end)
    if object_open == -1:
        return None
    object_close = find_matching_brace(text, object_open)
    if object_close is None or object_close >= body_end:
        return None
    end = object_close + 1
    while end < body_end and text[end] in " ;\r\n\t":
        end += 1
    return skip_pos, object_open, object_close, end


def _preserved_prefix(
    text: str, body_start: int, body_end: int
) -> tuple[int, str] | None:
    capability_kind = text.find(CAPABILITY_KIND, body_start + 1, body_end)
    if capability_kind == -1:
        return None
    capability_if = text.rfind("if(", body_start, capability_kind)
    capability_skip = _skip_return(text, capability_if, body_start, body_end)
    if capability_skip is None:
        return None
    skip_pos, object_open, object_close, capability_end = capability_skip
    if capability_kind > object_close:
        return None

    condition = text[capability_if:skip_pos]
    result = text[object_open : object_close + 1]
    if CAPABILITY_MARKER in condition:
        return capability_end, "direct-capability-v1"
    if CAPABILITY_REASON not in result:
        return None

    era_if = capability_end
    if not text.startswith("if(", era_if):
        return None
    era_skip = _skip_return(text, era_if, body_start, body_end)
    if era_skip is None:
        return None
    era_skip_pos, era_open, era_close, era_end = era_skip
    era_condition = text[era_if:era_skip_pos]
    era_result = text[era_open : era_close + 1]
    if (
        '"modern"' not in era_condition
        or ERA_KIND not in era_result
        or ERA_REASON not in era_result
    ):
        return None
    return era_end, "helper-capability-era-v1"


def find_capability_check_end(
    text: str, body_start: int, body_end: int, capability_pos: int
) -> int | None:
    """返回受审计硬前置（capability，必要时含 era）的结束位置。"""
    del capability_pos
    preserved = _preserved_prefix(text, body_start, body_end)
    return None if preserved is None else preserved[0]


def locate_decision_bodies(data: bytes) -> list[tuple[int, int, int]]:
    """定位所有可塌缩的决策函数体。"""
    text = data.decode("latin-1")
    out: list[tuple[int, int, int]] = []
    seen: set[tuple[int, int]] = set()

    start = 0
    while True:
        marker_pos = text.find(FEATURE_MESSAGE, start)
        if marker_pos == -1:
            break
        start = marker_pos + 1

        window_start = max(0, marker_pos - DECISION_WINDOW)
        window_end = min(len(text), marker_pos + DECISION_WINDOW)

        capability_pos = text.rfind(CAPABILITY_MARKER, window_start, marker_pos)
        if capability_pos == -1:
            continue

        register_pos = text.find(REGISTER_RETURN, marker_pos, window_end)
        if register_pos == -1:
            continue

        bounds = find_smallest_enclosing_block(text, marker_pos, capability_pos, register_pos)
        if bounds is None or bounds in seen:
            continue
        body_start, body_end = bounds

        capability_end = find_capability_check_end(text, body_start, body_end, capability_pos)
        if capability_end is None or capability_end >= register_pos:
            continue

        body = text[body_start + 1 : body_end]
        if (
            CAPABILITY_MARKER not in body
            or FEATURE_MESSAGE not in body
            or REGISTER_RETURN not in body
        ):
            continue

        seen.add(bounds)
        out.append((body_start, body_end, capability_end))
    return out


def locate_patched_decision_bodies(data: bytes) -> list[tuple[int, int]]:
    """定位 **已被塌缩** 的决策函数体。"""
    text = data.decode("latin-1")
    out: list[tuple[int, int]] = []
    seen: set[tuple[int, int]] = set()

    start = 0
    while True:
        capability_pos = text.find(CAPABILITY_MARKER, start)
        if capability_pos == -1:
            break
        start = capability_pos + 1

        window_end = min(len(text), capability_pos + DECISION_WINDOW)
        register_pos = text.find(REGISTER_RETURN, capability_pos, window_end)
        if register_pos == -1:
            continue

        bounds = find_smallest_enclosing_block(text, capability_pos, capability_pos, register_pos)
        if bounds is None or bounds in seen:
            continue
        body_start, body_end = bounds

        body = text[body_start + 1 : body_end]
        preserved = _preserved_prefix(text, body_start, body_end)
        if preserved is None or text[preserved[0] : body_end].strip() != REGISTER_RETURN:
            continue
        if REGISTER_RETURN not in body or SKIP_RETURN not in body:
            continue
        if FEATURE_MESSAGE in body or any(g in body for g in DOWNSTREAM_GATES):
            continue

        seen.add(bounds)
        out.append(bounds)
    return out


def apply_decision_rewrite(
    data: bytearray, selected_offsets: set[int] | None = None
) -> int:
    """执行决策函数塌缩。就地修改 data，返回改写的函数体数量。"""
    bodies = locate_decision_bodies(bytes(data))
    if selected_offsets is not None:
        bodies = [body for body in bodies if body[0] + 1 in selected_offsets]
    if not bodies:
        return 0

    text = data.decode("latin-1")
    edits: list[tuple[int, int, str]] = []
    for body_start, body_end, capability_end in bodies:
        preserved = text[body_start + 1 : capability_end]
        replacement = preserved + REGISTER_RETURN
        original_len = body_end - body_start - 1
        if len(replacement) > original_len:
            raise ValueError("decision rewrite would grow the body; refusing to patch")
        replacement = replacement.ljust(original_len, " ")
        edits.append((body_start + 1, body_end, replacement))

    # 从后往前写，避免位移影响前面的偏移。
    for start, end, replacement in reversed(edits):
        data[start:end] = replacement.encode("latin-1")

    verify = data.decode("latin-1")
    for body_start, body_end, _cap in bodies:
        body = verify[body_start + 1 : body_end]
        if (
            CAPABILITY_MARKER not in body
            or REGISTER_RETURN not in body
            or FEATURE_MESSAGE in body
            or any(g in body for g in DOWNSTREAM_GATES)
        ):
            raise ValueError("decision rewrite failed post-verification; refusing to patch")
    return len(bodies)


def _apply_byte_sites(
    data: bytearray,
    sites: list[int],
    expected: int,
    replacement: int,
    desc: str,
    essential: bool,
    log,
) -> int:
    """把一组单字节位点从 expected 改为 replacement；已是目标值则跳过。"""
    if len(sites) < MIN_PATCH_SITES:
        if essential:
            raise ValueError(f"FAIL [{desc}]: anchor not found")
        log(f"  SKIP {desc} (absent in this version)")
        return 0
    edits = 0
    for site in sites:
        actual = data[site]
        if actual == replacement:
            log(f"  OK {desc} @{site} (already target)")
            continue
        if actual != expected:
            raise ValueError(
                f"FAIL [{desc}] @{site}: expected 0x{expected:02x}, got 0x{actual:02x}"
            )
        data[site] = replacement
        edits += 1
        log(f"  OK {desc} @{site}")
    return edits


def apply_capability_strip_patch(data: bytearray, log) -> int:
    """把能力剥离条件的 ``||`` 改成 ``&&``，让 server: 型通道的能力不被剥离。"""
    sites = locate_capability_strip_sites(data)
    edits = 0
    for site in sites:
        cur = bytes(data[site : site + 2])
        if cur == AMP_PAIR:
            log(f"  OK capability-strip neutralize @{site} (already target)")
            continue
        if cur != PIPE_PAIR:
            continue
        data[site : site + 2] = AMP_PAIR
        edits += 1
        log(f"  OK capability-strip neutralize @{site}")
    return edits


def _apply_support_patches(data: bytearray, log) -> int:
    """配套补丁：功能开关（必须）+ 权限开关（尽力）+ 能力剥离（尽力）。"""
    edits = 0
    edits += _apply_byte_sites(
        data,
        locate_feature_flag_sites(data),
        BYTE_TRUE,
        BYTE_FALSE,
        "tengu_harbor default",
        essential=True,
        log=log,
    )
    edits += _apply_byte_sites(
        data,
        locate_permissions_flag_sites(data),
        BYTE_TRUE,
        BYTE_FALSE,
        "tengu_harbor_permissions default",
        essential=False,
        log=log,
    )
    edits += apply_capability_strip_patch(data, log)
    return edits


def _classify_sites(data: bytes, sites: list[int], expected: int, replacement: int) -> str:
    if not sites:
        return "absent"
    values = [data[s] for s in sites]
    if all(v == replacement for v in values):
        return "patched"
    if all(v == expected for v in values):
        return "clean"
    return "mixed"


def _classify_capability_strip(data: bytes, sites: list[int] | None = None) -> tuple[str, str | None]:
    sites = locate_capability_strip_sites(data) if sites is None else sites
    if not sites:
        return "absent", None
    values = [bytes(data[s : s + 2]) for s in sites]
    if all(v == AMP_PAIR for v in values):
        return "patched", f"capability-strip neutralize: patched ({len(sites)})"
    if all(v == PIPE_PAIR for v in values):
        return "clean", f"capability-strip neutralize: clean ({len(sites)})"
    return "mixed", f"capability-strip neutralize: mixed ({len(sites)})"


def _normalize_slices(windows: list[ProbeSlice | bytes]) -> list[ProbeSlice]:
    return [
        window if isinstance(window, ProbeSlice) else ProbeSlice(0, window)
        for window in windows
    ]


def _aggregate_status(
    substates: list[FeatureSubstate], unparsable: int = 0
) -> FeatureStatus:
    decisions = [site for site in substates if site.identity.startswith("channels:decision:")]
    if not decisions:
        return FeatureStatus(
            "channels",
            "unsupported",
            ["channel decision function not found (unsupported version structure)"],
            0,
            detail_codes=(DECISION_MISSING_CODE,),
        )
    present_kinds = {
        site.identity.rsplit(":", 1)[0].removeprefix("channels:")
        for site in substates
        if site.state != "absent"
    }
    missing_essential = ESSENTIAL_KINDS - present_kinds
    if missing_essential:
        return FeatureStatus(
            "channels",
            "unsupported",
            [f"essential channels site missing: {', '.join(sorted(missing_essential))}"],
            sum(site.state != "absent" for site in substates),
            tuple(substates),
            (ESSENTIAL_MISSING_CODE,),
        )
    # 锚点在而条件读不懂，与「该版本没有这个站点」是两件事。折叠成 optional absent 会让 apply 照常宣告 patched，而那一处从未被改。
    if unparsable:
        return FeatureStatus(
            "channels",
            "unsupported",
            ["capability strip anchor found but its condition does not match the audited grammar"],
            sum(site.state != "absent" for site in substates),
            tuple(substates),
            (CAP_STRIP_UNPARSABLE_CODE,),
        )

    details: list[str] = []
    codes: list[str] = []
    effective_states: list[str] = []
    labels = (
        ("decision", "channels:decision:"),
        ("feature flag", "channels:feature-flag:"),
        ("permissions flag", "channels:permissions:"),
        ("capability-strip neutralize", "channels:cap-strip:"),
    )
    for label, prefix in labels:
        sites = [site for site in substates if site.identity.startswith(prefix)]
        present = [site for site in sites if site.state != "absent"]
        if not present:
            essential = any(site.essential for site in sites)
            details.append(f"{label}: {'missing (essential)' if essential else 'absent (optional)'}")
            if essential:
                codes.append(ESSENTIAL_MISSING_CODE)
                effective_states.append("mixed")
            continue
        states = {site.state for site in present}
        state = states.pop() if len(states) == 1 else "mixed"
        details.append(f"{label}: {state} ({len(present)})")
        effective_states.append(state)

    if effective_states and all(state == "patched" for state in effective_states):
        state = "patched"
    elif effective_states and all(state == "clean" for state in effective_states):
        state = "clean"
    else:
        state = "mixed"
    present_count = sum(site.state != "absent" for site in substates)
    return FeatureStatus(
        "channels",
        state,
        details,
        present_count,
        tuple(substates),
        tuple(dict.fromkeys(codes)),
    )


class ChannelsFeature:
    name = "channels"
    title = "Channels"
    description = "Enable plugin: and server: channels, bypassing provider, policy and allowlist gates."
    requires = ["source-exec"]
    reversible = False
    sites = SITES

    def observe_substates(self, data: bytes, base_offset: int = 0) -> list[FeatureSubstate]:
        grouped: list[tuple[str, list[tuple[int, int, str]], bool]] = []

        decisions: list[tuple[int, int, str]] = []
        decisions.extend(
            (start + 1, end - start - 1, "clean")
            for start, end, _capability_end in locate_decision_bodies(data)
        )
        decisions.extend(
            (start + 1, end - start - 1, "patched")
            for start, end in locate_patched_decision_bodies(data)
        )
        grouped.append(("decision", sorted(set(decisions)), True))

        grouped.append(
            (
                "feature-flag",
                [
                    (
                        site,
                        1,
                        "clean" if data[site] == BYTE_TRUE else "patched",
                    )
                    for site in locate_feature_flag_sites(data)
                ],
                True,
            )
        )
        grouped.append(
            (
                "permissions",
                [
                    (
                        site,
                        1,
                        "clean" if data[site] == BYTE_TRUE else "patched",
                    )
                    for site in locate_permissions_flag_sites(data)
                ],
                False,
            )
        )
        grouped.append(
            (
                "cap-strip",
                [
                    (
                        site,
                        2,
                        "clean"
                        if data[site : site + 2] == PIPE_PAIR
                        else "patched",
                    )
                    for site in locate_capability_strip_sites(data)
                ],
                False,
            )
        )

        substates: list[FeatureSubstate] = []
        for kind, sites, essential in grouped:
            if not sites:
                if kind != "decision":
                    substates.append(
                        FeatureSubstate(
                            f"channels:{kind}:absent",
                            base_offset + len(data),
                            0,
                            "absent",
                            ESSENTIAL_MISSING_CODE if essential else None,
                            essential,
                        )
                    )
                continue
            for index, (offset, length, state) in enumerate(sites):
                substates.append(
                    FeatureSubstate(
                        f"channels:{kind}:{index}",
                        base_offset + offset,
                        length,
                        state,
                        None,
                        essential,
                    )
                )
        return substates

    def detect(self, data: bytes) -> FeatureStatus:
        return _aggregate_status(
            self.observe_substates(data), count_unparsable_capability_strips(data)
        )

    def probe_windows(self, view: bytes) -> list[tuple[int, int]] | None:
        """为决策体和三个支持锚点各开小窗，避免解码锚点之间的无关字节。"""
        if view.rfind(REGISTER_RETURN_BYTES) == -1:
            return None
        anchors = (
            REGISTER_RETURN_BYTES,
            FEATURE_FLAG_PREFIX,
            PERMISSIONS_FLAG_PREFIX,
            CAP_STRIP_ANCHOR,
        )
        hits = sorted(
            {
                hit
                for anchor in anchors
                for hit in find_all(view, anchor)
            }
        )
        return [
            (max(0, hit - PROBE_WINDOW), min(len(view), hit + PROBE_WINDOW + len(REGISTER_RETURN_BYTES)))
            for hit in hits
        ]

    def probe_window(self, view: bytes) -> tuple[int, int] | None:
        """返回决策体小窗，兼容仅需定位决策锚点的调用方。"""
        windows = self.probe_windows(view)
        if windows is None:
            return None
        for lo, hi in windows:
            window = bytes(view[lo:hi])
            if locate_patched_decision_bodies(window) or locate_decision_bodies(window):
                return lo, hi
        return None

    def detect_windows(self, windows: list[ProbeSlice | bytes]) -> FeatureStatus:
        normalized = _normalize_slices(windows)
        observed_end = max(
            (window.offset + len(window.data) for window in normalized),
            default=0,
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
        present: dict[tuple[str, int, int], FeatureSubstate] = {}
        unparsable = 0
        for window in normalized:
            unparsable += count_unparsable_capability_strips(window.data)
            for substate in self.observe_substates(window.data, window.offset):
                kind = substate.identity.rsplit(":", 1)[0]
                if substate.state == "absent":
                    continue
                present[(kind, substate.offset, substate.length)] = substate

        substates: list[FeatureSubstate] = []
        kinds = (
            ("channels:decision", True),
            ("channels:feature-flag", True),
            ("channels:permissions", False),
            ("channels:cap-strip", False),
        )
        for kind, essential in kinds:
            sites = sorted(
                (site for (site_kind, _offset, _length), site in present.items() if site_kind == kind),
                key=lambda site: site.offset,
            )
            if not sites:
                if kind != "channels:decision":
                    substates.append(
                        FeatureSubstate(
                            f"{kind}:absent",
                            source_size,
                            0,
                            "absent",
                            ESSENTIAL_MISSING_CODE if essential else None,
                            essential,
                        )
                    )
                continue
            for index, site in enumerate(sites):
                substates.append(
                    FeatureSubstate(
                        f"{kind}:{index}",
                        site.offset,
                        site.length,
                        site.state,
                        None,
                        essential,
                    )
                )
        return _aggregate_status(substates, unparsable)

    def replay_substates(
        self,
        data: bytearray,
        substates: list[FeatureSubstate] | tuple[FeatureSubstate, ...],
        target_state: str | None = None,
    ) -> int:
        if target_state not in (None, "clean", "patched"):
            raise ValueError(f"unsupported channels target state: {target_state}")

        current = self.observe_substates(bytes(data))
        desired_substates = [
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
        validate_replay(current, desired_substates, allow_absent=True)
        for actual, desired in zip(current, desired_substates, strict=True):
            if (actual.state == "absent") != (desired.state == "absent"):
                raise ValueError(
                    f"substate_unreplayable: absent state for present site {desired.identity}"
                )
        current_by_identity = {site.identity: site for site in current}

        decision_offsets: set[int] = set()
        byte_edits: list[tuple[int, bytes, bytes]] = []
        for site in desired_substates:
            if site.state == "absent":
                continue
            desired = site.state
            actual = current_by_identity[site.identity]
            if site.identity.startswith("channels:decision:"):
                if desired == "clean":
                    if actual.state != "clean":
                        raise ValueError("channels decision body is irreversible")
                else:
                    decision_offsets.add(site.offset)
                continue
            if site.identity.startswith(("channels:feature-flag:", "channels:permissions:")):
                byte_edits.append(
                    (
                        site.offset,
                        bytes([BYTE_TRUE]),
                        bytes([BYTE_TRUE if desired == "clean" else BYTE_FALSE]),
                    )
                )
                continue
            if site.identity.startswith("channels:cap-strip:"):
                byte_edits.append(
                    (
                        site.offset,
                        PIPE_PAIR,
                        PIPE_PAIR if desired == "clean" else AMP_PAIR,
                    )
                )

        edits = apply_decision_rewrite(data, decision_offsets) if decision_offsets else 0
        for offset, clean_value, replacement in byte_edits:
            current_value = bytes(data[offset : offset + len(clean_value)])
            if current_value not in (clean_value, replacement):
                raise ValueError(f"channels site mismatch @{offset}")
            if current_value != replacement:
                data[offset : offset + len(clean_value)] = replacement
                edits += 1
        return edits

    def apply(self, data: bytearray, log=lambda _message: None) -> int:
        """应用 channels 子集补丁（决策改写 + tengu + permissions + cap-strip）。"""
        unparsable = count_unparsable_capability_strips(data)
        if unparsable:
            raise ValueError(
                f"FAIL [{CAP_STRIP_UNPARSABLE_CODE}]: capability strip anchor found but its condition does not match the audited grammar"
            )
        already = len(locate_patched_decision_bodies(data))
        rewritten = apply_decision_rewrite(data)
        if rewritten == 0 and already == 0:
            raise ValueError("FAIL [decision]: cannot locate channel decision function (version structure may have changed again)")
        return rewritten + _apply_support_patches(data, log)


FEATURE = ChannelsFeature()
register(FEATURE)
