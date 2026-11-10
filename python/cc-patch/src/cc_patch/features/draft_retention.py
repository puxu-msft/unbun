from cc_patch.features import register
from cc_patch.features.site_grammar import SiteFeature, SiteSpec, skip_identifier


UNKNOWN_VARIANT_CODE = "draft_retention_variant_unsupported"
DRAFT_ANCHOR = b'"job_sweep_drafts"'


def _parse_sweep(data: bytes, anchor_offset: int) -> int | None:
    limit = min(len(data), anchor_offset + 400)
    prefix = b".filter(("
    at = data.find(prefix, anchor_offset, limit)
    if at == -1:
        return None
    after_first = skip_identifier(data, at + len(prefix), limit)
    if after_first is None or data[after_first : after_first + 3] != b")=>":
        return None
    after_second = skip_identifier(data, after_first + 3, limit)
    starts_with = b".startsWith("
    if after_second is None or data[after_second : after_second + len(starts_with)] != starts_with:
        return None
    core_offset = after_second + len(starts_with)
    if data[core_offset + 9 : core_offset + 11] != b"))":
        return None
    return core_offset


def _parse_read_ttl(data: bytes, anchor_offset: int) -> int | None:
    lower = max(0, anchor_offset - 200)
    at = data.rfind(b";if(", lower, anchor_offset)
    if at == -1:
        return None
    core_offset = at + len(b";if(")
    cursor = core_offset + 10
    if data[cursor : cursor + 1] != b"-":
        return None
    cursor = skip_identifier(data, cursor + 1, anchor_offset)
    if cursor is None or data[cursor : cursor + 1] != b">":
        return None
    cursor = skip_identifier(data, cursor + 1, anchor_offset)
    if cursor is None or data[cursor : cursor + len(b")return;return{")] != b")return;return{":
        return None
    return core_offset


SITES = (
    SiteSpec("sweep", True, DRAFT_ANCHOR, b'".draft-"', b'"/draft-"', _parse_sweep),
    SiteSpec("read-ttl", True, DRAFT_ANCHOR, b"Date.now()", b"(-1/0)/**/", _parse_read_ttl),
)

FEATURE = SiteFeature(
    name="draft-retention",
    title="Unsent prompt drafts",
    description="Keep unsent input-box drafts on disk and let the agent view restore them regardless of age.",
    sites=SITES,
    requires=["source-exec"],
)
register(FEATURE)
