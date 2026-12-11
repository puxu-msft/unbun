"""模式 2：容器级 ELF64 `.bun` 自包含 preload 追加器（无需 BUN_OPTIONS 环境变量）。"""
from __future__ import annotations

import struct

from cc_patch.aot_preload import (
    BUN_TRAILER,
    EMBEDDED_PRELOAD_MODULE,
    FLAG_SOURCE_HASHES,
    HEADER_COMPILE_INSPECTOR,
    HEADER_NO_COMPILE_SOURCE,
    RECORD_SIZE,
    locate_aot_program,
)


ELF_MAGIC = b"\x7fELF"
PT_LOAD = 1
PT_BUN_AOT = 0x6FB00002
SHT_NOBITS = 8
SHF_ALLOC = 2
FLAG_SOURCE_TEXT_CONTIGUOUS = 1 << 4
ALIGN_MOD = 128
PAGE_ALIGN = 4096


def _parse_elf64_sections(raw: bytes):
    if len(raw) < 64 or raw[:4] != ELF_MAGIC:
        raise ValueError("embed_preload_elf: input is not an ELF binary")
    if raw[4] != 2 or raw[5] != 1:
        raise ValueError("embed_preload_elf: only little-endian ELF64 is supported")
    e_phoff, e_shoff = struct.unpack_from("<QQ", raw, 32)
    e_phentsize, e_phnum, e_shentsize, e_shnum, e_shstrndx = struct.unpack_from("<HHHHH", raw, 54)
    if e_shoff + e_shnum * e_shentsize > len(raw) or e_shstrndx >= e_shnum:
        raise ValueError("embed_preload_elf: ELF section header table is out of bounds")
    shstr_base = e_shoff + e_shstrndx * e_shentsize
    shstr_off, shstr_size = struct.unpack_from("<QQ", raw, shstr_base + 24)
    shstr = raw[shstr_off : shstr_off + shstr_size]

    sections = []
    bun_section = None
    for index in range(e_shnum):
        so = e_shoff + index * e_shentsize
        sh_name, sh_type, sh_flags, _sh_addr, sh_offset, sh_size = struct.unpack_from("<IIQQQQ", raw, so)
        zero = shstr.find(b"\x00", sh_name)
        name = shstr[sh_name : len(shstr) if zero == -1 else zero].decode("latin-1")
        entry = (index, name, sh_type, sh_flags, sh_offset, sh_size)
        sections.append(entry)
        if name == ".bun":
            bun_section = entry
    if bun_section is None:
        raise ValueError("embed_preload_elf: ELF binary has no .bun section")
    return e_phoff, e_shoff, e_phentsize, e_phnum, e_shentsize, e_shnum, sections, bun_section


