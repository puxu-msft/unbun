#!/usr/bin/env python3
"""Parser-backed Python prose-range detector used by scripts/prose-wrap.mjs.

Reads one JSON object from stdin: {"file": str, "source": str}. Emits findings as JSON.
It never imports the target module; tokenize and AST parsing have no target-code side effects.
"""

from __future__ import annotations

import ast
import io
import json
import re
import sys
import tokenize

SENTENCE_END = re.compile(r"[。！？.!?][”’\"')）】》]?$", re.UNICODE)
STRUCTURAL = re.compile(r"^(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>|\||```|~~~|[-═─]{3,}|(?:TODO|NOTE|WARNING|IMPORTANT)\b)")


def classify(previous: str, following: str) -> str:
    left = previous.strip()
    right = following.strip()
    if not left or not right or STRUCTURAL.match(left) or STRUCTURAL.match(right):
        return "structural"
    if SENTENCE_END.search(left):
        return "intentional-boundary"
    return "fix"


def offsets(source: str) -> list[int]:
    starts = [0]
    for match in re.finditer("\n", source):
        starts.append(match.end())
    return starts


def offset(starts: list[int], row: int, column: int) -> int:
    return starts[row - 1] + column


def comments(file: str, source: str, starts: list[int]) -> list[dict[str, object]]:
    tokens = [
        token
        for token in tokenize.generate_tokens(io.StringIO(source).readline)
        if token.type == tokenize.COMMENT and token.string.startswith("#")
    ]
    findings: list[dict[str, object]] = []
    for left, right in zip(tokens, tokens[1:]):
        if right.start[0] != left.end[0] + 1 or right.start[1] != left.start[1]:
            continue
        previous = left.string[1:].strip()
        following = right.string[1:].strip()
        category = classify(previous, following)
        start = offset(starts, left.end[0], left.end[1])
        end = offset(starts, right.start[0], right.start[1]) + 1
        if right.string.startswith("# "):
            end += 1
        findings.append(
            {
                "file": file,
                "kind": "python-line-comment-break",
                "category": category,
                "line": left.end[0],
                "previous": previous,
                "next": following,
                "start": start,
                "end": end,
                "replacement": " ",
            }
        )
    return findings


def docstrings(file: str, source: str, starts: list[int]) -> list[dict[str, object]]:
    tree = ast.parse(source, filename=file)
    findings: list[dict[str, object]] = []
    owners = (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)
    for node in ast.walk(tree):
        if not isinstance(node, owners) or not node.body:
            continue
        expression = node.body[0]
        if not isinstance(expression, ast.Expr) or not isinstance(expression.value, ast.Constant) or not isinstance(expression.value.value, str):
            continue
        value = expression.value
        if value.end_lineno is None or value.lineno == value.end_lineno:
            continue
        # Tokenize the exact literal so ordinary triple-quoted strings elsewhere never enter this path.
        literal = source[offset(starts, value.lineno, value.col_offset) : offset(starts, value.end_lineno, value.end_col_offset)]
        quote = re.match(r"(?is)^[rubf]*(\"\"\"|''')", literal)
        if not quote:
            continue
        body_start = offset(starts, value.lineno, value.col_offset) + quote.end()
        body_end = offset(starts, value.end_lineno, value.end_col_offset) - 3
        cursor = source.find("\n", body_start, body_end)
        while cursor != -1:
            previous_start = max(body_start, source.rfind("\n", body_start, cursor) + 1)
            following_end = source.find("\n", cursor + 1, body_end)
            if following_end == -1:
                following_end = body_end
            previous = source[previous_start:cursor].strip()
            following_line = source[cursor + 1 : following_end]
            following = following_line.strip()
            category = classify(previous, following)
            indent = len(following_line) - len(following_line.lstrip())
            findings.append(
                {
                    "file": file,
                    "kind": "python-docstring-break",
                    "category": category,
                    "line": source.count("\n", 0, cursor) + 1,
                    "previous": previous,
                    "next": following,
                    "start": cursor,
                    "end": cursor + 1 + indent,
                    "replacement": " ",
                }
            )
            cursor = source.find("\n", cursor + 1, body_end)
    return findings


def main() -> None:
    request = json.load(sys.stdin)
    file = request["file"]
    source = request["source"]
    starts = offsets(source)
    result = comments(file, source, starts) + docstrings(file, source, starts)
    json.dump(result, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
