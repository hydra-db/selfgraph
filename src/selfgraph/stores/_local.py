from __future__ import annotations

import asyncio
import contextlib
import glob
import hashlib
import os
import secrets
import shlex
import socket
import subprocess
import sys
import time

from ..errors import STORE_SQLITE_HINT, StoreError, TransientError, on_path, setting_hint
from .hydradb import HydraDBStore

__all__ = ["LocalHydraDBStore", "node_port", "node_token", "on_path"]

IMAGE = "ghcr.io/hydra-db/hydradb:0.5.0"
_START_SECONDS = 60
_PULL_SECONDS = 600
_DOCKER_SECONDS = 120
_POLL_SECONDS = 0.25
_NOT_WRITABLE_MARKERS = (
    "notaleader",
    "forbiddenonreadonlydatabase",
    "no write service available",
    "databaseunavailable",
)
_HANDSHAKE = bytes.fromhex("6060b01700000405000000040000000000000000")
_NODE_ENV = {
    "CLOUD_PROVIDER": "local",
    "GRAPH_ALLOW_PLAINTEXT": "true",
    "GRAPH_NODE_LOG": "warn",
    "RUST_MIN_STACK": "33554432",
}
_LEASES = ("store", "graph", "data", "namespaces", "*", "graphs", "*", "_writer_leases", "*", "*")


def node_port(folder: str) -> int:
    """The Bolt port of a project's local HydraDB node, derived from its folder so both SDKs find the same node.

    @param folder (str): the project's HydraDB folder.
    @return (int): a port from 21000 to 29999.
    """
    return 21000 + int(hashlib.sha256(folder.encode("utf-8", "surrogateescape")).hexdigest()[:8], 16) % 9000


def node_token(folder: str) -> str:
    """Read the project's node token, first creating the folder, its store and cache directories, and the token.

    @param folder (str): the project's HydraDB folder.
    @return (str): the token the node checks.
    """
    for sub in ("store", "cache"):
        os.makedirs(os.path.join(folder, sub), mode=0o700, exist_ok=True)
    path = os.path.join(folder, "auth-token")
    if not os.path.exists(path):
        draft = f"{path}.{secrets.token_hex(8)}"
        with open(os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as out:
            out.write(secrets.token_hex(32) + "\n")
        with contextlib.suppress(FileExistsError):
            os.link(draft, path)
        os.remove(draft)
    with open(path, encoding="utf-8") as token:
        return token.read().strip()


def start_command(folder: str, port: int) -> list[str]:
    """The Docker command that starts the project's node with its data and token in the project's folder.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @return (list[str]): the command and its arguments.
    """
    user = ["--user", f"{os.getuid()}:{os.getgid()}"] if hasattr(os, "getuid") else []
    env = {
        **_NODE_ENV,
        "LOCAL_PATH": "/data/store",
        "GRAPH_DATA_CACHE_DIR": "/data/cache",
        "GRAPH_AUTH_TOKEN_FILE": "/data/auth-token",
    }
    flags = [part for key, value in env.items() for part in ("-e", f"{key}={value}")]
    mount = 'type=bind,"src={}",dst=/data'.format(folder.replace('"', '""'))
    ports = ["-p", f"127.0.0.1:{port}:7687", "--mount", mount]
    return ["docker", "run", "-d", "--rm", "--name", f"selfgraph-hydradb-{port}", *user, *ports, *flags, IMAGE]


def start_line(folder: str, port: int) -> str:
    """The Docker command that starts the project's node, quoted for a POSIX shell.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @return (str): the command line.
    """
    return " ".join(shlex.quote(part) for part in start_command(folder, port))


def _listening(port: int) -> bool:
    """Whether a Bolt server answers a handshake on the port, which a container's port proxy alone does not.

    @param port (int): the port on 127.0.0.1.
    @return (bool): True once the server replies with its Bolt version.
    """
    with contextlib.suppress(OSError), socket.create_connection(("127.0.0.1", port), timeout=1) as bolt:
        bolt.sendall(_HANDSHAKE)
        return len(bolt.recv(4)) == 4
    return False


def _clear_leases(folder: str) -> None:
    """Delete the write leases a node stopped without a clean shutdown left, which a new node cannot take over.

    @param folder (str): the project's HydraDB folder.
    @return (None): nothing.
    """
    for lease in glob.glob(os.path.join(glob.escape(folder), *_LEASES)):
        with contextlib.suppress(OSError):
            os.remove(lease)


def _docker(args: list[str], out, seconds: int, address: str, check: bool = True) -> int:
    """Run one docker command with a time limit, its stderr going to the log.

    @param args (list[str]): the command and its arguments.
    @param out: the open log, or subprocess.DEVNULL, that takes the command's stdout.
    @param seconds (int): the time limit.
    @param address (str): the node's Bolt address, for the message.
    @param check (bool): raise StoreError when the command fails.
    @return (int): the exit status; raises StoreError with code store_not_started when the time limit passes, or
        when check is set and the command fails.
    """
    try:
        done = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.PIPE, timeout=seconds)
    except subprocess.TimeoutExpired:
        raise StoreError(
            f"`docker {args[1]}` did not finish within {seconds} seconds, so the HydraDB node for this project at "
            f"bolt://{address} did not start; check that Docker runs and can reach ghcr.io, then retry",
            code="store_not_started",
            field="store",
        ) from None
    if out is not subprocess.DEVNULL:
        out.write(done.stderr)
    if check and done.returncode:
        reason = " ".join(done.stderr.decode("utf-8", "replace").split()) or f"exit status {done.returncode}"
        raise StoreError(
            f"docker could not start the HydraDB node for this project at bolt://{address}: {reason}",
            code="store_not_started",
            field="store",
        )
    return done.returncode


