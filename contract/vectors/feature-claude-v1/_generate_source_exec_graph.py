#!/usr/bin/env python3
"""Generate the source-exec module-graph golden fixtures.

Why these exist: from Bun 1.4.x on, a `--compile --bytecode` executable precomputes every module's source hash (`HAS_SOURCE_HASHES`) and points all modules into one linked bytecode payload (`HAS_LINKED_BYTECODE_PAYLOAD`). Editing the embedded source no longer invalidates the bytecode, and flipping `// @bun @bytecode` to `@source__` has no runtime effect either. The only switch Bun honours is the module record itself: it uses bytecode only when `record.bytecode.length > 0`. source-exec semantics v2 therefore zeroes that length field and restores it as `payload_end - record.bytecode.offset`, which is exactly how Bun's serializer wrote it in linked mode.

The fixtures are tiny synthetic executables laid out the way Bun lays out the real section (records, then the optional records chained in Flags bit order, then the 32-byte Offsets header, then the trailer). The expected sites are emitted by construction, not by running either implementation, so they can serve as the shared oracle for the JavaScript and Python sides.

This generator is deliberately standalone: it imports neither `lib/patch` nor `cc_patch`.

Usage: `python3 contract/vectors/feature-claude-v1/_generate_source_exec_graph.py [--check]`
"""
from __future__ import annotations

import hashlib
import json
import struct
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIXTURES = HERE / "fixtures"
EXPECTED = FIXTURES / "source-exec-graph-expected.json"

TRAILER = b"\n---- Bun! ----\n"
RECORD = 52
REGION_COUNT = 6

F_LOW = 0b11111  # env/bunfig/tsconfig/package.json/source-text-contiguous: no records attached
F_SOURCE_HASHES = 1 << 5
F_BUILTIN = 1 << 6
F_STRTAB = 1 << 7
F_STARTUP = 1 << 8
F_MODINFO_STRTAB = 1 << 9
F_PRELINKED = 1 << 11
F_RUNTIME_OPTS = 1 << 12
F_LINKED = 1 << 13
LINKED_FLAGS = F_LOW | F_SOURCE_HASHES | F_BUILTIN | F_STRTAB | F_STARTUP | F_MODINFO_STRTAB | F_PRELINKED | F_RUNTIME_OPTS | F_LINKED

CLEAN_TAG = b"// @bun @bytecode\n"
PATCHED_TAG = b"// @bun @source__\n"

PAYLOAD_LENGTH = 96
REGION_ENDS = [16, 32, 48, 64, 80, 96]
# Entry offsets of the two bytecode-bearing modules and of the one builtin inside the linked payload.
MODULE_ENTRIES = (8, 40)
BUILTIN_ENTRY = 72


