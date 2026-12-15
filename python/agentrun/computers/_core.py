"""The machinery behind agentrun.computers: a Computers over a backend (the server, or testing.FakeComputers' in-process
one), the Computer handle it starts, and the Process an exec gives. Everything a handle does is a held computer's route
(POST /computers/held, GET, DELETE, /exec, /ports) or one protocol call over POST /computers/held/{id}/call, so the fake
answers the same calls and a launcher's tests run this same code."""

from __future__ import annotations

import base64
import fnmatch
import hashlib
import json
import os
import re
import stat
import tarfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, ClassVar, Dict, Iterable, List, Mapping, Optional, Protocol, Sequence, TypeVar, Union, cast
from urllib.parse import quote

from .._errors import AgentRunError, AgentRunRefused, Kind

if TYPE_CHECKING:
    from .._client import AgentRun

WAIT_SLICE_S = 50.0
"""The longest one process.wait asks for: under the 60 s a client such as Claude Code gives a silent call. A longer wait
is several of these, back to back."""

CHUNK = 512 * 1024
"""The most one files.read gives, and what one files.write or tar.push.write carries (the protocol's MAX_CHUNK_BYTES;
its base64 stays under the 1 MiB request line)."""

POLL_S = 1.0
"""How often a start is read while its computer comes up."""

JsonObject = Dict[str, Any]


class NotSupportedYet(AgentRunError):
    """The server refused a field this SDK sends for a feature it does not have yet (an image build, volumes, a name, a
    lifetime cap, ports). `feature` is the keyword that asked for it: leave it out, or run a newer server."""

    kind: ClassVar[Kind] = "unsupported"

    def __init__(self, feature: str, field: str, reason: str) -> None:
        super().__init__(f"This server doesn't support {feature} yet (it refused {field}: {reason}). Leave {feature} out, or use a server that has it.")
        self.feature = feature
        self.field = field
        self.reason = reason


class ComputerEnded(AgentRunError):
    """A computer a start was waiting on that had already ended when the start read it: its max_seconds passed between
    reads, or a retry under the start's key found it let go. Never handed back as up. `ended_by` is why it went (its
    read's: expired, release, cancel, idle, lost; None where the server does not say). Start another."""

    kind: ClassVar[Kind] = "refused"

    def __init__(self, id: str, ended_by: Optional[str]) -> None:
        super().__init__(f"Computer {id} ended before its start was answered (ended_by {ended_by or 'unknown'}): start another.")
        self.id = id
        self.ended_by = ended_by


class ComputerCallError(AgentRunError):
    """The computer refused a protocol call: `code` is its error code ("not_found", "denied", "exists", ...)."""

    kind: ClassVar[Kind] = "refused"

    def __init__(self, method: str, code: str, message: str) -> None:
        super().__init__(f"The computer refused {method}: {code}: {message}")
        self.method = method
        self.code = code


class CommandFailed(AgentRunError):
    """run(..., check=True) of a command that did not exit 0."""

    kind: ClassVar[Kind] = "refused"

    def __init__(self, process: "Process") -> None:
        tail = process.stderr[-2000:]
        how = f"exit {process.exit_code}" if process.exit_code is not None else f"signal {process.signal}"
        super().__init__(f"{process.argv[0]} ended with {how}{f': {tail}' if tail else ''}")
        self.process = process


# ---- What a start asks -----------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Image:
    """An image built from a registry ref: `build` runs in order as shell lines, `env` is set in it. The server builds it
    once per provider, caches it by its spec, and answers its id, which a later start can name as a plain string."""

    from_: str
    build: Sequence[str] = ()
    env: Mapping[str, str] = field(default_factory=lambda: {})

    def spec(self) -> JsonObject:
        return {"from": self.from_, "build": list(self.build), "env": dict(self.env)}


_GPU = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*?)(!?)(?::([1-9][0-9]*))?$")


