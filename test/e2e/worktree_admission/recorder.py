from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit


_ALLOWED_PATHS = {"/v1/messages", "/v1/messages/count_tokens"}
_REMOVED_REQUEST_HEADERS = {"authorization", "x-api-key"}


class RecorderProtocolError(ValueError):
    pass


@dataclass(frozen=True)
class RecordedRequest:
    method: str
    target: str
    headers: tuple[tuple[str, str], ...]
    body: bytes


@dataclass(frozen=True)
class RecordedResponse:
    status: int
    headers: tuple[tuple[str, str], ...]
    chunks: tuple[bytes, ...]


def route_request(method: str, target: str) -> str:
    pathname = urlsplit(target).path
    if method != "POST" or pathname not in _ALLOWED_PATHS:
        raise RecorderProtocolError(
            f"unsupported recorder route: {method} {target}"
        )
    return target


def _next_exchange(root: Path) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    indexes = [
        int(path.name.removeprefix("exchange-"))
        for path in root.iterdir()
        if path.is_dir()
        and path.name.startswith("exchange-")
        and path.name.removeprefix("exchange-").isdigit()
    ]
    exchange = root / f"exchange-{max(indexes, default=0) + 1:04d}"
    exchange.mkdir()
    return exchange


def forward_and_record(
    root: Path,
    request: RecordedRequest,
    upstream,
) -> tuple[Path, RecordedResponse]:
    route_request(request.method, request.target)
    response = upstream(request)
    return record_exchange(root, request, response), response


def record_exchange(
    root: Path,
    request: RecordedRequest,
    response: RecordedResponse,
    *,
    attempt_id: str | None = None,
) -> Path:
    route_request(request.method, request.target)
    exchange = _next_exchange(root)
    kept_headers = []
    removed_headers = []
    for name, value in request.headers:
        if name.lower() in _REMOVED_REQUEST_HEADERS:
            removed_headers.append(name)
        else:
            kept_headers.append((name, value))
    (exchange / "request-headers.json").write_text(
        json.dumps(kept_headers, ensure_ascii=False, indent=2) + "\n"
    )
    (exchange / "request-body.bin").write_bytes(request.body)
    (exchange / "response-headers.json").write_text(
        json.dumps(response.headers, ensure_ascii=False, indent=2) + "\n"
    )
    chunks = exchange / "response-chunks"
    chunks.mkdir()
    chunk_names = []
    for index, chunk in enumerate(response.chunks):
        name = f"{index:04d}.bin"
        (chunks / name).write_bytes(chunk)
        chunk_names.append(name)
    manifest = {
        "schema_version": 1,
        "attempt_id": attempt_id,
        "method": request.method,
        "target": request.target,
        "status": response.status,
        "removed_request_headers": removed_headers,
        "response_chunks": chunk_names,
    }
    (exchange / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
    )
    return exchange


def load_cassette(
    exchange: Path,
) -> tuple[RecordedRequest, RecordedResponse]:
    manifest = json.loads((exchange / "manifest.json").read_text())
    request_headers = tuple(
        tuple(item) for item in json.loads((exchange / "request-headers.json").read_text())
    )
    response_headers = tuple(
        tuple(item) for item in json.loads((exchange / "response-headers.json").read_text())
    )
    request = RecordedRequest(
        method=manifest["method"],
        target=manifest["target"],
        headers=request_headers,
        body=(exchange / "request-body.bin").read_bytes(),
    )
    response = RecordedResponse(
        status=int(manifest["status"]),
        headers=response_headers,
        chunks=tuple(
            (exchange / "response-chunks" / name).read_bytes()
            for name in manifest["response_chunks"]
        ),
    )
    route_request(request.method, request.target)
    return request, response