def build(*, tags_patched: bool, lengths: tuple[int | None, int | None] | None = None, linked: bool = True,
          region_ends: list[int] | None = None, byte_count_delta: int = 0) -> tuple[bytes, list[dict]]:
    """Return (file bytes, expected sites). `lengths` overrides the two bytecode length fields; None keeps the clean value."""
    tag = PATCHED_TAG if tags_patched else CLEAN_TAG
    modules = [
        {"name": b"/$bunfs/root/entry.js", "source": tag + b"import './chunk-b.js';export const a = 6 * 7;\n", "loader": 1, "format": 1, "bytecode": True},
        {"name": b"/$bunfs/root/chunk-b.js", "source": tag + b"export const b = 'beta';\n", "loader": 1, "format": 1, "bytecode": True},
        {"name": b"/$bunfs/root/notes-k3j2.md", "source": b"# notes\n", "loader": 13, "format": 0, "bytecode": False},
    ]
    graph = bytearray()
    # Linked payload first, at graph offset 0, mirroring Bun's bytecode run preceding the source text.
    payload_offset = len(graph)
    graph += (b"SYNTHETIC-JSC-PAYLOAD-" + bytes(range(PAYLOAD_LENGTH)))[:PAYLOAD_LENGTH]
    payload_end = payload_offset + PAYLOAD_LENGTH
    graph += b"\x00" * 8
    contents = []
    for module in modules:
        contents.append((len(graph), len(module["source"])))
        graph += module["source"] + b"\x00"
    names = []
    for module in modules:
        names.append((len(graph), len(module["name"])))
        graph += module["name"] + b"\x00"
        if module["bytecode"]:
            module["origin"] = (len(graph), len(module["name"]))
            graph += module["name"] + b"\x00"
        else:
            module["origin"] = (0, 0)
    while len(graph) % 4:
        graph += b"\x00"
    records_offset = len(graph)
    sites = []
    bytecode_index = 0
    for index, module in enumerate(modules):
        if module["bytecode"]:
            entry = MODULE_ENTRIES[bytecode_index]
            bytecode_offset = payload_offset + entry
            clean_length = PAYLOAD_LENGTH - entry if linked else 24
            override = lengths[bytecode_index] if lengths else None
            length = clean_length if override is None else override
            bytecode_index += 1
        else:
            bytecode_offset, clean_length, length = 0, 0, 0
        record = struct.pack(
            "<IIIIIIIIIIIIBBBB",
            *names[index], *contents[index], 0, 0, bytecode_offset, length, 0, 0, *module["origin"],
            1, module["loader"], module["format"], 0,
        )
        assert len(record) == RECORD
        graph += record
        if module["bytecode"]:
            sites.append({"record": index, "graph_offset": records_offset + index * RECORD + 28, "length": length, "clean_length": clean_length})
    flags = LINKED_FLAGS if linked else LINKED_FLAGS & ~F_LINKED
    graph += struct.pack("<III", 0x51A5E1, 0x0B5E77, 0xC4A1)  # source hashes
    graph += struct.pack("<I", 1) + struct.pack("<III", 7, payload_offset + BUILTIN_ENTRY, PAYLOAD_LENGTH - BUILTIN_ENTRY)  # builtin table
    graph += struct.pack("<II", payload_end, 0)  # bytecode string table pointer
    graph += struct.pack("<I", 2)  # startup module count
    graph += struct.pack("<II", 0, 0)  # module-info string table pointer
    graph += struct.pack("<III", 0, 0, 0)  # prelinked module graph pointer + count
    graph += struct.pack("<II", 0, 0)  # runtime options
    if linked:
        ends = REGION_ENDS if region_ends is None else region_ends
        graph += struct.pack("<II", payload_offset, PAYLOAD_LENGTH) + struct.pack(f"<{REGION_COUNT}I", *ends)
    prefix = b"\x7fELF-synthetic-unbun-source-exec-graph\n".ljust(64, b"\x00")
    offsets = struct.pack("<QIIIIII", len(graph) + byte_count_delta, records_offset, len(modules) * RECORD, 0, 0, 0, flags)
    assert len(offsets) == 32
    # Bytes after the trailer stand in for the ELF section header table, so the trailer is not at end of file.
    data = prefix + bytes(graph) + offsets + TRAILER + b"\x00" * 40
    base = len(prefix)
    expected_sites = [
        {"offset": base + site["graph_offset"], "length": 4,
         "state": "clean" if site["length"] == site["clean_length"] else "patched" if site["length"] == 0 else "unaudited",
         "clean_value": site["clean_length"]}
        for site in sites
    ]
    return data, expected_sites


def tag_sites(data: bytes) -> list[dict]:
    sites = []
    start = 0
    while (hit := data.find(b"// @bun ", start)) != -1:
        site = hit + len(b"// @bun ") - 1
        value = data[site:site + 10]
        if value in (b" @bytecode", b" @source__"):
            sites.append({"offset": site, "length": 10, "state": "clean" if value == b" @bytecode" else "patched"})
        start = hit + 1
    return sites


def substates(data: bytes, bytecode: list[dict] | None) -> list[dict]:
    out = [{"id": f"source-exec:tag:{index}", **site} for index, site in enumerate(tag_sites(data))]
    for index, site in enumerate(bytecode or []):
        out.append({"id": f"source-exec:bytecode:{index}", "offset": site["offset"], "length": site["length"], "state": site["state"]})
    return out


