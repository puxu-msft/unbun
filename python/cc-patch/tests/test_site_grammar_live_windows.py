import mmap

import pytest

from cc_patch import features
from cc_patch.models import ProbeSlice
from tests.test_cross_version_anchors import installed_versions


# 从 registry 派生，不写死本轮恰好新增的两个 feature。这个项目已踩过同一坑：写死前三项的 golden 用例在加入第四、第五个 feature 后静默漏测，而相对硬编码元组自洽的计数断言仍会全绿。
#
# 当前全部注册 feature 都实现窗口契约；筛选保留接口意图，若未来出现不支持窗口化的 feature，不应强迫它参加本 oracle。`assert FEATURES` 防止接口漂移使筛选结果为空、整个循环空跑。
FEATURES = tuple(
    feature
    for feature in features.REGISTRY.values()
    if callable(getattr(feature, "probe_windows", None))
    and callable(getattr(feature, "detect_windows", None))
)
assert FEATURES, "registry contains no feature implementing the windowed-detection contract"


def test_installed_binary_windows_match_full_detection_exactly():
    versions = installed_versions()
    if not versions:
        pytest.skip("本机未安装可只读探测的 Claude Code 二进制")

    checked: list[tuple[str, str]] = []
    for binary in versions:
        with binary.open("rb") as handle:
            with mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as view:
                for feature in FEATURES:
                    ranges = feature.probe_windows(view)
                    assert ranges is not None, (binary.name, feature.name)
                    assert len(ranges) > 0, (binary.name, feature.name)
                    covered = sum(end - start for start, end in ranges)
                    assert covered < len(view) / 10, (
                        binary.name,
                        feature.name,
                        covered,
                        len(view),
                    )

                    windows = [
                        ProbeSlice(start, bytes(view[start:end]), source_size=len(view))
                        for start, end in ranges
                    ]
                    windowed = feature.detect_windows(windows)
                    full = feature.detect(bytes(view))
                    assert full.state != "unsupported", (binary.name, feature.name)
                    assert full.sites > 0, (binary.name, feature.name)
                    assert windowed.state == full.state, (binary.name, feature.name)
                    assert windowed.sites == full.sites, (binary.name, feature.name)
                    assert windowed.detail_codes == full.detail_codes, (
                        binary.name,
                        feature.name,
                    )
                    assert windowed.substates == full.substates, (
                        binary.name,
                        feature.name,
                    )
                    checked.append((binary.name, feature.name))

    assert len(checked) == len(versions) * len(FEATURES)
