from cc_patch.features import register
from cc_patch.features.site_grammar import (
    SiteFeature,
    SiteSpec,
    rewind_identifier,
    skip_identifier,
)


UNKNOWN_VARIANT_CODE = "session_gc_variant_unsupported"
CUTOFF_ANCHOR = b"cleanupPeriodDays??"
IMAGE_CACHE_ANCHOR = b"Cleaned up old image cache: ${"


def _parse_cutoff(data: bytes, anchor_offset: int) -> int | None:
    limit = min(len(data), anchor_offset + len(CUTOFF_ANCHOR) + 64)
    after_default = skip_identifier(data, anchor_offset + len(CUTOFF_ANCHOR), limit)
    if after_default is None or data[after_default : after_default + 4] != b";if(":
        return None
    core_offset = skip_identifier(data, after_default + 4, limit)
    if core_offset is None:
        return None
    if data[core_offset + 4 : core_offset + 4 + len(b")return null;")] != b")return null;":
        return None
    return core_offset


def _parse_image_cache(data: bytes, anchor_offset: int) -> int | None:
    lower = max(0, anchor_offset - 160)
    if data[anchor_offset - 2 : anchor_offset] != b"(`":
        return None
    logger_end = anchor_offset - 2
    logger_start = rewind_identifier(data, logger_end, lower)
    if logger_start is None:
        return None
    tail = b",force:!0}),"
    tail_start = logger_start - len(tail)
    if tail_start < lower or data[tail_start:logger_start] != tail:
        return None
    core_offset = tail_start - 1
    head = b"{recursive:!"
    if core_offset - len(head) < lower:
        return None
    if data[core_offset - len(head) : core_offset] != head:
        return None
    return core_offset


SITES = (
    SiteSpec("cutoff", True, CUTOFF_ANCHOR, b"===0", b"||!0", _parse_cutoff),
    SiteSpec("image-cache", True, IMAGE_CACHE_ANCHOR, b"0", b"1", _parse_image_cache),
)

FEATURE = SiteFeature(
    name="session-gc",
    title="Session retention sweep",
    description="Stop the cleanupPeriodDays retention sweep and the startup image-cache purge from deleting anything.",
    sites=SITES,
    requires=["source-exec"],
)
register(FEATURE)
