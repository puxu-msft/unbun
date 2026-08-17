import json
from pathlib import Path

import pytest

from cc_patch import features
from cc_patch.features import channels
from tests.conftest import DECISION_JS, make_bundle


GOLDEN_DIR = Path(__file__).with_name("golden")
REPO_ROOT = Path(__file__).resolve().parents[3]
VECTOR_DIR = REPO_ROOT / "contract/vectors/feature-claude-v1/fixtures"
CHANNEL_INPUT = json.loads((VECTOR_DIR / "channels-input.json").read_text(encoding="utf-8"))
CHANNEL_EXPECTED = json.loads((VECTOR_DIR / "channels-expected.json").read_text(encoding="utf-8"))
CLEAN_GOLDEN = GOLDEN_DIR / "synthetic-2.1.175-clean.bin"
ALL_PATCHED_GOLDEN = GOLDEN_DIR / "synthetic-2.1.175-all-patched.bin"


def vector_bundle(decision: str, *, patched_support: bool = False) -> bytearray:
    suffix = (
        CHANNEL_INPUT["support"]["essential_patched" if patched_support else "essential_clean"]
        + ";"
        + CHANNEL_INPUT["support"]["permissions_patched" if patched_support else "permissions_clean"]
        + ";"
        + CHANNEL_INPUT["support"]["cap_strip_patched" if patched_support else "cap_strip_clean"]
    )
    return bytearray(f"{decision};{suffix}".encode("latin-1"))


def test_registered_as_irreversible_source_exec_dependent_feature():
    feature = features.REGISTRY["channels"]
    assert feature is channels.FEATURE
    assert feature.requires == ["source-exec"]
    assert feature.reversible is False
    assert not hasattr(feature, "reverse")
    assert not any(name.startswith(("reverse", "revert")) for name in dir(channels))


def test_apply_matches_frozen_golden_channels_regions():
    clean = CLEAN_GOLDEN.read_bytes()
    expected = ALL_PATCHED_GOLDEN.read_bytes()
    actual = bytearray(clean)

    assert channels.FEATURE.apply(actual) == 4
    ranges = []
    ranges.extend(
        (start + 1, end) for start, end, _capability_end in channels.locate_decision_bodies(clean)
    )
    for sites, width in (
        (channels.locate_feature_flag_sites(clean), 1),
        (channels.locate_permissions_flag_sites(clean), 1),
        (channels.locate_capability_strip_sites(clean), 2),
    ):
        ranges.extend((site, site + width) for site in sites)
    assert len(ranges) == 4
    for start, end in ranges:
        assert actual[start:end] == expected[start:end]


def test_locator_functions_find_expected_sites():
    data = bytes(make_bundle())
    bodies = channels.locate_decision_bodies(data)

    assert len(channels.locate_feature_flag_sites(data)) == 1
    assert len(channels.locate_permissions_flag_sites(data)) == 1
    assert len(channels.locate_capability_strip_sites(data)) == 1
    assert len(bodies) == 1
    body_start, body_end, capability_end = bodies[0]
    assert body_start < capability_end < body_end
    text = data.decode("latin-1")
    marker = text.index(channels.FEATURE_MESSAGE)
    cap = text.rfind(channels.CAPABILITY_MARKER, 0, marker)
    reg = text.index(channels.REGISTER_RETURN, marker)
    assert channels.find_smallest_enclosing_block(text, marker, cap, reg) == (body_start, body_end)
    assert channels.find_capability_check_end(text, body_start, body_end, cap) == capability_end


def test_locate_patched_body_requires_skip_return_guard():
    data = make_bundle()
    channels.FEATURE.apply(data)
    assert len(channels.locate_patched_decision_bodies(bytes(data))) == 1

    broken = bytes(data).replace(b'return{action:"skip"', b'return{action:"stop"', 1)
    assert channels.locate_patched_decision_bodies(broken) == []
    status = channels.FEATURE.detect(broken)
    assert status.state == "unsupported"
    assert status.detail_codes == (channels.DECISION_MISSING_CODE,)


