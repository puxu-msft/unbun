"""模式 1：Bun AOT（BUNAOT01 v5，Claude 2.1.339+）等长可逆 preload 解锁。"""
from __future__ import annotations

import struct
from dataclasses import dataclass

from cc_patch.features.replay import SubstateReplayError


BUN_TRAILER = b"\n---- Bun! ----\n"
AOT_MAGIC = b"BUNAOT01"
SUPPORTED_AOT_FORMAT_VERSION = 5
AOT_HEADER_MIN = 392
HEADER_NO_COMPILE_SOURCE = 0x59
HEADER_COMPILE_INSPECTOR = 0x5C
HEADER_STRING_HEADERS_OFFSET = 0xF8
STRING_HEADER_STRIDE = 24
NO_ENV_OPTIONS = b"--no-env-options"
NO_ENV_PATCHED = b" " * len(NO_ENV_OPTIONS)
EMBEDDED_PRELOAD_MODULE = "/$bunfs/root/__unbun_preload.js"

OFFSETS_SIZE = 32
RECORD_SIZE = 52
FLAG_SOURCE_HASHES = 1 << 5
FLAG_BUILTIN_BYTECODE = 1 << 6
FLAG_BYTECODE_STRING_TABLE = 1 << 7
FLAG_STARTUP_MODULE_COUNT = 1 << 8
FLAG_MODULE_INFO_STRING_TABLE = 1 << 9
FLAG_PRELINKED_MODULE_GRAPH = 1 << 11
FLAG_RUNTIME_OPTIONS = 1 << 12
FLAG_LINKED_BYTECODE_PAYLOAD = 1 << 13
FLAG_COMPILED_PROGRAM = 1 << 14

CODE_NOT_AOT = "aot_preload_not_compiled_program"
CODE_GRAPH_UNPARSABLE = "aot_preload_graph_unparsable"
CODE_FORMAT_UNAUDITED = "aot_preload_format_unaudited"
CODE_HEADER_UNAUDITED = "aot_preload_header_unaudited"
CODE_EXEC_ARGV_UNAUDITED = "aot_preload_exec_argv_unaudited"
CODE_EMBEDDED_ACTIVE = "aot_preload_embedded_module_active"


@dataclass(frozen=True)
class AotSite:
    id: str
    kind: str
    offset: int
    length: int
    state: str
    clean_byte: int | None = None
    patched_byte: int | None = None


@dataclass(frozen=True)
class EmbeddedModuleInfo:
    active: bool
    has_flag: bool
    module: dict | None


@dataclass(frozen=True)
class AotProgramInfo:
    error: str | None
    format_version: int | None = None
    trailer: int = 0
    header: int = 0
    graph_base: int = 0
    byte_count: int = 0
    modules_offset: int = 0
    modules_length: int = 0
    records_start: int = 0
    count: int = 0
    entry_point: int = 0
    exec_off: int = 0
    exec_len: int = 0
    exec_abs: int = 0
    flags: int = 0
    image_off: int = 0
    image_len: int = 0
    image_abs: int = 0
    embedded: EmbeddedModuleInfo = EmbeddedModuleInfo(False, False, None)
    header_sites: tuple[AotSite, ...] = ()
    exec_site: AotSite | None = None


def _locate_exec_argv_site(data: bytes | bytearray, exec_abs: int, exec_len: int) -> AotSite | None:
    exec_text = bytes(data[exec_abs : exec_abs + exec_len]).decode("latin-1")
    clean_needle = " --no-env-options"
    patched_needle = " " * 17

    clean_hits: list[int] = []
    pos = 0
    while (pos := exec_text.find(clean_needle, pos)) != -1:
        end = pos + len(clean_needle)
        if end == len(exec_text) or exec_text[end] == " ":
            clean_hits.append(pos + 1)
        pos += 1

    patched_hits: list[int] = []
    pos = 0
    while (pos := exec_text.find(patched_needle, pos)) != -1:
        end = pos + len(patched_needle)
        prev_ok = pos > 0 and exec_text[pos - 1] != " "
        next_ok = end == len(exec_text) or exec_text[end] != " "
        if prev_ok and next_ok:
            patched_hits.append(pos + 1)
        pos = end

    if len(clean_hits) == 1 and not patched_hits:
        return AotSite("aot-preload:exec-argv:0", "exec-argv", exec_abs + clean_hits[0], len(NO_ENV_OPTIONS), "clean")
    if len(patched_hits) == 1 and not clean_hits:
        return AotSite("aot-preload:exec-argv:0", "exec-argv", exec_abs + patched_hits[0], len(NO_ENV_OPTIONS), "patched")
    return None