def embed_preload_elf(
    raw: bytes,
    preload_source: bytes | str,
    module_name: str = EMBEDDED_PRELOAD_MODULE,
) -> tuple[bytes, int]:
    source_bytes = preload_source.encode("utf-8") if isinstance(preload_source, str) else bytes(preload_source)
    if not source_bytes:
        raise ValueError("embed_preload_elf: preload source must be non-empty")
    if not module_name.startswith("/$bunfs/root/"):
        raise ValueError(f"embed_preload_elf: module_name must live under /$bunfs/root/, got {module_name!r}")
    name_bytes = module_name.encode("latin-1")

    e_phoff, e_shoff, e_phentsize, e_phnum, e_shentsize, e_shnum, sections, bun_section = _parse_elf64_sections(raw)
    bun_idx, _bun_name, _bun_type, _bun_flags, bun_off, bun_size = bun_section
    bun_end = bun_off + bun_size

    tail_segments: list[tuple[int, int, int, int]] = []
    for index in range(e_phnum):
        po = e_phoff + index * e_phentsize
        p_type, _p_flags, p_offset, _p_vaddr, _p_paddr, p_filesz, p_memsz = struct.unpack_from("<IIQQQQQ", raw, po)
        p_end = p_offset + p_filesz
        if p_type in (PT_LOAD, PT_BUN_AOT) and p_offset < bun_end <= p_end and p_end - bun_end < PAGE_ALIGN:
            tail_segments.append((po, p_filesz, p_memsz, p_end))
    if not tail_segments:
        raise ValueError("embed_preload_elf: no ELF PT_LOAD/PT_BUN_AOT segment encloses .bun end; refusing to write")
    slot_end = tail_segments[0][3]
    if any(seg[3] != slot_end for seg in tail_segments):
        raise ValueError("embed_preload_elf: enclosing PT_LOAD/PT_BUN_AOT segments disagree on end offset; refusing to write")

    for idx, name, sh_type, sh_flags, sh_offset, sh_size in sections:
        if idx == bun_idx:
            continue
        if bun_end <= sh_offset < slot_end and sh_type != SHT_NOBITS and sh_size > 0:
            raise ValueError(f"embed_preload_elf: section {name} overlaps .bun tail padding; refusing to shift")
        if sh_offset >= slot_end and sh_type != SHT_NOBITS and (sh_flags & SHF_ALLOC):
            raise ValueError(f"embed_preload_elf: allocated section {name} follows .bun; refusing to shift")
    if e_phoff >= slot_end:
        raise ValueError("embed_preload_elf: ELF program header table follows .bun; refusing to shift")

    (payload_len,) = struct.unpack_from("<Q", raw, bun_off)
    if 8 + payload_len > bun_size:
        raise ValueError("embed_preload_elf: .bun u64 size prefix exceeds section size")
    blob = bytearray(raw[bun_off + 8 : bun_off + 8 + payload_len])

    aot = locate_aot_program(blob, module_name)
    if aot.error is not None:
        raise ValueError(f"embed_preload_elf: target is not an audited BUNAOT01 binary ({aot.error})")
    if aot.embedded.active or aot.embedded.has_flag or aot.embedded.module is not None:
        raise ValueError(f"embed_preload_elf: {module_name} is already embedded; start from a pristine binary")
    if aot.byte_count != aot.header or aot.graph_base != 0:
        raise ValueError("embed_preload_elf: unexpected Bun blob base offset inside .bun")
    if aot.exec_off < aot.modules_offset + aot.modules_length:
        raise ValueError("embed_preload_elf: compile_exec_argv precedes module table; refusing to rewrite")

    blob[aot.image_abs + HEADER_NO_COMPILE_SOURCE] = 0
    blob[aot.image_abs + HEADER_COMPILE_INSPECTOR] = 1

    pristine_arena = bytes(blob[: aot.modules_offset])
    old_mod_table = bytes(blob[aot.modules_offset : aot.modules_offset + aot.modules_length])
    old_tail = bytes(blob[aot.modules_offset + aot.modules_length : aot.header])
    old_exec_argv = bytes(blob[aot.exec_off : aot.exec_off + aot.exec_len])

    out = bytearray(pristine_arena)
    name_off = len(out)
    out.extend(name_bytes + b"\x00")
    src_off = len(out)
    out.extend(source_bytes + b"\x00")

    want_phase = aot.modules_offset % ALIGN_MOD
    pad_len = (want_phase - (len(out) % ALIGN_MOD)) % ALIGN_MOD
    if pad_len:
        out.extend(b"\x00" * pad_len)

    new_mod_off = len(out)
    out.extend(old_mod_table)
    new_rec = struct.pack(
        "<12I4B",
        name_off,
        len(name_bytes),
        src_off,
        len(source_bytes),
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        1,
        1,
        1,
        0,
    )
    out.extend(new_rec)
    new_mod_len = aot.modules_length + RECORD_SIZE

    if aot.flags & FLAG_SOURCE_HASHES:
        hash_end = aot.count * 4
        out.extend(old_tail[:hash_end])
        out.extend(b"\x00\x00\x00\x00")
        out.extend(old_tail[hash_end:])
    else:
        out.extend(old_tail)

    new_exec_off = len(out)
    preload_flag = f"--preload={module_name}".encode("latin-1")
    new_exec_argv = (old_exec_argv + b" " + preload_flag) if old_exec_argv else preload_flag
    out.extend(new_exec_argv + b"\x00")

    new_byte_count = len(out)
    new_flags = aot.flags & ~FLAG_SOURCE_TEXT_CONTIGUOUS
    out.extend(
        struct.pack(
            "<QIIIIII",
            new_byte_count,
            new_mod_off,
            new_mod_len,
            aot.entry_point,
            new_exec_off,
            len(new_exec_argv),
            new_flags,
        )
    )
    out.extend(BUN_TRAILER)

    new_bun_payload = struct.pack("<Q", len(out)) + bytes(out)
    slot_capacity = slot_end - bun_off
    delta = (
        0
        if len(new_bun_payload) <= slot_capacity
        else ((len(new_bun_payload) - slot_capacity) + PAGE_ALIGN - 1) // PAGE_ALIGN * PAGE_ALIGN
    )
    new_slot_size = slot_capacity + delta
    padded_bun = new_bun_payload + b"\x00" * (new_slot_size - len(new_bun_payload))

    elf = bytearray(raw[:bun_off])
    elf.extend(padded_bun)
    elf.extend(raw[slot_end:])

    new_shoff = e_shoff + delta
    struct.pack_into("<Q", elf, 40, new_shoff)

    for po, p_filesz, p_memsz, _p_end in tail_segments:
        struct.pack_into("<QQ", elf, po + 32, p_filesz + delta, p_memsz + delta)

    for index in range(e_shnum):
        so = new_shoff + index * e_shentsize
        sh_offset = struct.unpack_from("<Q", elf, so + 24)[0]
        if index == bun_idx:
            struct.pack_into("<Q", elf, so + 32, len(new_bun_payload))
        elif sh_offset >= slot_end:
            struct.pack_into("<Q", elf, so + 24, sh_offset + delta)

    result = bytes(elf)
    verify_embedded_preload_elf(result, source_bytes, module_name)
    return result, delta