def test_locates_capability_strip_through_era_disjunct_added_in_2_1_222():
    """2.1.222 起 cap-strip 条件多了第三个析取项，尾部从 `)))delete` 变成 `))delete`，闭合位置也越过了原来的 80 字节窗口。

    写死括号数与固定窗口的旧守卫因此在每个真机 build 上静默失配：站点判为 absent，detect 仍报 clean，apply 少打一处却报成功。这条用真机形态锁住该变体。
    """
    era_clean = CHANNEL_INPUT["support"]["cap_strip_era_clean"]
    # 鉴别力正控：先证明夹具真的是新形态，否则这条会退化成又一次旧形态断言。
    assert 'protocolEra==="modern"))delete' in era_clean
    assert ")))delete" not in era_clean

    data = bytearray(era_clean.encode("latin-1"))
    sites = channels.locate_capability_strip_sites(data)
    assert len(sites) == 1
    # 翻转点必须落在第一个析取分隔符上，而不是 era 子句里的那个 `&&`。
    assert bytes(data[sites[0] : sites[0] + 3]) == b"||!"

    data[sites[0] : sites[0] + 2] = channels.AMP_PAIR
    assert data.decode("latin-1") == CHANNEL_INPUT["support"]["cap_strip_era_patched"]
    assert channels.locate_capability_strip_sites(data) == sites


@pytest.mark.parametrize(
    ("label", "support"),
    [
        ("era-first", '["claude/channel"]&&(!a()||check()&&!era()))delete x["claude/channel"]'),
        ("string-decoy", '["claude/channel"]&&("decoy||!"&&x||!b()))delete x["claude/channel"]'),
        ("over-limit", '["claude/channel"]&&(!a()||!b()&&' + "true&&" * 800 + 'true))delete x["claude/channel"]'),
    ],
)
def test_refuses_capability_strip_outside_the_audited_grammar(label, support):
    """翻转点若靠自由文本搜索，这三类合法输入会让它选错字节或静默失效。

    锚点在而条件读不懂时必须响亮 unsupported，不能退化成 optional absent——后者会让 apply 照常宣告 patched。
    """
    data = bytearray(
        f"{CHANNEL_INPUT['decision_clean']};{CHANNEL_INPUT['support']['essential_clean']};{support}".encode("latin-1")
    )
    # 鉴别力正控：锚点必须真的在，否则这条退化成「没有锚点」而不是「锚点在但读不懂」。
    assert channels.CAP_STRIP_ANCHOR in bytes(data), label
    assert channels.count_unparsable_capability_strips(data) == 1, label
    status = channels.FEATURE.detect(bytes(data))
    assert status.state == "unsupported", label
    assert channels.CAP_STRIP_UNPARSABLE_CODE in status.detail_codes, label
    with pytest.raises(ValueError, match=channels.CAP_STRIP_UNPARSABLE_CODE):
        channels.FEATURE.apply(data)


def test_supports_helper_capability_and_preserves_era_gate():
    clean = vector_bundle(CHANNEL_INPUT["helper_era_clean"])
    status = channels.FEATURE.detect(bytes(clean))
    assert status.state == CHANNEL_EXPECTED["helper_era_clean"]["state"]
    assert status.sites == CHANNEL_EXPECTED["helper_era_clean"]["sites"]

    edits = channels.FEATURE.apply(clean)
    assert edits == 4
    assert clean == vector_bundle(CHANNEL_INPUT["helper_era_patched"], patched_support=True)
    text = bytes(clean).decode("latin-1")
    for kind in CHANNEL_EXPECTED["helper_era_patched"]["preserved_kinds"]:
        assert f'kind:"{kind}"' in text
    for kind in CHANNEL_EXPECTED["helper_era_patched"]["removed_kinds"]:
        assert f'kind:"{kind}"' not in text
    patched = channels.FEATURE.detect(bytes(clean))
    assert patched.state == CHANNEL_EXPECTED["helper_era_patched"]["state"]
    assert patched.sites == CHANNEL_EXPECTED["helper_era_patched"]["sites"]


def test_rejects_helper_capability_without_era_gate():
    data = vector_bundle(CHANNEL_INPUT["helper_without_era"])
    status = channels.FEATURE.detect(bytes(data))
    assert status.state == CHANNEL_EXPECTED["helper_without_era"]["state"]
    assert status.detail_codes == (CHANNEL_EXPECTED["helper_without_era"]["code"],)
    with pytest.raises(ValueError, match="decision"):
        channels.FEATURE.apply(data)


