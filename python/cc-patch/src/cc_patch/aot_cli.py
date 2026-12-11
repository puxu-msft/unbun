"""`ccpatch aot <status|unlock|lock|embed|restore>` — Bun AOT（BUNAOT01 v5）双模式命令。"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from pathlib import Path

from cc_patch.aot_embed import embed_preload_elf
from cc_patch.aot_preload import apply_aot_unlock, detect_aot_preload, reverse_aot_unlock
from cc_patch.binaries import detect_binaries
from cc_patch.probe import extract_version
from cc_patch.store import StoreV1, resolve_store_root


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[4]


def _resolve_preload(spec: str) -> tuple[Path, bytes]:
    if spec == "agent-model":
        candidate = _repo_root() / "lib" / "patch" / "preloads" / "agent-model.js"
    else:
        candidate = Path(spec).expanduser().resolve()
    if not candidate.is_file():
        raise ValueError(f"preload script not found: {candidate}")
    return candidate, candidate.read_bytes()


def _resolve_binary(binary_arg: str | None) -> Path:
    if binary_arg:
        return Path(binary_arg).resolve()
    detected = detect_binaries()
    if not detected:
        raise ValueError("Could not auto-detect a Claude Code binary. Use --binary <path> to specify.")
    return detected[0].resolve()


def _aot_backup_path(canonical: Path, version: str) -> tuple[Path, Path]:
    store_root = resolve_store_root()
    store = StoreV1(store_root)
    identity = store.identity_for(canonical)
    backups_dir = store_root / "aot-backups"
    safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", canonical.name)
    return backups_dir, backups_dir / f"{identity.path_key}__{safe_name}__{version}.orig"


def _atomic_write_binary(dest: Path, data: bytes, mode: int) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.parent / f".ccpatch-aot-{os.getpid()}-{id(data)}.tmp"
    tmp.write_bytes(data)
    os.chmod(tmp, mode)
    os.replace(tmp, dest)


def _ensure_pristine_backup(canonical: Path, current: bytes, version: str | None, status: dict, mode: int) -> Path:
    if not version:
        raise RuntimeError("cannot create AOT backup without embedded version")
    backups_dir, backup_path = _aot_backup_path(canonical, version)
    if backup_path.exists():
        return backup_path
    if status["state"] != "clean" or status["embedded"]["active"]:
        raise RuntimeError("cannot establish a pristine AOT backup from an already-modified binary; pass --out or restore first")
    backups_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    _atomic_write_binary(backup_path, current, mode)
    if hashlib.sha256(backup_path.read_bytes()).hexdigest() != hashlib.sha256(current).hexdigest():
        raise RuntimeError("AOT backup verification failed; refusing to modify target binary")
    return backup_path


def run_aot_command(args) -> int:
    try:
        canonical = _resolve_binary(getattr(args, "binary", None))
        raw = canonical.read_bytes()
        mode = canonical.stat().st_mode & 0o777
        version = extract_version(raw)
        status = detect_aot_preload(raw)
        sub = args.aot_command
        json_mode = bool(getattr(args, "json", False))

        if sub == "status":
            backup = _aot_backup_path(canonical, version)[1] if version else None
            payload = {
                "schema_version": 1,
                "path": str(canonical),
                "version": version,
                "format_version": status["format_version"],
                "mode1_unlock": {
                    "state": status["state"],
                    "code": status["code"],
                    "sites": status["sites"],
                    "substates": status["substates"],
                },
                "mode2_embedded": status["embedded"],
                "has_backup": bool(backup and backup.exists()),
            }
            if json_mode:
                print(json.dumps(payload, indent=2))
            else:
                emb = f"embedded({status['embedded']['module']['length']}B)" if status["embedded"]["active"] else "none"
                print(f"{canonical} {version or '?'} aot-v{status['format_version'] or '?'} unlock={status['state']} embed={emb}")
            return 0

        if sub == "restore":
            if not version:
                raise RuntimeError("aot restore: cannot determine embedded version")
            _, backup_path = _aot_backup_path(canonical, version)
            if not backup_path.exists():
                raise RuntimeError(f"aot restore: no backup found at {backup_path}")
            backup_bytes = backup_path.read_bytes()
            backup_version = extract_version(backup_bytes)
            if backup_version != version:
                raise RuntimeError(f"aot restore: backup version {backup_version} does not match target version {version}")
            _atomic_write_binary(canonical, backup_bytes, mode)
            payload = {
                "action": "aot-restore",
                "path": str(canonical),
                "version": version,
                "backup": str(backup_path),
                "sha256": hashlib.sha256(backup_bytes).hexdigest(),
            }
            print(json.dumps(payload, indent=2) if json_mode else f"Restored {canonical} ({version}) from {backup_path}")
            return 0

        out_arg = getattr(args, "out", None)
        in_place = bool(getattr(args, "in_place", False))
        if out_arg and in_place:
            raise ValueError(f"aot {sub}: --out and --in-place are mutually exclusive")
        if not out_arg and not in_place:
            raise ValueError(f"aot {sub} requires either --out <path> or --in-place")
        dest = canonical if in_place else Path(out_arg).resolve()

        if sub in ("unlock", "lock"):
            buf = bytearray(raw)
            edits = apply_aot_unlock(buf) if sub == "unlock" else reverse_aot_unlock(buf)
            backup = _ensure_pristine_backup(canonical, raw, version, status, mode) if (in_place and sub == "unlock") else None
            _atomic_write_binary(dest, bytes(buf), mode)
            after = detect_aot_preload(buf)
            payload = {
                "action": f"aot-{sub}",
                "path": str(dest),
                "version": version,
                "edits": edits,
                "state": after["state"],
                "backup": None if backup is None else str(backup),
            }
            print(json.dumps(payload, indent=2) if json_mode else f"{'Unlocked' if sub == 'unlock' else 'Locked'} {dest} ({edits} edits, state={after['state']})")
            return 0

        preload_path, preload_source = _resolve_preload(args.preload)
        patched, delta = embed_preload_elf(raw, preload_source)
        backup = _ensure_pristine_backup(canonical, raw, version, status, mode) if in_place else None
        _atomic_write_binary(dest, patched, mode)
        payload = {
            "action": "aot-embed",
            "path": str(dest),
            "version": version,
            "preload_source": str(preload_path),
            "preload_bytes": len(preload_source),
            "delta_bytes": delta,
            "backup": None if backup is None else str(backup),
        }
        print(json.dumps(payload, indent=2) if json_mode else f"Embedded {preload_path} ({len(preload_source)}B) into {dest} (+{delta}B)")
        return 0
    except Exception as error:
        print(error, file=sys.stderr)
        return 1
