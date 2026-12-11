#!/usr/bin/env python3
"""Runtime oracle: does a source edit take effect in a temporary Claude copy, with and without source-exec?

Each variant is a temporary copy of the target binary with two equal-length source edits: the `--version` suffix in the entry module and the `--help` description in a code-split chunk. The copies run inside the bubblewrap barrier from `exp/session-gc-runtime/sandbox.py`; the real binary is only read.

Variants:

- `edit-only`: source edits, bytecode untouched.
- `edit+tags`: source edits plus every `// @bun @bytecode` flipped to `@source__` (source-exec semantics v1).
- `edit+apply`: source edits plus the repository's own Python source-exec apply (semantics v2: record lengths zeroed).

Usage: UNBUN_CC_ALLOW_BINARY_EXECUTION=1 python3 -I exp/source-exec-runtime/run_oracle.py <claude-binary> [<tmproot under /tmp>]
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "exp" / "session-gc-runtime"))
sys.path.insert(0, str(REPO / "python" / "cc-patch" / "src"))

import sandbox  # noqa: E402
from cc_patch.features import source_exec  # noqa: E402

# Product-specific, version-specific anchors (audited on Claude 2.1.318). The entry anchor is the `--version` template; the chunk anchor is matched by its last occurrence because the same text also lives in the bytecode payload's constant pool, and editing that copy proves the opposite direction.
ENTRY_ANCHOR = (b"} (Claude Code)${", b"} (Claude Cxde)${")
CHUNK_ANCHOR = (b"Claude Code - starts an interactive session", b"Claude Code - STARTS AN INTERACTIVE SESSION")


def edited(original: bytes) -> bytearray:
    data = bytearray(original)
    for (old, new), last in ((ENTRY_ANCHOR, False), (CHUNK_ANCHOR, True)):
        offset = data.rfind(old) if last else data.find(old)
        if offset == -1:
            raise SystemExit(f"anchor not found: {old!r}; re-audit the anchors for this build")
        data[offset:offset + len(old)] = new
    return data


def variants(original: bytes) -> dict[str, bytearray]:
    base = edited(original)
    tags = bytearray(base).replace(b"// @bun @bytecode", b"// @bun @source__")
    applied = bytearray(base)
    source_exec.FEATURE.apply(applied)
    if source_exec.FEATURE.detect(bytes(applied)).state != "patched":
        raise SystemExit("source-exec apply did not reach the patched state")
    return {"edit-only": base, "edit+tags": tags, "edit+apply": applied}


def observe(binary: Path, root: Path) -> dict:
    env = {"HOME": str(root / "home"), "DISABLE_AUTOUPDATER": "1"}
    version = sandbox.run([str(binary), "--version"], tmproot=root, env=env, timeout=120)
    help_ = sandbox.run([str(binary), "--help"], tmproot=root, env=env, timeout=120)
    return {
        "version_rc": version.returncode,
        "entry_original_visible": "(Claude Code)" in version.stdout,
        "entry_edit_visible": "(Claude Cxde)" in version.stdout,
        "help_rc": help_.returncode,
        "chunk_original_visible": CHUNK_ANCHOR[0].decode("latin-1") in help_.stdout,
        "chunk_edit_visible": CHUNK_ANCHOR[1].decode("latin-1") in help_.stdout,
        "stderr": (version.stderr + help_.stderr).strip()[:400],
    }


def main() -> int:
    if os.environ.get("UNBUN_CC_ALLOW_BINARY_EXECUTION") != "1":
        print("refusing to execute a Claude binary without UNBUN_CC_ALLOW_BINARY_EXECUTION=1", file=sys.stderr)
        return 2
    source = Path(sys.argv[1])
    root = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(tempfile.mkdtemp(prefix="unbun-source-exec-runtime-", dir="/tmp"))
    root.mkdir(parents=True, exist_ok=True)
    (root / "home").mkdir(exist_ok=True)
    results = {}
    for name, data in variants(source.read_bytes()).items():
        binary = root / f"claude-{name}"
        binary.write_bytes(data)
        binary.chmod(0o755)
        try:
            results[name] = observe(binary, root)
        finally:
            binary.unlink()
    print(json.dumps({"binary": str(source), "results": results}, indent=2))
    expected = {"edit-only": False, "edit+tags": False, "edit+apply": True}
    ok = all(
        results[name]["version_rc"] == 0
        and results[name]["help_rc"] == 0
        and results[name]["entry_edit_visible"] is visible
        and results[name]["chunk_edit_visible"] is visible
        and results[name]["entry_original_visible"] is (not visible)
        and results[name]["chunk_original_visible"] is (not visible)
        for name, visible in expected.items()
    )
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