def gpu_of(text: str) -> JsonObject:
    """A GPU as launchers write it ("H100", "H100:4", "H100!", "A100-80GB:2") as the start body's needs.gpu. A trailing
    `!` is taken so a Modal launcher's string works unchanged, and dropped: the start asks for the type it names."""
    found = _GPU.match(text.strip())
    if not found:
        raise ValueError(f"gpu {text!r} is not a GPU type with an optional count, such as 'H100', 'H100!' or 'A100-80GB:2'")
    return {"type": found.group(1), "count": int(found.group(3) or 1)}


def start_body(kind: str, gpu: Optional[str], cpus: Optional[float], memory_gb: Optional[float], size: Optional[str], image: Union[str, Image, None],
               volumes: Optional[Mapping[str, str]], name: Optional[str], max_seconds: Optional[float], provider: Optional[str], region: Optional[str],
               hold_minutes: Optional[int]) -> JsonObject:
    needs: JsonObject = {}
    if gpu is not None:
        needs["gpu"] = gpu_of(gpu)
    if size is not None:
        needs["size"] = size
    if cpus is not None:
        needs["cpus"] = cpus
    if memory_gb is not None:
        needs["memory_gb"] = memory_gb
    if image is not None:
        needs["image"] = image.spec() if isinstance(image, Image) else image
    if volumes:
        needs["volumes"] = dict(volumes)
    body: JsonObject = {"kind": kind, "wait": False}
    if needs:
        body["needs"] = needs
    if name is not None:
        body["name"] = name
    if max_seconds is not None:
        body["limits"] = {"max_seconds": max_seconds}
    if provider is not None:
        body["provider"] = provider
    if region is not None:
        body["region"] = region
    if hold_minutes is not None:
        body["hold_minutes"] = hold_minutes
    return body


_FEATURES = {"name": "name", "limits": "max_seconds", "needs.volumes": "volumes", "needs.image": "image (a built Image)"}


def not_supported(error: AgentRunRefused, body: JsonObject) -> Optional[NotSupportedYet]:
    """The 422 a server without a feature answers, as NotSupportedYet: a field it keeps no such thing as (not_allowed),
    or needs.image refused as not a string when an Image was sent."""
    if error.status != 422 or not error.error:
        return None
    sent_image = isinstance(body.get("needs", {}).get("image"), dict)
    given: Any = error.error.get("fields") or error.error.get("details", {}).get("fields") or []
    issues: List[Any] = cast(List[Any], given) if isinstance(given, list) else []
    for one in issues:
        issue: JsonObject = cast(JsonObject, one) if isinstance(one, dict) else {}
        at = str(issue.get("field", ""))
        reason = str(issue.get("reason", ""))
        top = "limits" if at.startswith("limits") else at
        if top in ("name", "limits", "needs.volumes") and reason == "not_allowed":
            return NotSupportedYet(_FEATURES[top], at, reason)
        if top == "needs.image" and sent_image and reason == "wrong_type":
            return NotSupportedYet(_FEATURES[top], at, reason)
    return None


# ---- The backend: the server's routes, or the fake's --------------------------------------------------------------------


class Backend(Protocol):
    """What a Computers needs of the server: its held-computer routes, each answer as JSON."""

    def start(self, body: JsonObject, idempotency_key: str) -> JsonObject: ...
    def get(self, id: str) -> JsonObject: ...
    def list(self) -> List[JsonObject]: ...
    def release(self, id: str) -> JsonObject: ...
    def exec(self, id: str, body: JsonObject) -> JsonObject: ...
    def call(self, id: str, method: str, params: JsonObject, timeout: float) -> JsonObject: ...
    def port(self, id: str, port: int) -> JsonObject: ...