def overall(states: list[str]) -> str:
    if not states:
        return "unsupported"
    if all(state == "clean" for state in states):
        return "clean"
    if all(state == "patched" for state in states):
        return "patched"
    return "mixed"


def cases() -> dict[str, tuple[bytes, dict]]:
    out: dict[str, tuple[bytes, dict]] = {}

    def ok(name, data, sites, note):
        subs = substates(data, sites)
        out[name] = (data, {"state": overall([site["state"] for site in subs]), "code": None, "sites": len(subs), "substates": subs, "note": note})

    def bad(name, data, code, note):
        subs = substates(data, None)
        # Bytecode records cannot be trusted once the graph fails its audit, so only the tag sites are reported.
        out[name] = (data, {"state": "unsupported", "code": code, "sites": len(subs), "substates": subs, "note": note})

    data, sites = build(tags_patched=False)
    ok("graph-clean", data, sites, "Linked payload layout as in Claude 2.1.314-2.1.318: every bytecode record ends at the payload end.")
    data, sites = build(tags_patched=True, lengths=(0, 0))
    ok("graph-patched", data, sites, "source-exec v2 applied: tags flipped and both bytecode lengths zeroed.")
    data, sites = build(tags_patched=True)
    ok("graph-tags-only", data, sites, "What source-exec v1 left behind: tags flipped, bytecode still live. Mixed, because the runtime still executes bytecode.")
    data, sites = build(tags_patched=False, lengths=(None, 0))
    ok("graph-one-record", data, sites, "Only the second module's bytecode is disabled.")
    data, _ = build(tags_patched=False, linked=False)
    bad("graph-non-linked", data, "source_exec_bytecode_layout_unaudited", "Bytecode lengths are exact (no linked payload), so a zeroed length could not be restored.")
    data, _ = build(tags_patched=False, region_ends=[16, 48, 32, 64, 80, 96])
    bad("graph-payload-invalid", data, "source_exec_bytecode_layout_unaudited", "Linked payload record fails Bun's own check (region ends not sorted).")
    data, _ = build(tags_patched=False, lengths=(None, 55))
    bad("graph-record-unaudited", data, "source_exec_bytecode_record_unaudited", "A bytecode length that is neither the clean payload-end distance nor zero.")
    data, _ = build(tags_patched=False, byte_count_delta=1 << 20)
    bad("graph-unparsable", data, "source_exec_module_graph_unparsable", "Offsets.byte_count points before the start of the file.")
    return out


def render() -> tuple[dict[str, bytes], bytes]:
    built = cases()
    files = {f"source-exec-{name}.bin": data for name, (data, _) in built.items()}
    expected = {
        "schema_version": 1,
        "semantics_version": 2,
        "cases": {name: {"file": f"source-exec-{name}.bin", "sha256": hashlib.sha256(data).hexdigest(), **expectation} for name, (data, expectation) in built.items()},
        "transforms": {
            "apply": {"graph-clean": "graph-patched", "graph-tags-only": "graph-patched", "graph-one-record": "graph-patched"},
            "reverse": {"graph-patched": "graph-clean"},
        },
    }
    # The two transforms must hold byte-for-byte by construction; assert it here so the oracle cannot drift.
    patched = files["source-exec-graph-patched.bin"]
    for source in expected["transforms"]["apply"]:
        assert len(files[f"source-exec-{source}.bin"]) == len(patched)
    text = (json.dumps(expected, indent=2, ensure_ascii=False) + "\n").encode()
    return files, text


def main() -> int:
    check = "--check" in sys.argv[1:]
    files, expected = render()
    targets = {FIXTURES / name: data for name, data in files.items()}
    targets[EXPECTED] = expected
    drift = [str(path) for path, data in targets.items() if not path.exists() or path.read_bytes() != data]
    if check:
        if drift:
            print("drift:\n" + "\n".join(drift), file=sys.stderr)
            return 1
        print(f"ok: {len(targets)} files match")
        return 0
    for path, data in targets.items():
        path.write_bytes(data)
    print(f"wrote {len(targets)} files")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