def _inspect_embedded(
    data: bytes | bytearray,
    graph_base: int,
    records_start: int,
    count: int,
    exec_abs: int,
    exec_len: int,
    module_name: str = EMBEDDED_PRELOAD_MODULE,
) -> EmbeddedModuleInfo:
    exec_text = bytes(data[exec_abs : exec_abs + exec_len]).decode("latin-1")
    has_flag = f"--preload={module_name}" in exec_text.split()
    record = None
    for index in range(count):
        rec = records_start + index * RECORD_SIZE
        name_off, name_len, c_off, c_len = struct.unpack_from("<4I", data, rec)
        if name_off + name_len > records_start - graph_base:
            continue
        name = bytes(data[graph_base + name_off : graph_base + name_off + name_len]).decode("latin-1")
        if name == module_name:
            record = {"index": index, "name": name, "offset": graph_base + c_off, "length": c_len}
            break
    return EmbeddedModuleInfo(bool(has_flag and record is not None), has_flag, record)


def locate_aot_program(data: bytes | bytearray, module_name: str = EMBEDDED_PRELOAD_MODULE) -> AotProgramInfo:
    raw = bytes(data) if isinstance(data, bytearray) else data
    trailer = raw.rfind(BUN_TRAILER)
    if trailer == -1:
        return AotProgramInfo(CODE_NOT_AOT)
    header = trailer - OFFSETS_SIZE
    if header < 0:
        return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
    byte_count, modules_offset, modules_length, entry_point, exec_off, exec_len, flags = struct.unpack_from(
        "<QIIIIII", raw, header
    )
    if byte_count > header:
        return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
    if not (flags & FLAG_COMPILED_PROGRAM):
        return AotProgramInfo(CODE_NOT_AOT)
    if modules_length == 0 or modules_length % RECORD_SIZE or modules_offset + modules_length > byte_count:
        return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
    count = modules_length // RECORD_SIZE
    if entry_point >= count or exec_off + exec_len > byte_count:
        return AotProgramInfo(CODE_GRAPH_UNPARSABLE)

    graph_base = header - byte_count
    records_start = graph_base + modules_offset
    at = modules_offset + modules_length

    def fits(n: int) -> bool:
        return at + n <= byte_count

    def u32(rel: int) -> int:
        return struct.unpack_from("<I", raw, graph_base + rel)[0]

    if flags & FLAG_SOURCE_HASHES:
        if not fits(count * 4):
            return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
        at += count * 4
    if flags & FLAG_BUILTIN_BYTECODE:
        if not fits(4):
            return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
        builtins = u32(at)
        at += 4
        if not fits(builtins * 12):
            return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
        at += builtins * 12
    for flag, width in ((FLAG_BYTECODE_STRING_TABLE, 8), (FLAG_STARTUP_MODULE_COUNT, 4), (FLAG_MODULE_INFO_STRING_TABLE, 8)):
        if flags & flag:
            if not fits(width):
                return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
            at += width
    if flags & FLAG_PRELINKED_MODULE_GRAPH:
        if not fits(12):
            return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
        files = u32(at + 8)
        at += 12
        if files > count or not fits(files * 4):
            return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
        at += files * 4
    if flags & FLAG_RUNTIME_OPTIONS:
        if not fits(8):
            return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
        at += 8
    if flags & FLAG_LINKED_BYTECODE_PAYLOAD:
        if not fits(32):
            return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
        at += 32
    if not fits(16):
        return AotProgramInfo(CODE_GRAPH_UNPARSABLE)

    image_off, image_len = struct.unpack_from("<II", raw, graph_base + at)
    image_abs = graph_base + image_off
    if image_len < AOT_HEADER_MIN or image_abs + image_len > records_start:
        return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
    if raw[image_abs : image_abs + 8] != AOT_MAGIC:
        return AotProgramInfo(CODE_GRAPH_UNPARSABLE)

    header_size = struct.unpack_from("<Q", raw, image_abs + 32)[0]
    format_version = struct.unpack_from("<I", raw, image_abs + 72)[0]
    if header_size != image_len:
        return AotProgramInfo(CODE_GRAPH_UNPARSABLE)
    if format_version != SUPPORTED_AOT_FORMAT_VERSION:
        return AotProgramInfo(CODE_FORMAT_UNAUDITED, format_version=format_version)

    str_hdr_off, str_hdr_len = struct.unpack_from("<II", raw, image_abs + HEADER_STRING_HEADERS_OFFSET)
    if str_hdr_len == 0 or str_hdr_len % STRING_HEADER_STRIDE or str_hdr_off + str_hdr_len > image_len:
        return AotProgramInfo(CODE_HEADER_UNAUDITED, format_version=format_version)

    b59 = raw[image_abs + HEADER_NO_COMPILE_SOURCE]
    b5c = raw[image_abs + HEADER_COMPILE_INSPECTOR]
    if b59 not in (0, 1) or b5c not in (0, 1):
        return AotProgramInfo(CODE_HEADER_UNAUDITED, format_version=format_version)

    exec_abs = graph_base + exec_off
    embedded = _inspect_embedded(raw, graph_base, records_start, count, exec_abs, exec_len, module_name)
    header_sites = (
        AotSite("aot-preload:image-header:0", "image-header", image_abs + HEADER_NO_COMPILE_SOURCE, 1, "clean" if b59 == 1 else "patched", 1, 0),
        AotSite("aot-preload:image-header:1", "image-header", image_abs + HEADER_COMPILE_INSPECTOR, 1, "clean" if b5c == 0 else "patched", 0, 1),
    )
    exec_site = _locate_exec_argv_site(raw, exec_abs, exec_len)

    return AotProgramInfo(
        error=None,
        format_version=format_version,
        trailer=trailer,
        header=header,
        graph_base=graph_base,
        byte_count=byte_count,
        modules_offset=modules_offset,
        modules_length=modules_length,
        records_start=records_start,
        count=count,
        entry_point=entry_point,
        exec_off=exec_off,
        exec_len=exec_len,
        exec_abs=exec_abs,
        flags=flags,
        image_off=image_off,
        image_len=image_len,
        image_abs=image_abs,
        embedded=embedded,
        header_sites=header_sites,
        exec_site=exec_site,
    )