class ServerBackend:
    """The server's routes through an AgentRun client."""

    def __init__(self, client: "AgentRun") -> None:
        self.client = client

    def start(self, body: JsonObject, idempotency_key: str) -> JsonObject:
        return dict(self.client.computers.start(body, idempotency_key=idempotency_key))  # type: ignore[arg-type]

    def get(self, id: str) -> JsonObject:
        return dict(self.client.computers.get(id))

    def list(self) -> List[JsonObject]:
        return [dict(one) for one in self.client.computers.list()["computers"]]

    def release(self, id: str) -> JsonObject:
        return dict(self.client.computers.release(id))

    def exec(self, id: str, body: JsonObject) -> JsonObject:
        return dict(self.client.computers.exec(id, body))  # type: ignore[arg-type]

    def call(self, id: str, method: str, params: JsonObject, timeout: float) -> JsonObject:
        return dict(self.client.computers.call(id, {"method": method, "params": params}, timeout=timeout))  # type: ignore[typeddict-item]

    def port(self, id: str, port: int) -> JsonObject:
        # POST /computers/held/{id}/ports is the contract's; a server without it answers 404 "no route".
        from .._http import Exchange

        route = "POST /computers/held/{id}/ports"
        try:
            response = self.client._send(Exchange("POST", f"/computers/held/{quote(id, safe='')}/ports", route, retryable=False,  # pyright: ignore[reportPrivateUsage]
                                                  headers={"content-type": "application/json"}, body=json.dumps({"port": port}).encode()))
        except AgentRunRefused as error:
            message = str((error.error or {}).get("message", ""))
            if error.status in (404, 405) and message.startswith("no route"):
                raise NotSupportedYet("port()", "POST /computers/held/{id}/ports", "no route") from None
            raise
        return dict(json.loads(response.read()))


# ---- Processes ---------------------------------------------------------------------------------------------------------


class Process:
    """A command started on a computer. `wait()` blocks until it ends (in waits of at most 50 s each, so no request sits
    silent past a client's cut); `exit_code`, `signal`, `stdout` and `stderr` are read once it has."""

    def __init__(self, computer: "Computer", id: str, argv: Sequence[str]) -> None:
        self.computer = computer
        self.id = id
        self.argv = list(argv)
        self.running = True
        self.exit_code: Optional[int] = None
        self.signal: Optional[str] = None
        self.dropped: Dict[str, int] = {"stdout": 0, "stderr": 0}
        """The bytes of each stream the computer no longer held when it was read (it keeps each stream's last 8 MiB):
        not 0, and `stdout` or `stderr` is that stream's tail."""
        self._out: Dict[str, bytes] = {}

    def __repr__(self) -> str:
        state = "running" if self.running else f"exit_code={self.exit_code}" if self.exit_code is not None else f"signal={self.signal}"
        return f"Process({self.argv[0]!r}, id={self.id!r}, {state})"

    def poll(self) -> Optional[int]:
        """The exit code if it ended (None while it runs, or when a signal ended it), asked without waiting."""
        self._wait_once(0)
        return self.exit_code

    def wait(self, timeout: Optional[float] = None) -> "Process":
        """Wait for the end, `timeout` seconds at most (None: as long as it takes); TimeoutError past it, the process
        left running. Returns the process, both streams read and kept, so they read after its computer is released."""
        deadline = None if timeout is None else time.monotonic() + timeout
        while self.running:
            left = WAIT_SLICE_S if deadline is None else min(WAIT_SLICE_S, deadline - time.monotonic())
            if left <= 0:
                raise TimeoutError(f"{self.argv[0]} still running after {timeout} s")
            self._wait_once(left)
        self.read("stdout")
        self.read("stderr")
        return self

    def _wait_once(self, seconds: float) -> None:
        value = self.computer.call("process.wait", {"id": self.id, "timeoutMs": int(seconds * 1000)}, timeout=seconds + 15)
        self.running = bool(value.get("running"))
        if not self.running:
            self.exit_code = value.get("exitCode")
            self.signal = value.get("signal")

    def read(self, stream: str = "stdout") -> bytes:
        """Every byte of `stream` ("stdout" or "stderr") the computer still holds; once the process ended, kept. What it
        no longer held is counted in `dropped`."""
        if stream in self._out:
            return self._out[stream]
        chunks: List[bytes] = []
        offset = 0
        dropped = 0
        while True:
            value = self.computer.call("process.read", {"id": self.id, "stream": stream, "offset": offset, "maxBytes": CHUNK})
            data = base64.b64decode(value.get("data") or "")
            chunks.append(data)
            dropped += int(value.get("dropped") or 0)
            offset = int(value.get("nextOffset", offset + len(data)))
            if not data or value.get("exited") and offset >= int(value.get("size", offset)):
                break
        out = b"".join(chunks)
        self.dropped[stream] = dropped
        if not self.running:
            self._out[stream] = out
        return out

    @property
    def stdout(self) -> str:
        return self.read("stdout").decode("utf-8", "replace")

    @property
    def stderr(self) -> str:
        return self.read("stderr").decode("utf-8", "replace")

    def kill(self, signal: str = "TERM") -> None:
        """Send TERM (default), INT, HUP or KILL to the process's group."""
        self.computer.call("process.signal", {"id": self.id, "signal": signal})

    def check(self) -> "Process":
        """The process, ended with exit 0; CommandFailed otherwise."""
        if self.running:
            self.wait()
        if self.exit_code != 0:
            raise CommandFailed(self)
        return self