def _launch(folder: str, port: int, log: str) -> bool:
    """Start the project's node in the background with graph-node from PATH, else with Docker.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @param log (str): the file that takes the launcher's output.
    @return (bool): False when neither graph-node nor docker is on PATH; raises StoreError when docker fails or times
        out.
    """
    address = f"127.0.0.1:{port}"
    env = {
        **_NODE_ENV,
        "LOCAL_PATH": os.path.join(folder, "store"),
        "GRAPH_DATA_CACHE_DIR": os.path.join(folder, "cache"),
        "GRAPH_AUTH_TOKEN_FILE": os.path.join(folder, "auth-token"),
        "GRAPH_BOLT_ADDR": address,
        "GRAPH_ADVERTISED_BOLT_ADDR": address,
        "GRAPH_HTTP_ADDR": "127.0.0.1:0",
        "GRAPH_ADMIN_ADDR": "127.0.0.1:0",
    }
    node, docker = on_path("graph-node"), on_path("docker")
    if node is None and docker is None:
        return False
    print(
        f"selfgraph: starting this project's HydraDB node with {'graph-node' if node else 'docker'} at bolt://{address}",
        file=sys.stderr,
        flush=True,
    )
    with open(log, "ab") as out:
        if node is not None:
            subprocess.Popen(
                [node],
                env={**os.environ, **env},
                stdin=subprocess.DEVNULL,
                stdout=out,
                stderr=out,
                start_new_session=True,
            )
        elif docker is not None:
            if _docker([docker, "image", "inspect", IMAGE], subprocess.DEVNULL, _DOCKER_SECONDS, address, False):
                print("selfgraph: pulling HydraDB image (~180 MB), first run only", file=sys.stderr, flush=True)
                _docker([docker, "pull", IMAGE], out, _PULL_SECONDS, address)
            _docker([docker, *start_command(folder, port)[1:]], out, _DOCKER_SECONDS, address)
    return True


def _starting_up(exc: StoreError) -> bool:
    """Whether a write probe failure looks like a node still coming up rather than a real error.

    @param exc (StoreError): the failure the probe raised.
    @return (bool): True while the node plausibly still starts accepting writes.
    """
    if isinstance(exc, TransientError) or exc.code == "store_unreachable":
        return True
    texts = [str(exc).lower()]
    cause = exc.__cause__
    if cause is not None:
        texts.append(str(cause).lower())
        code = getattr(cause, "code", None)
        if code is not None:
            texts.append(str(code).lower())
    return any(marker in text for marker in _NOT_WRITABLE_MARKERS for text in texts)