def detect_aot_preload(data: bytes | bytearray) -> dict:
    info = locate_aot_program(data)
    if info.error is not None:
        return {
            "state": "unsupported",
            "code": info.error,
            "format_version": info.format_version,
            "sites": 0,
            "substates": [],
            "embedded": {"active": False, "has_flag": False, "module": None},
        }
    embedded_dict = {
        "active": info.embedded.active,
        "has_flag": info.embedded.has_flag,
        "module": info.embedded.module,
    }
    if info.exec_site is None:
        return {
            "state": "unsupported",
            "code": CODE_EXEC_ARGV_UNAUDITED,
            "format_version": info.format_version,
            "sites": len(info.header_sites),
            "substates": [{"id": s.id, "offset": s.offset, "length": s.length, "state": s.state} for s in info.header_sites],
            "embedded": embedded_dict,
        }
    all_sites = (*info.header_sites, info.exec_site)
    states = {s.state for s in all_sites}
    state = states.pop() if len(states) == 1 else "mixed"
    return {
        "state": state,
        "code": None,
        "format_version": info.format_version,
        "sites": len(all_sites),
        "substates": [{"id": s.id, "offset": s.offset, "length": s.length, "state": s.state} for s in all_sites],
        "embedded": embedded_dict,
    }


def _write_aot_unlock(data: bytearray, target_state: str) -> int:
    info = locate_aot_program(data)
    if info.error is not None:
        raise SubstateReplayError(f"aot-preload cannot modify binary ({info.error})")
    if info.exec_site is None:
        raise SubstateReplayError(f"aot-preload cannot modify binary ({CODE_EXEC_ARGV_UNAUDITED})")
    if target_state == "clean" and info.embedded.active:
        raise SubstateReplayError(
            f"cannot lock AOT preload headers while embedded preload module is active ({CODE_EMBEDDED_ACTIVE}); use aot restore instead"
        )
    edits = 0
    for site in info.header_sites:
        want = site.patched_byte if target_state == "patched" else site.clean_byte
        assert want is not None
        if data[site.offset] != want:
            data[site.offset] = want
            edits += 1
    want_exec = NO_ENV_PATCHED if target_state == "patched" else NO_ENV_OPTIONS
    start = info.exec_site.offset
    if bytes(data[start : start + len(want_exec)]) != want_exec:
        data[start : start + len(want_exec)] = want_exec
        edits += 1
    return edits


def apply_aot_unlock(data: bytearray) -> int:
    return _write_aot_unlock(data, "patched")


def reverse_aot_unlock(data: bytearray) -> int:
    return _write_aot_unlock(data, "clean")