# ---- Computers ---------------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class _Entry:
    """One thing a push sends: its path relative to the tree (POSIX), "file", "link" or "dir", its permission bits."""

    rel: str
    path: Path
    kind: str
    mode: int


def _files_of(local: Path, ignore: Sequence[str]) -> List[_Entry]:
    """The directories, files and symlinks under `local` a push sends, sorted by path (a directory before what is in
    it); one matching an `ignore` glob (by its relative path or its own name) is left out, with everything under it. A
    symlink goes as the link, never followed; anything else (a named pipe, a socket, a device) is left out unread, as
    the computer takes none."""
    out: List[_Entry] = []

    def skipped(rel: str) -> bool:
        return any(fnmatch.fnmatchcase(rel, pattern) or fnmatch.fnmatchcase(rel.rsplit("/", 1)[-1], pattern) for pattern in ignore)

    for root, dirs, files in os.walk(local):
        base = Path(root)
        here = base.relative_to(local).as_posix()
        rel = {name: name if here == "." else f"{here}/{name}" for name in dirs + files}
        walked: List[str] = []
        for name in dirs + files:
            if skipped(rel[name]):
                continue
            info = os.lstat(base / name)
            if stat.S_ISLNK(info.st_mode):
                out.append(_Entry(rel[name], base / name, "link", 0o777))
            elif stat.S_ISDIR(info.st_mode):
                out.append(_Entry(rel[name], base / name, "dir", stat.S_IMODE(info.st_mode)))
                walked.append(name)
            elif stat.S_ISREG(info.st_mode):
                out.append(_Entry(rel[name], base / name, "file", stat.S_IMODE(info.st_mode)))
        dirs[:] = walked
    return sorted(out, key=lambda one: one.rel)


def files_hash(entries: Iterable[_Entry]) -> str:
    """sha256 over each entry's relative path, kind, mode and content (a symlink's target; a directory has none): the
    same tree, the same hash, as the TypeScript client's filesHash."""
    digest = hashlib.sha256()
    for one in entries:
        content = hashlib.sha256()
        if one.kind == "link":
            content.update(os.readlink(one.path).encode())
        elif one.kind == "file":
            with one.path.open("rb") as f:
                for piece in iter(lambda: f.read(1024 * 1024), b""):
                    content.update(piece)
        digest.update(f"{one.rel}\0{one.kind}\0{one.mode:o}\0{content.hexdigest()}\n".encode())
    return digest.hexdigest()


def tar_to(entries: Iterable[_Entry], out: Any) -> None:
    """The entries as a tar (PAX), written to `out` as it is made: each file is read in pieces, so a push holds no more
    than one piece of the tree. Every file goes as a file of its own (never a hard link, which the computer refuses),
    with its mode and mtime; owners are left out."""
    with tarfile.open(fileobj=out, mode="w|", format=tarfile.PAX_FORMAT) as archive:
        for one in entries:
            info = tarfile.TarInfo(one.rel)
            local = os.lstat(one.path)
            info.mode = one.mode
            info.mtime = int(local.st_mtime)
            if one.kind == "dir":
                info.type = tarfile.DIRTYPE
                archive.addfile(info)
            elif one.kind == "link":
                info.type = tarfile.SYMTYPE
                info.linkname = os.readlink(one.path)
                archive.addfile(info)
            else:
                info.size = local.st_size
                with one.path.open("rb") as f:
                    archive.addfile(info, f)