def ensure_node(folder: str, port: int, start: bool = False) -> bool:
    """Find the project's node listening on its port, else, when allowed, start it and wait until it listens.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @param start (bool): start a missing node with graph-node or Docker, as the start_local setting (on by default)
        asks.
    @return (bool): True when this call started the node, False when it was already listening; raises StoreError
        with code store_not_started when no node can be found or started.
    """
    if _listening(port):
        return False
    _clear_leases(folder)
    uri, log = f"bolt://127.0.0.1:{port}", os.path.join(folder, "node.log")
    command = start_line(folder, port)
    if not start:
        raise StoreError(
            f"no HydraDB node is running for this project at {uri} and start_local is off; start it with: {command}, "
            f"or turn on {setting_hint('start_local')} to let SelfGraph start it with graph-node or docker",
            code="store_not_started",
            field="store",
        )
    if not _launch(folder, port, log):
        raise StoreError(
            f"no HydraDB node is running for this project at {uri}, and neither graph-node nor docker is on PATH "
            f"to start one; install Docker (https://docs.docker.com/get-docker/) and retry, or use a "
            f"SQLite file instead: {STORE_SQLITE_HINT}",
            code="store_not_started",
            field="store",
        )
    deadline = time.monotonic() + _START_SECONDS
    while time.monotonic() < deadline:
        if _listening(port):
            return True
        time.sleep(_POLL_SECONDS)
    raise StoreError(
        f"the HydraDB node for this project did not listen at {uri} within {_START_SECONDS} seconds; see {log!r}",
        code="store_not_started",
        field="store",
    )


class LocalHydraDBStore(HydraDBStore):
    def __init__(self, folder: str, *, database: str | None = None, start: bool = False) -> None:
        """A HydraDB store on this project's local node, which initialize finds, or starts when allowed.

        @param folder (str): the project's HydraDB folder, holding the token and the node's data.
        @param database (str | None): the database, default "default".
        @param start (bool): start a missing node with graph-node or Docker.
        """
        self.folder, self.port, self.start = folder, node_port(folder), start
        super().__init__(f"bolt://127.0.0.1:{self.port}", auth=node_token(folder), database=database)

    async def initialize(self) -> None:
        """Find or start the project's node, check it as HydraDBStore does, and wait until it accepts writes.

        @return (None): nothing; raises StoreError when no node is found or started, another node holds the port,
            or the node does not accept writes within _START_SECONDS.
        """
        uri, log = f"bolt://127.0.0.1:{self.port}", os.path.join(self.folder, "node.log")
        started = await asyncio.to_thread(ensure_node, self.folder, self.port, self.start)
        deadline = time.monotonic() + _START_SECONDS
        wait_for_writes = started or self.start
        initialized = False
        while True:
            try:
                if not initialized:
                    await super().initialize()
                    initialized = True
                if not wait_for_writes:
                    return
                await self._probe_write()
                return
            except StoreError as exc:
                if exc.code == "store_auth_failed":
                    raise StoreError(
                        f"the node at {uri} rejected this project's token, so another project's HydraDB node or "
                        f"another Bolt service holds port {self.port}; stop it (a node SelfGraph started with "
                        f"docker is the container selfgraph-hydradb-{self.port}), then start this project's node "
                        f"with: {start_line(self.folder, self.port)}",
                        code="store_not_started",
                        field="store",
                    ) from exc
                if not wait_for_writes or not _starting_up(exc):
                    raise
                if time.monotonic() >= deadline:
                    raise StoreError(
                        f"the HydraDB node for this project at {uri} did not accept writes within "
                        f"{_START_SECONDS} seconds; see {log!r}",
                        code="store_not_started",
                        field="store",
                    ) from exc
                await asyncio.sleep(_POLL_SECONDS)