def test_site_classifiers_cover_clean_patched_and_mixed():
    clean = b"a1b1"
    patched = b"a0b0"
    mixed = b"a1b0"
    sites = [1, 3]

    assert channels._classify_sites(clean, sites, channels.BYTE_TRUE, channels.BYTE_FALSE) == "clean"
    assert channels._classify_sites(patched, sites, channels.BYTE_TRUE, channels.BYTE_FALSE) == "patched"
    assert channels._classify_sites(mixed, sites, channels.BYTE_TRUE, channels.BYTE_FALSE) == "mixed"

    clean_strip = b"x||x||"
    patched_strip = b"x&&x&&"
    mixed_strip = b"x||x&&"
    assert channels._classify_capability_strip(clean_strip, [1, 4])[0] == "clean"
    assert channels._classify_capability_strip(patched_strip, [1, 4])[0] == "patched"
    assert channels._classify_capability_strip(mixed_strip, [1, 4])[0] == "mixed"


def test_detect_clean_patched_mixed_and_unsupported_with_details():
    clean = bytes(make_bundle())
    patched = make_bundle()
    channels.FEATURE.apply(patched)
    mixed = bytearray(patched)
    mixed[channels.locate_feature_flag_sites(mixed)[0]] = channels.BYTE_TRUE

    clean_status = channels.FEATURE.detect(clean)
    patched_status = channels.FEATURE.detect(bytes(patched))
    mixed_status = channels.FEATURE.detect(bytes(mixed))

    assert clean_status.state == "clean"
    assert patched_status.state == "patched"
    assert mixed_status.state == "mixed"
    assert channels.FEATURE.detect(b"no channel decision").state == "unsupported"
    details = "\n".join(patched_status.details)
    for label in ("decision", "feature flag", "permissions flag", "capability-strip"):
        assert label in details


def test_apply_is_length_preserving_collapses_gates_and_flips_support_sites():
    data = make_bundle()
    original_len = len(data)

    edits = channels.FEATURE.apply(data)
    text = data.decode("latin-1")

    assert edits == 4
    assert len(data) == original_len
    assert 'kind:"provider"' not in text
    assert 'kind:"allowlist"' not in text
    assert channels.FEATURE_MESSAGE not in text
    assert channels.CAPABILITY_MARKER in text
    assert channels.REGISTER_RETURN in text
    assert all(data[site] == channels.BYTE_FALSE for site in channels.locate_feature_flag_sites(data))
    assert all(data[site] == channels.BYTE_FALSE for site in channels.locate_permissions_flag_sites(data))
    assert "(!oYH()&&!b$q(" in text
    assert 'delete i6["claude/channel"]' in text
    assert "// @bun @bytecode" in text
    assert channels.FEATURE.detect(bytes(data)).state == "patched"


def test_apply_is_idempotent():
    data = make_bundle()
    channels.FEATURE.apply(data)
    snapshot = bytes(data)

    assert channels.FEATURE.apply(data) == 0
    assert bytes(data) == snapshot


def test_apply_unsupported_raises():
    with pytest.raises(ValueError, match="decision"):
        channels.FEATURE.apply(bytearray(b"nothing to patch"))


def test_apply_rejects_missing_essential_feature_flag():
    data = make_bundle()
    data = bytearray(bytes(data).replace(channels.FEATURE_FLAG_PREFIX, b"other_feature!!", 1))

    with pytest.raises(ValueError, match="tengu_harbor default"):
        channels.FEATURE.apply(data)


def test_probe_window_clean_and_patched():
    clean = bytes(make_bundle())
    patched = make_bundle()
    channels.FEATURE.apply(patched)

    for data, expected in ((clean, "clean"), (bytes(patched), "patched")):
        padded = b"x" * 20_000 + data + b"y" * 20_000
        bounds = channels.FEATURE.probe_window(padded)
        assert bounds is not None
        lo, hi = bounds
        assert channels.FEATURE.detect(padded[lo:hi]).state == expected


def test_probe_window_ignores_head_decoy_register():
    decoy = channels.REGISTER_RETURN_BYTES
    gap = b"x" * (channels.DECISION_WINDOW * 2)
    data = decoy + gap + bytes(make_bundle())

    lo, hi = channels.FEATURE.probe_window(data)
    assert channels.FEATURE.detect(data[lo:hi]).state == "clean"


def test_probe_window_skips_one_or_multiple_trailing_decoys():
    decoy = channels.REGISTER_RETURN_BYTES
    gap = b"x" * (channels.DECISION_WINDOW * 2)
    for suffix in (gap + decoy, gap + decoy + gap + decoy + gap + decoy):
        data = bytes(make_bundle()) + suffix
        lo, hi = channels.FEATURE.probe_window(data)
        assert channels.FEATURE.detect(data[lo:hi]).state == "clean"


def test_probe_window_returns_none_without_register():
    assert channels.FEATURE.probe_window(b"no decision function") is None
