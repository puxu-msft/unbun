"""Bun AOT（BUNAOT01 v5）双模式测试：模式 1 等长可逆解锁 + 模式 2 ELF64 自包含嵌入。"""
from __future__ import annotations

import struct
from pathlib import Path

import pytest

from cc_patch.aot_embed import embed_preload_elf, verify_embedded_preload_elf
from cc_patch.aot_preload import (
    CODE_EMBEDDED_ACTIVE,
    CODE_EXEC_ARGV_UNAUDITED,
    CODE_FORMAT_UNAUDITED,
    CODE_HEADER_UNAUDITED,
    CODE_NOT_AOT,
    apply_aot_unlock,
    detect_aot_preload,
    reverse_aot_unlock,
)
from cc_patch.features.replay import SubstateReplayError


def _synthetic_aot_blob(
    *,
    format_version: int = 5,
    b59: int = 1,
    b5c: int = 0,
    str_hdr_len: int = 48,
    exec_argv: bytes = b"--zero-fill-buffers --no-env-options",
    aot_flag: bool = True,
) -> bytes:
    image_off = 16
    image_len = 512
    text_off = 400
    text_bytes = b"Claude-User (claude-code/2.9.9; +https://support.anthropic.com/)"
    name_bytes = b"/$bunfs/root/cli"
    sp_bytes = b"/$bunfs/root/src/cli.js"

    arena = bytearray(1024)
    arena[image_off : image_off + 8] = b"BUNAOT01"
    struct.pack_into("<QQQ", arena, image_off + 32, image_len, 464, 48)
    struct.pack_into("<I", arena, image_off + 72, format_version)
    arena[image_off + 0x59] = b59
    arena[image_off + 0x5C] = b5c
    struct.pack_into("<II", arena, image_off + 112 + 13 * 8, text_off, len(text_bytes))
    struct.pack_into("<II", arena, image_off + 0xF8, 400, str_hdr_len)
    arena[image_off + text_off : image_off + text_off + len(text_bytes)] = text_bytes

    name_off = image_off + image_len + 16
    arena[name_off : name_off + len(name_bytes)] = name_bytes
    sp_off = name_off + 32
    arena[sp_off : sp_off + len(sp_bytes)] = sp_bytes
    mod_off = sp_off + 48

    rec = struct.pack("<12I4B", name_off, len(name_bytes), image_off + image_len, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0)
    flags = (1 << 4) | (1 << 5) | ((1 << 14) if aot_flag else 0)
    tail = b"\x00\x00\x00\x00" + struct.pack("<8I", image_off, image_len, 1, 0, 0, 2, sp_off, len(sp_bytes))
    exec_off = mod_off + 52 + len(tail)
    exec_with_nul = exec_argv + b"\x00"
    byte_count = exec_off + len(exec_with_nul)
    offsets = struct.pack("<QIIIIII", byte_count, mod_off, 52, 0, exec_off, len(exec_argv), flags)
    return bytes(arena[:mod_off]) + rec + tail + exec_with_nul + offsets + b"\n---- Bun! ----\n"


def _synthetic_aot_elf(*, trailing_alloc: bool = False) -> bytes:
    blob = _synthetic_aot_blob()
    bun_payload = struct.pack("<Q", len(blob)) + blob
    bun_off = 4096
    bun_size = len(bun_payload)
    bun_end = bun_off + bun_size
    shstr = b"\x00.bun\x00.comment\x00.shstrtab\x00"
    comment = b"test-comment\x00"
    comment_off = bun_end
    shstr_off = comment_off + len(comment)
    shoff = ((shstr_off + len(shstr) + 7) // 8) * 8

    elf = bytearray(shoff + 4 * 64)
    elf[0:8] = b"\x7fELF\x02\x01\x01\x00"
    struct.pack_into("<HHI", elf, 16, 3, 62, 1)
    struct.pack_into("<QQ", elf, 32, 64, shoff)
    struct.pack_into("<HHHHHH", elf, 52, 64, 56, 2, 64, 4, 3)

    for idx, p_type in enumerate((0x6FB00002, 1)):
        struct.pack_into("<IIQQQQQQ", elf, 64 + idx * 56, p_type, 4, bun_off, 0x100000 + bun_off, 0x100000 + bun_off, bun_size, bun_size, 4096)

    elf[bun_off : bun_off + len(bun_payload)] = bun_payload
    elf[comment_off : comment_off + len(comment)] = comment
    elf[shstr_off : shstr_off + len(shstr)] = shstr

    struct.pack_into("<IIQQQQIIQQ", elf, shoff + 64, 1, 1, 2, 0, bun_off, bun_size, 0, 0, 1, 0)
    struct.pack_into("<IIQQQQIIQQ", elf, shoff + 128, 6, 1, 2 if trailing_alloc else 0, 0, comment_off, len(comment), 0, 0, 1, 0)
    struct.pack_into("<IIQQQQIIQQ", elf, shoff + 192, 15, 3, 0, 0, shstr_off, len(shstr), 0, 0, 1, 0)
    return bytes(elf)


def test_mode1_unlock_and_reverse_round_trip():
    clean = _synthetic_aot_blob()
    status = detect_aot_preload(clean)
    assert status["state"] == "clean"
    assert status["format_version"] == 5
    assert status["sites"] == 3

    buf = bytearray(clean)
    assert apply_aot_unlock(buf) == 3
    assert len(buf) == len(clean)
    assert detect_aot_preload(buf)["state"] == "patched"
    assert apply_aot_unlock(buf) == 0

    assert reverse_aot_unlock(buf) == 3
    assert bytes(buf) == clean


def test_mode1_fails_closed_on_unaudited_inputs():
    assert detect_aot_preload(_synthetic_aot_blob(aot_flag=False))["code"] == CODE_NOT_AOT
    assert detect_aot_preload(_synthetic_aot_blob(format_version=6))["code"] == CODE_FORMAT_UNAUDITED
    assert detect_aot_preload(_synthetic_aot_blob(str_hdr_len=25))["code"] == CODE_HEADER_UNAUDITED
    assert detect_aot_preload(_synthetic_aot_blob(exec_argv=b"--zero-fill-buffers"))["code"] == CODE_EXEC_ARGV_UNAUDITED
    with pytest.raises(SubstateReplayError):
        apply_aot_unlock(bytearray(_synthetic_aot_blob(format_version=6)))


def test_mode2_elf_embed_verifies_and_refuses_double_embed_or_trailing_alloc():
    clean_elf = _synthetic_aot_elf()
    preload_js = (Path(__file__).resolve().parents[3] / "lib/patch/preloads/agent-model.js").read_bytes()
    embedded, delta = embed_preload_elf(clean_elf, preload_js)

    assert delta >= 4096 and delta % 4096 == 0
    assert len(embedded) == len(clean_elf) + delta
    verify_embedded_preload_elf(embedded, preload_js)

    status = detect_aot_preload(embedded)
    assert status["embedded"]["active"] is True
    assert status["embedded"]["module"]["length"] == len(preload_js)
    with pytest.raises(ValueError, match="already embedded"):
        embed_preload_elf(embedded, preload_js)
    with pytest.raises(SubstateReplayError, match=CODE_EMBEDDED_ACTIVE):
        reverse_aot_unlock(bytearray(embedded))
    with pytest.raises(ValueError, match="allocated section"):
        embed_preload_elf(_synthetic_aot_elf(trailing_alloc=True), b"console.log(1)\n")
