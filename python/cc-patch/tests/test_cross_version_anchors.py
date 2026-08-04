import mmap
import re
from pathlib import Path

import pytest

from cc_patch import features


VERSIONS_DIR = Path("/home/xp/.local/share/claude/versions")
VERSION_NAME = re.compile(r"\d+(?:\.\d+)+")


def installed_versions() -> list[Path]:
    if not VERSIONS_DIR.is_dir():
        return []
    return sorted(
        (
            path
            for path in VERSIONS_DIR.iterdir()
            if path.is_file() and VERSION_NAME.fullmatch(path.name)
        ),
        key=lambda path: tuple(int(part) for part in path.name.split(".")),
    )


def test_all_installed_versions_have_nonempty_supported_feature_sites():
    versions = installed_versions()
    if len(versions) < 2:
        pytest.skip(
            f"CROSS-VERSION COVERAGE WARNING: need at least 2 installed Claude versions, found {len(versions)}"
        )

    rows: list[tuple[str, str, str, int]] = []
    for binary in versions:
        with binary.open("rb") as handle:
            with mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as view:
                for name, feature in features.REGISTRY.items():
                    status = feature.detect(bytes(view))
                    rows.append((binary.name, name, status.state, status.sites))

    table = "\n".join(
        ["version | feature | state | sites", "--- | --- | --- | ---"]
        + [f"{version} | {feature} | {state} | {sites}" for version, feature, state, sites in rows]
    )
    assert all(state != "unsupported" and sites > 0 for _version, _feature, state, sites in rows), table