class _Upload:
    """What a push's tar is written to: each CHUNK of it goes to the computer as one tar.push.write, as it comes."""

    def __init__(self, send: Callable[[bytes], object]) -> None:
        self.send = send
        self.pending = bytearray()
        self.total = 0

    def write(self, data: bytes) -> int:
        piece = bytes(data)
        self.pending += piece
        self.total += len(piece)
        while len(self.pending) >= CHUNK:
            self.send(bytes(self.pending[:CHUNK]))
            del self.pending[:CHUNK]
        return len(piece)

    def finish(self) -> None:
        if self.pending:
            self.send(bytes(self.pending))
            self.pending.clear()


@dataclass(frozen=True)
class Pushed:
    """What push() sent: the tree's files_hash, how many files, the tar's bytes, and whether it was skipped as the same
    tree this handle already pushed there."""

    files_hash: str
    files: int
    """The files and symlinks it holds (its directories go too, uncounted)."""
    bytes: int
    skipped: bool


class Computer:
    """A held computer: run commands on it, move files to and from it, open a port, release it. As a context manager it
    is released on the way out, whatever ended the block."""

    def __init__(self, computers: "Computers", info: JsonObject) -> None:
        self._computers = computers
        self.info = info
        self.id: str = str(info["id"])
        self.released = False
        self._pushed: Dict[str, str] = {}

    def __repr__(self) -> str:
        return f"Computer(id={self.id!r}, provider={self.provider!r}, name={self.name!r})"

    def __enter__(self) -> "Computer":
        return self

    def __exit__(self, *exc: object) -> None:
        self.release()

    @property
    def provider(self) -> Optional[str]:
        return self.info.get("provider")

    @property
    def name(self) -> Optional[str]:
        return self.info.get("name")

    @property
    def image(self) -> Any:
        """The image it runs: a ref or id, or {ref, id} for a built one."""
        return self.info.get("image")

    @property
    def gpu(self) -> Optional[JsonObject]:
        return self.info.get("gpu")

    def refresh(self) -> JsonObject:
        """The computer as the server has it now (its state, gpu_seconds, ended_by), kept in `info`."""
        self.info = self._computers.backend.get(self.id)
        return self.info

    def call(self, method: str, params: JsonObject, timeout: float = 60.0) -> JsonObject:
        """One protocol call on the computer ("screen.shot", "files.list", ...): its value; ComputerCallError when
        the computer refuses it."""
        answer = self._computers.backend.call(self.id, method, params, timeout)
        if answer.get("ok") is True:
            value: Any = answer.get("value")
            return cast(JsonObject, value) if isinstance(value, dict) else {}
        error: JsonObject = answer.get("error") or {}
        raise ComputerCallError(method, str(error.get("code", "failed")), str(error.get("message", "")))

    def exec(self, argv: Sequence[str], *, env: Optional[Mapping[str, str]] = None, cwd: Optional[str] = None) -> Process:
        """Start `argv` (no shell: pass ["sh", "-c", "..."] for one) in the background; its Process."""
        if isinstance(argv, str) or not argv:
            raise ValueError("argv is a non-empty list of strings: the program and its arguments")
        body: JsonObject = {"argv": list(argv)}
        if env:
            body["env"] = dict(env)
        if cwd is not None:
            body["cwd"] = cwd
        started = self._computers.backend.exec(self.id, body)
        return Process(self, str(started["process_id"]), argv)

    def run(self, argv: Sequence[str], *, env: Optional[Mapping[str, str]] = None, cwd: Optional[str] = None, timeout: Optional[float] = None,
            check: bool = False) -> Process:
        """exec, then wait: the ended Process. With check=True, CommandFailed unless it exited 0. Past `timeout` seconds
        the process is killed and TimeoutError raised."""
        process = self.exec(argv, env=env, cwd=cwd)
        try:
            process.wait(timeout)
        except TimeoutError:
            process.kill("KILL")
            raise
        return process.check() if check else process

    def read(self, path: str) -> bytes:
        """The file at `path` on the computer, whole. FileNotFoundError when there is none."""
        chunks: List[bytes] = []
        offset = 0
        while True:
            try:
                value = self.call("files.read", {"path": path, "offset": offset, "length": CHUNK})
            except ComputerCallError as error:
                if error.code == "not_found":
                    raise FileNotFoundError(path) from None
                raise
            data = base64.b64decode(value.get("data") or "")
            chunks.append(data)
            offset += len(data)
            if value.get("eof") or not data:
                return b"".join(chunks)

    def write(self, path: str, data: Union[bytes, str], *, mode: Optional[int] = None) -> None:
        """Write `data` to `path` on the computer, replacing it, its directories made."""
        raw = data.encode() if isinstance(data, str) else bytes(data)
        for at in range(0, max(len(raw), 1), CHUNK):
            params: JsonObject = {"path": path, "data": base64.b64encode(raw[at:at + CHUNK]).decode()}
            if at == 0:
                params["parents"] = True
                if mode is not None:
                    params["mode"] = mode
            else:
                params["append"] = True
            self.call("files.write", params)

    def push(self, local_dir: Union[str, os.PathLike[str]], to: str, *, ignore: Sequence[str] = ()) -> Pushed:
        """Copy the tree at `local_dir` into `to` on the computer (made if missing; files there are replaced, others
        kept), its directories and modes with it. `ignore` globs leave out matching paths. A push of the same tree to
        the same place again on this handle sends nothing. The tar is sent as it is made, a piece at a time."""
        local = Path(local_dir)
        if not local.is_dir():
            raise NotADirectoryError(str(local))
        entries = _files_of(local, ignore)
        files = sum(1 for one in entries if one.kind != "dir")
        digest = files_hash(entries)
        if self._pushed.get(to) == digest:
            return Pushed(digest, files, 0, True)
        push = str(self.call("tar.push.begin", {"path": to})["id"])
        upload = _Upload(lambda piece: self.call("tar.push.write", {"id": push, "data": base64.b64encode(piece).decode()}))
        try:
            tar_to(entries, upload)
            upload.finish()
        except BaseException:
            # The computer keeps an upload open until it ends: end this one, and raise what stopped it.
            try:
                self.call("tar.push.end", {"id": push})
            except Exception:  # noqa: BLE001 - the first error is the one raised
                pass
            raise
        self.call("tar.push.end", {"id": push})
        self._pushed[to] = digest
        return Pushed(digest, files, upload.total, False)

    def port(self, port: int) -> JsonObject:
        """A URL that reaches `port` inside the computer, and how it is guarded: {url, auth}."""
        return self._computers.backend.port(self.id, port)

    def release(self) -> None:
        """Let the computer go. Again, or after the server let it go, does nothing."""
        if self.released:
            return
        try:
            answer = self._computers.backend.release(self.id)
            self.info.update({key: value for key, value in answer.items() if key not in ("id",)})
        except AgentRunRefused as error:
            if error.status not in (404, 410):
                raise
        self.released = True


