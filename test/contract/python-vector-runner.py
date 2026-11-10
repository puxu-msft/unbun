from __future__ import annotations

import json
from pathlib import Path
import sys
from typing import Any


# This is the frozen claude-v1 contract graph, not the production registry. Do not derive it from cc_patch.features: doing so turns this independent oracle into a reflection of the implementation it is intended to check.
CLAUDE_V1_GRAPH = {
    "order": ("source-exec", "agent-model", "channels"),
    "requires": {
        "source-exec": (),
        "agent-model": ("source-exec",),
        "channels": ("source-exec",),
    },
}


def contract_graph(document: dict[str, Any]) -> dict[str, Any]:
    order = document.get("registry_order")
    requires = document.get("requires")
    if not isinstance(order, list) or not isinstance(requires, dict):
        raise TypeError("contract graph requires registry_order and requires")
    if len(set(order)) != len(order) or set(requires) != set(order):
        raise ValueError("contract graph names must be unique and complete")
    for name in order:
        dependencies = requires[name]
        if not isinstance(name, str) or not isinstance(dependencies, list):
            raise TypeError(f"requires.{name} must be an array")
    return {"order": order, "requires": requires}


def close_request(request_set: Any, graph: dict[str, Any]) -> list[str]:
    if not isinstance(request_set, list):
        raise TypeError("request_set must be an array")
    selected: set[str] = set()

    def add(feature: Any) -> None:
        if not isinstance(feature, str) or feature not in graph["order"]:
            raise ValueError(f"unknown feature: {feature}")
        if feature in selected:
            return
        for dependency in graph["requires"][feature]:
            add(dependency)
        selected.add(feature)

    for feature in request_set:
        add(feature)
    return [feature for feature in graph["order"] if feature in selected]


def request_sets(requests: Any, graph: dict[str, Any]) -> list[dict[str, Any]]:
    if not isinstance(requests, list):
        raise TypeError("requests must be an array")
    return [
        {"request_set": request_set, "closed_set": close_request(request_set, graph)}
        for request_set in requests
    ]


def evaluate_vector(document: Any) -> dict[str, Any]:
    if not isinstance(document, dict):
        raise TypeError("vector root must be an object")
    common = {
        "feature_contract": "claude-v1",
        "implementation": "python",
        "runner_role": "read-only-contract",
    }
    if isinstance(document.get("requests"), list) and isinstance(
        document.get("registry_order"), list
    ):
        return {
            **common,
            "kind": "dependency-closure",
            "request_sets": request_sets(document["requests"], contract_graph(document)),
        }
    if document.get("algorithm") == "claude-v1-exact-replay" and isinstance(
        document.get("targets"), list
    ):
        return {
            **common,
            "kind": "lineage-targets",
            "algorithm": document["algorithm"],
            "baseline": document.get("baseline"),
            "cases": document.get("cases"),
            "targets": request_sets(document["targets"], CLAUDE_V1_GRAPH),
        }
    return {**common, "kind": "contract-vector", "document": document}


def main() -> int:
    vector_path = sys.stdin.read().strip()
    if not vector_path:
        raise ValueError("stdin must contain a vector path")
    with Path(vector_path).open("r", encoding="utf-8") as stream:
        document = json.load(stream)
    result = evaluate_vector(document)
    sys.stdout.write(
        json.dumps(result, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        + "\n"
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        sys.stderr.write(f"python-vector-runner: {error}\n")
        raise SystemExit(1)