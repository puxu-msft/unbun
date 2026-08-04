"""Feature roster identity shared with the JavaScript implementation.

The digest deliberately sits on a separate axis from ``feature_contract``: the contract names the store protocol shape, while this module identifies the exact feature roster and its behavior-bearing metadata.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping, Sequence
from typing import Any


FeatureDescription = dict[str, Any]
FeatureSet = dict[str, Any]


def canonicalize(value: Any) -> str:
    """Return RFC 8785 bytes as text for the feature-set data subset.

    The feature-set schema is intentionally limited to ASCII object keys, integers, booleans, strings, arrays, objects, and null. Within that subset, ``json.dumps(..., separators=(",", ":"), sort_keys=True, ensure_ascii=False)`` is byte-for-byte equivalent to JSON Canonicalization Scheme (JCS). This equivalence must not be generalized to floats or object keys outside the restricted schema: full RFC 8785 uses ECMAScript number rendering and UTF-16 code-unit key ordering.
    """

    def validate(item: Any) -> None:
        if item is None or isinstance(item, (str, bool)):
            return
        if isinstance(item, int):
            return
        if isinstance(item, float):
            raise TypeError("feature-set digest supports integers, not floating-point numbers")
        if isinstance(item, list):
            for member in item:
                validate(member)
            return
        if isinstance(item, dict):
            for key, member in item.items():
                if not isinstance(key, str) or not key.isascii():
                    raise TypeError("feature-set digest object keys must be ASCII strings")
                validate(member)
            return
        raise TypeError(f"feature-set digest cannot encode {type(item).__name__}")

    validate(value)
    return json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
        allow_nan=False,
    )


def _topological_names(registry: Mapping[str, Any]) -> list[str]:
    ordered: list[str] = []
    emitted: set[str] = set()
    features = list(registry.values())
    while len(ordered) < len(features):
        next_feature = next(
            (
                feature
                for feature in features
                if feature.name not in emitted
                and all(dependency in emitted for dependency in feature.requires)
            ),
            None,
        )
        if next_feature is None:
            unresolved = [feature.name for feature in features if feature.name not in emitted]
            raise ValueError(f"feature dependency cycle: {', '.join(unresolved)}")
        emitted.add(next_feature.name)
        ordered.append(next_feature.name)
    return ordered


def _site_description(site: Any) -> dict[str, Any]:
    if isinstance(site, Mapping):
        kind = site["kind"]
        essential = site["essential"]
    else:
        kind = site.kind
        essential = site.essential
    return {"kind": kind, "essential": essential is True}


def describe_feature(
    feature: Any,
    replay_rank: int,
    sites: Sequence[Any] | None,
) -> FeatureDescription:
    return {
        "name": feature.name,
        "semantics_version": getattr(feature, "semantics_version", 1),
        "requires": sorted(feature.requires),
        "replay_rank": replay_rank,
        "reversible": feature.reversible,
        "sites": None if sites is None else [_site_description(site) for site in sites],
    }


def describe_registry(
    registry: Mapping[str, Any],
    site_tables: Mapping[str, Sequence[Any]] | None = None,
) -> list[FeatureDescription]:
    sites_by_name = {} if site_tables is None else site_tables
    replay_order = _topological_names(registry)
    described = [
        describe_feature(
            feature,
            replay_order.index(feature.name),
            sites_by_name.get(feature.name, getattr(feature, "sites", None)),
        )
        for feature in registry.values()
    ]
    return sorted(described, key=lambda feature: feature["name"])


def feature_set_digest(
    registry: Mapping[str, Any],
    site_tables: Mapping[str, Sequence[Any]] | None = None,
) -> str:
    payload = canonicalize(describe_registry(registry, site_tables)).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def feature_set(
    registry: Mapping[str, Any],
    site_tables: Mapping[str, Sequence[Any]] | None = None,
) -> FeatureSet:
    features = describe_registry(registry, site_tables)
    return {
        "digest": hashlib.sha256(canonicalize(features).encode("utf-8")).hexdigest(),
        "features": features,
    }


class FeatureSetMismatchError(RuntimeError):
    code = "feature_set_mismatch"
    exit_code = 1

    def __init__(self, *, expected: FeatureSet, observed: FeatureSet):
        expected_features = {
            feature["name"]: feature for feature in expected["features"]
        }
        observed_features = {
            feature["name"]: feature
            for feature in observed.get("features", [])
            if isinstance(feature, dict) and isinstance(feature.get("name"), str)
        }
        added = sorted(set(expected_features) - set(observed_features))
        removed = sorted(set(observed_features) - set(expected_features))
        changed = sorted(
            name
            for name in set(expected_features) & set(observed_features)
            if canonicalize(expected_features[name]) != canonicalize(observed_features[name])
        )
        differences = [
            f"this build adds {', '.join(added)}" if added else None,
            f"this build no longer has {', '.join(removed)}" if removed else None,
            f"byte semantics changed for {', '.join(changed)}" if changed else None,
        ]
        detail = "; ".join(item for item in differences if item) or (
            "the rosters differ in a field that is part of the digest"
        )
        self.details = {
            "expected": expected["digest"],
            "observed": observed.get("digest", "absent"),
            "added": added,
            "removed": removed,
            "changed": changed,
        }
        super().__init__(
            "feature_set_mismatch: the stored asset was written for a different "
            f"feature roster ({detail}). Stored digest {self.details['observed']}, "
            f"this build {self.details['expected']}. Roster changes do not migrate "
            "assets: rebuild the baseline from a clean target binary. The channels "
            "feature is irreversible; if the target already carries channels and "
            "has no matching baseline, install a clean binary first."
        )


def assert_feature_set(
    registry: Mapping[str, Any],
    stored_feature_set: Any,
    site_tables: Mapping[str, Sequence[Any]] | None = None,
) -> FeatureSet:
    expected = feature_set(registry, site_tables)
    if not isinstance(stored_feature_set, dict):
        raise FeatureSetMismatchError(
            expected=expected,
            observed={"digest": "absent", "features": []},
        )
    if stored_feature_set.get("digest") != expected["digest"]:
        observed = {
            "digest": stored_feature_set.get("digest", "absent"),
            "features": stored_feature_set.get("features", []),
        }
        raise FeatureSetMismatchError(expected=expected, observed=observed)
    return expected