def _release_quietly(computer: Computer) -> None:
    """Release on the way out of an error: every release is tried, and the error that got here is the one raised."""
    try:
        computer.release()
    except Exception:  # noqa: BLE001 - the caller raises its own error
        pass


T = TypeVar("T")


def _parallel(jobs: Sequence[Callable[[], T]]) -> List[T]:
    """Each job on its own thread; their results in order, or the first error raised once all have ended."""
    results: List[Any] = [None] * len(jobs)
    errors: List[Optional[BaseException]] = [None] * len(jobs)

    def one(index: int) -> None:
        try:
            results[index] = jobs[index]()
        except BaseException as error:  # noqa: BLE001 - handed back to the caller's thread
            errors[index] = error

    threads = [threading.Thread(target=one, args=(index,), daemon=True) for index in range(len(jobs))]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    first = next((error for error in errors if error is not None), None)
    if first is not None:
        raise first
    return results


class Computers:
    """Held computers on one server (`Computers(AgentRun(...))`), or on testing.FakeComputers' backend."""

    def __init__(self, client: Optional["AgentRun"] = None, *, backend: Optional[Backend] = None, poll_s: float = POLL_S) -> None:
        if backend is None:
            if client is None:
                from .._client import AgentRun

                client = AgentRun()
            backend = ServerBackend(client)
        self.backend: Backend = backend
        self.poll_s = poll_s

    def start(self, kind: str = "sandbox", *, gpu: Optional[str] = None, cpus: Optional[float] = None, memory_gb: Optional[float] = None,
              size: Optional[str] = None, image: Union[str, Image, None] = None, volumes: Optional[Mapping[str, str]] = None,
              name: Optional[str] = None, max_seconds: Optional[float] = None, provider: Optional[str] = None, region: Optional[str] = None,
              hold_minutes: Optional[int] = None, start_timeout: float = 900.0) -> Computer:
        """A computer up and held for you. `gpu` as "H100", "H100:4" or "H100!"; `image` a ref or id, or an Image to
        build; `volumes` {mount path: volume name}; `max_seconds` its whole lifetime, released by the server at the
        cap. A field this server does not have yet raises NotSupportedYet; no other provider or default is tried."""
        body = start_body(kind, gpu, cpus, memory_gb, size, image, volumes, name, max_seconds, provider, region, hold_minutes)
        try:
            started = self.backend.start(body, str(uuid.uuid4()))
        except AgentRunRefused as error:
            raise (not_supported(error, body) or error) from None
        # A retry under its key whose computer is up answers it: its start's id is its first attempt's.
        tried: List[JsonObject] = started.get("tried") or [{}]
        id = str(started["id"] if started.get("state") == "starting" else tried[0].get("run_id", started["id"]))
        deadline = time.monotonic() + start_timeout
        try:
            while True:
                info = self.backend.get(id)
                # A computer that ended before this read (its cap between reads, a retry onto one let go) is none up.
                if "run_status" in info and info.get("state") == "ended":
                    ended_by = info.get("ended_by")
                    raise ComputerEnded(str(info.get("id", id)), ended_by if isinstance(ended_by, str) else None)
                if "run_status" in info:
                    if name is not None:
                        info.setdefault("name", name)
                    return Computer(self, info)
                if time.monotonic() > deadline:
                    raise TimeoutError(f"computer {id} not up after {start_timeout} s; released")
                time.sleep(self.poll_s)
        except BaseException:
            # No handle reached the caller, so nothing else would release it: a failed read, the timeout, Ctrl-C.
            _release_quietly(Computer(self, {"id": id}))
            raise

    def spawn(self, count: int, kind: str = "sandbox", **start: Any) -> List[Computer]:
        """`count` computers started at once, as start() takes them; if any start fails, the others are released."""
        if count < 1:
            raise ValueError("count is 1 or more")
        name = start.pop("name", None)
        got: List[Optional[Computer]] = [None] * count

        def one(i: int) -> None:
            got[i] = self.start(kind, name=None if name is None else f"{name}-{i}", **start)

        try:
            _parallel([(lambda i=i: one(i)) for i in range(count)])
        except BaseException:
            for computer in got:
                if computer is not None:
                    _release_quietly(computer)
            raise
        return [computer for computer in got if computer is not None]

    def get(self, id: str) -> Computer:
        """The computer `id`, as a handle."""
        return Computer(self, self.backend.get(id))

    def list(self, name: Optional[str] = None) -> List[Computer]:
        """The computers held for you now, and those let go in the last day (info["state"] "ended", info["ended_by"]);
        with `name`, those started under it."""
        return [Computer(self, one) for one in self.backend.list() if name is None or one.get("name") == name]

    @staticmethod
    def gather(*processes: Process, timeout: Optional[float] = None) -> List[Process]:
        """Wait for every process at once; them, ended, in order. TimeoutError (the rest left running) past `timeout`."""
        return _parallel([(lambda p=p: p.wait(timeout)) for p in processes])