def verify_embedded_preload_elf(
    elf_bytes: bytes,
    expected_source: bytes | str,
    module_name: str = EMBEDDED_PRELOAD_MODULE,
):
    want = expected_source.encode("utf-8") if isinstance(expected_source, str) else bytes(expected_source)
    _e_phoff, _e_shoff, _e_phentsize, _e_phnum, _e_shentsize, _e_shnum, _sections, bun_section = _parse_elf64_sections(elf_bytes)
    bun_off, bun_size = bun_section[4], bun_section[5]
    (payload_len,) = struct.unpack_from("<Q", elf_bytes, bun_off)
    if 8 + payload_len > bun_size:
        raise ValueError("verify_embedded_preload_elf: .bun size prefix exceeds updated section size")
    blob = elf_bytes[bun_off + 8 : bun_off + 8 + payload_len]
    aot = locate_aot_program(blob, module_name)
    if aot.error is not None:
        raise ValueError(f"verify_embedded_preload_elf: rewritten binary failed AOT audit ({aot.error})")
    if not aot.embedded.active or aot.embedded.module is None:
        raise ValueError(f"verify_embedded_preload_elf: embedded preload module {module_name} not active after rewrite")
    actual = blob[aot.embedded.module["offset"] : aot.embedded.module["offset"] + aot.embedded.module["length"]]
    if actual != want:
        raise ValueError("verify_embedded_preload_elf: embedded preload bytes do not match input source")
    if blob[aot.image_abs + HEADER_NO_COMPILE_SOURCE] != 0 or blob[aot.image_abs + HEADER_COMPILE_INSPECTOR] != 1:
        raise ValueError("verify_embedded_preload_elf: BUNAOT01 unlock header bytes did not land")
    return aot
