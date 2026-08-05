#!/usr/bin/env python3
"""Read-only shell comment scanner used for advisory/stale reconciliation.

The rejected tree-sitter candidate could not parse one valid production script.
This deliberately small scanner does not claim to parse shell commands: it only recognizes full-line comments while excluding heredoc bodies, and fails loud on an unterminated heredoc. It never writes target files.
"""

from __future__ import annotations

import json
import re
import sys

HEREDOC = re.compile(r"<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1")
COMMENT = re.compile(r"^(\s*)#(.*)$")
SENTENCE_END = re.compile(r"[。！？.!?][”’\"')）】》]?$", re.UNICODE)
STRUCTURAL = re.compile(
    r"^(?:[-*+]\s|\d+[.)]\s|[①②③④⑤⑥⑦⑧⑨⑩]\s*|#{1,6}\s|[-═─]{3,}|!\/usr\/bin\/env\b|"
    r"(?:ARCHIVED|用法|退出码|三个实验|旁证|TODO|NOTE|WARNING|IMPORTANT)\b|(?:scripts\/|bun\s|uv\s|python\s))"
)


def classify(previous: str, following: str) -> str:
    if not previous or not following or STRUCTURAL.match(previous) or STRUCTURAL.match(following):
        return "structural"
    if SENTENCE_END.search(previous):
        return "intentional-boundary"
    return "fix"


def main() -> None:
    request = json.load(sys.stdin)
    file = request["file"]
    source = request["source"]
    lines = source.splitlines(keepends=True)
    comments: list[tuple[int, int, str, str, int]] = []
    delimiter: str | None = None
    offset = 0
    for line_number, line in enumerate(lines, 1):
        stripped = line.rstrip("\r\n")
        if delimiter is not None:
            if stripped.lstrip("\t") == delimiter:
                delimiter = None
            offset += len(line)
            continue
        match = COMMENT.match(stripped)
        if match:
            comments.append((line_number, offset + len(stripped), match.group(1), match.group(2).strip(), offset))
        heredoc = HEREDOC.search(stripped)
        if heredoc and not (match and match.start() == 0):
            delimiter = heredoc.group(2)
        offset += len(line)
    if delimiter is not None:
        raise ValueError(f"{file}: unterminated heredoc {delimiter!r}")

    findings: list[dict[str, object]] = []
    for left, right in zip(comments, comments[1:]):
        left_line, left_end, left_indent, previous, _ = left
        right_line, _, right_indent, following, right_start = right
        if right_line != left_line + 1 or right_indent != left_indent:
            continue
        findings.append(
            {
                "file": file,
                "kind": "shell-comment-break",
                "category": classify(previous, following),
                "line": left_line,
                "previous": previous,
                "next": following,
                "start": left_end,
                "end": right_start + len(right_indent) + 2 + (1 if following else 0),
                "replacement": " ",
            }
        )
    json.dump(findings, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
