from pathlib import Path

from cc_patch import features
from cc_patch.features import agent_model, channels, source_exec
from tests.conftest import make_bundle


GOLDEN_DIR = Path(__file__).with_name("golden")
GOLDEN_VERSION = "2.1.175"
# 历史 2.1.175 那对**冻结不动**，它是从退役实现逐字节核对迁入的证据。跨 feature apply 的
# oracle 改用五 feature 的 claude-v2 对：它是 v1 clean 字节的严格超集（前 1031 字节逐字节
# 相同），差异恰好是追加的四段新站点。
#
# 这里读的是 `tests/golden/` 下的私有副本而不是 `contract/golden/claude-v2/` 源。副本不是疏漏：
# `test_contract_consumption.py::test_shared_golden_sha256sums_are_verified_and_private_copies_match`
# 遍历 `SHA256SUMS` 的每一行，要求每个 shared golden 都有逐字节相同的私有副本，任一侧单独变动
# 都会失败。改 contract 侧 golden 时必须同步 `cp` 过来。
HISTORICAL_CLEAN_GOLDEN = GOLDEN_DIR / f"synthetic-{GOLDEN_VERSION}-clean.bin"
HISTORICAL_ALL_PATCHED_GOLDEN = GOLDEN_DIR / f"synthetic-{GOLDEN_VERSION}-all-patched.bin"
CLEAN_GOLDEN = GOLDEN_DIR / "synthetic-clean.bin"
ALL_PATCHED_GOLDEN = GOLDEN_DIR / "synthetic-all-patched.bin"


def test_cross_feature_apply_matches_frozen_golden_bytes():
    clean = CLEAN_GOLDEN.read_bytes()
    expected = ALL_PATCHED_GOLDEN.read_bytes()

    # 这里曾经是 `assert clean == bytes(make_bundle())`。那是个**偶然耦合**——两个 fixture 一度
    # 同源生成，字节才恰好相等。golden 是跨实现 oracle（JS 产出、Python 验证），make_bundle() 是
    # Python 侧的本地合成语料，两者各自独立演进后字节必然分岔，强求相等只会逼人手工对齐两份
    # 文本。改为断言它们在**真正承重的那件事**上一致：都是五 feature 全 clean 的合法输入。
    bundle = bytes(make_bundle())
    assert [feature.detect(clean).state for feature in features.REGISTRY.values()] == ["clean"] * len(features.REGISTRY)
    assert [feature.detect(bundle).state for feature in features.REGISTRY.values()] == ["clean"] * len(features.REGISTRY)

    actual = bytearray(clean)
    for feature in features.REGISTRY.values():
        feature.apply(actual)

    assert bytes(actual) == expected
    # 从 registry 派生而非写死三个——写死的那份在加第四、第五个 feature 时会静默只校验前三个。
    assert [feature.detect(bytes(actual)).state for feature in features.REGISTRY.values()] == (
        ["patched"] * len(features.REGISTRY)
    )


def test_feature_anchor_ranges_do_not_overlap_on_synthetic_bundle():
    data = bytes(make_bundle())
    ranges = {
        "source-exec": [
            (site, site + len(source_exec.BUN_BYTECODE_MARKER))
            for site in source_exec._locate_sites(data)
        ],
        "agent-model": [
            (site, site + len(agent_model.ENUM_CORE))
            for site in agent_model._locate_clean_sites(data)
        ],
        "channels": [],
    }
    for start, end, _capability_end in channels.locate_decision_bodies(data):
        ranges["channels"].append((start + 1, end))
    for sites, width in (
        (channels.locate_feature_flag_sites(data), 1),
        (channels.locate_permissions_flag_sites(data), 1),
        (channels.locate_capability_strip_sites(data), 2),
    ):
        ranges["channels"].extend((site, site + width) for site in sites)

    named_ranges = [
        (name, start, end)
        for name, feature_ranges in ranges.items()
        for start, end in feature_ranges
    ]
    for index, (left_name, left_start, left_end) in enumerate(named_ranges):
        for right_name, right_start, right_end in named_ranges[index + 1 :]:
            if left_name == right_name:
                continue
            assert left_end <= right_start or right_end <= left_start, (
                left_name,
                (left_start, left_end),
                right_name,
                (right_start, right_end),
            )


def test_reversible_features_rebuild_frozen_clean_golden():
    clean = CLEAN_GOLDEN.read_bytes()
    for feature in (source_exec.FEATURE, agent_model.FEATURE):
        data = bytearray(clean)
        feature.apply(data)
        patched = bytes(data)
        feature.reverse(data)
        assert bytes(data) == clean
        feature.apply(data)
        assert bytes(data) == patched

    assert channels.FEATURE.reversible is False
    assert not hasattr(channels.FEATURE, "reverse")
