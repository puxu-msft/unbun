from __future__ import annotations

import json
import subprocess
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[3]
RUNNER = REPO_ROOT / "test/contract/python-vector-runner.py"


def run_vector(tmp_path: Path, document: dict) -> subprocess.CompletedProcess[str]:
    vector = tmp_path / "vector.json"
    vector.write_text(json.dumps(document), encoding="utf-8")
    return subprocess.run(
        ["python3", str(RUNNER)],
        input=f"{vector}\n",
        text=True,
        capture_output=True,
        cwd=REPO_ROOT,
        check=False,
    )


def test_dependency_vectors_use_the_frozen_graph_carried_by_the_document(tmp_path):
    result = run_vector(
        tmp_path,
        {
            "registry_order": ["base", "extra"],
            "requires": {"base": [], "extra": ["base"]},
            "requests": [["extra"]],
        },
    )

    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["request_sets"] == [
        {"request_set": ["extra"], "closed_set": ["base", "extra"]}
    ]


def test_dependency_vectors_reject_an_incomplete_frozen_graph(tmp_path):
    result = run_vector(
        tmp_path,
        {
            "registry_order": ["base", "extra"],
            "requires": {"base": []},
            "requests": [["extra"]],
        },
    )

    assert result.returncode == 1
    assert result.stdout == ""
    assert "contract graph names must be unique and complete" in result.stderr
