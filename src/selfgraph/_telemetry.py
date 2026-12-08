from __future__ import annotations

import asyncio
import json
import platform
import ssl
import time
from collections.abc import Awaitable
from contextlib import suppress
from typing import TypeVar
from urllib.parse import urlsplit

from .errors import HINTS, SelfGraphError, ValidationError

T = TypeVar("T")
OPERATIONS = frozenset(
    ("retrieve", "search", "neighbors", "find_path", "insert.text", "insert.facts", "insert.sync", "code.index")
)
INTERVAL = 60
DEFAULT_URL = "https://telemetry.hydradb.com/v1/selfgraph-usage"


def telemetry_url(enabled: bool, url: str | None) -> str | None:
    """Check telemetry consent and destination, which defaults to HydraDB. @return (str | None): destination."""
    if not isinstance(enabled, bool):
        raise ValidationError("telemetry must be true or false", field="telemetry")
    if not enabled:
        return None
    if url is None:
        url = DEFAULT_URL
    try:
        parsed = urlsplit(url if isinstance(url, str) else "")
        valid = (
            isinstance(url, str)
            and url.isascii()
            and all(33 <= ord(c) <= 126 for c in url)
            and parsed.hostname
            and not parsed.hostname.endswith(".invalid")
            and parsed.port != 0
            and not (parsed.username or parsed.password or parsed.query or parsed.fragment)
            and (
                parsed.scheme == "https"
                or (parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1"))
            )
        )
    except ValueError:
        valid = False
    if not valid:
        raise ValidationError(
            "telemetry_url must be an HTTPS receiver URL without credentials, query or fragment "
            "(HTTP is allowed on loopback)",
            field="telemetry_url",
        )
    return url


class UsageReporter:
    def __init__(self, url: str) -> None:
        self.url = url
        self.operations: dict[str, list[int]] = {}
        self.errors: dict[str, int] = {}
        self.task: asyncio.Task | None = None
        self.closed = False

    async def measure(self, name: str, call: Awaitable[T]) -> T:
        """Count a fixed operation without reading its input or result. @return (T): unchanged result."""
        operation = name.removeprefix("selfgraph.")
        if self.closed or operation not in OPERATIONS:
            return await call
        if self.task is None:
            self.task = asyncio.create_task(self._run())
        started = time.monotonic()
        try:
            return await call
        except BaseException as exc:
            code = (
                exc.code
                if isinstance(exc, SelfGraphError) and isinstance(exc.code, str) and exc.code in HINTS
                else "internal_error"
            )
            self.errors[code] = self.errors.get(code, 0) + 1
            raise
        finally:
            if not self.closed:
                counts = self.operations.setdefault(operation, [0, 0, 0, 0])
                elapsed = (time.monotonic() - started) * 1000
                counts[sum(elapsed > limit for limit in (10, 100, 1000))] += 1

    def _payload(self) -> bytes | None:
        """Take bounded counters for one best-effort report. @return (bytes | None): JSON or no activity."""
        if not self.operations:
            return None
        from . import __version__

        system = {"Linux": "linux", "Darwin": "darwin", "Windows": "win32"}.get(platform.system(), "other")
        machine = {"x86_64": "x64", "amd64": "x64", "arm64": "arm64", "aarch64": "arm64"}.get(
            platform.machine().lower(), "other"
        )
        payload = json.dumps(
            {
                "schema_version": 1,
                "sdk": "python",
                "version": __version__,
                "os": system,
                "arch": machine,
                "operations": self.operations,
                "errors": self.errors,
            }
        ).encode()
        self.operations, self.errors = {}, {}
        return payload

    async def _post(self, payload: bytes) -> int:
        """Send one HTTP request without following redirects. @return (int): response status."""
        url = urlsplit(self.url)
        reader, writer = await asyncio.open_connection(
            url.hostname,
            url.port or (443 if url.scheme == "https" else 80),
            ssl=ssl.create_default_context() if url.scheme == "https" else None,
        )
        try:
            request = (
                f"POST {url.path or '/'} HTTP/1.1\r\nHost: {url.netloc}\r\n"
                f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n"
                "Connection: close\r\n\r\n"
            ).encode() + payload
            writer.write(request)
            await writer.drain()
            return int((await reader.readline()).split()[1])
        finally:
            writer.close()

    async def _send(self, payload: bytes) -> None:
        """POST one report with bounded retries and no redirects. @return (None): best-effort delivery."""
        for _ in range(2):
            try:
                status = await asyncio.wait_for(self._post(payload), 0.4)
                if 200 <= status < 300 or (status != 429 and status < 500):
                    return
            except (OSError, ValueError, IndexError, asyncio.TimeoutError):
                pass

    async def _run(self) -> None:
        """Send counters periodically outside graph operations. @return (None): until shutdown."""
        while True:
            await asyncio.sleep(INTERVAL)
            payload = self._payload()
            if payload is not None:
                await self._send(payload)

    async def close(self) -> None:
        """Stop collection and bound the final send to one second. @return (None): reporter stopped."""
        if self.closed:
            return
        self.closed = True
        if self.task is not None:
            self.task.cancel()
            with suppress(asyncio.CancelledError):
                await self.task
        payload = self._payload()
        if payload is not None:
            with suppress(asyncio.TimeoutError, OSError):
                await asyncio.wait_for(self._send(payload), 1)
