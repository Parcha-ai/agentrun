"""FakeComputers: held computers in this process, for a launcher's tests. No network, no server, nothing billed.

    from agentrun import computers
    from agentrun.computers.testing import FakeComputers, FakeResult

    def test_launch_writes_the_receipt(tmp_path):
        with FakeComputers() as fake:
            fake.on(["python3", "/work/eval/worker.py"], lambda call: call.write("/work/out/answers.jsonl", b"{}\\n"))
            launch(out=tmp_path)                       # calls computers.start(...) as it does for real
            assert fake.starts[0]["needs"]["gpu"] == {"type": "H100", "count": 1}
            assert fake.left() == []                   # every computer it started was released

A computer is a directory: its "/" is a temporary folder, `/work` made in it, and each volume a folder of the fake's
own that every computer naming it shares (fake.volume(name)), so what one run leaves there the next one reads. A
command runs one of two ways: the first responder whose match fits its argv answers it (a FakeResult, an exit code, or
None for 0), else it runs here as a subprocess, its cwd the computer's folder for its cwd (default /work), in a process
group of its own that a signal, a release or close() ends whole. Paths inside its argv are this machine's: a command
that names a computer's path wants a responder. Files, pushes and process waits go through the same protocol calls a
server takes, under the computer's rules (a push makes only files, directories and symlinks, never through a symlink;
a stream keeps its last 8 MiB), so the SDK's chunking and waiting run as they do live.

The fake keeps the server's rules a launcher's tests rely on: a start under the same idempotency key is the same
computer; `limits.max_seconds` ends a computer at its cap (fake.advance moves the clock), its commands killed and
`ended_by` "expired"; a computer let go reads as the server reads it, state "ended" with its `ended_by` ("release" or "expired")
and run_status "cancelled", is listed a day after its end (as the server lists it), and refuses every call.
`unsupported` plays an older server that refuses some of
the contract's features ("name", "max_seconds", "volumes", "image", "port"), as NotSupportedYet."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import posixpath
import shutil
import signal as signals
import stat
import subprocess
import tarfile
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple, Union, cast

from .._errors import AgentRunRefused
from . import use
from ._core import CHUNK, Computers, JsonObject, NotSupportedYet

__all__ = ["FakeCall", "FakeComputers", "FakeResult"]


@dataclass
class FakeResult:
    """What a responder's command did: its exit code and output; `hang` keeps it running until it is signalled, its
    computer released, or the cap reached."""

    exit_code: int = 0
    stdout: Union[bytes, str] = b""
    stderr: Union[bytes, str] = b""
    hang: bool = False


@dataclass
class FakeCall:
    """A command a responder answers: its argv, env and cwd as exec gave them, and its computer's files."""

    argv: List[str]
    env: Dict[str, str]
    cwd: str
    computer_id: str
    machine: "_Machine"

    def path(self, path: str) -> Path:
        """The folder here that is `path` on the computer."""
        return self.machine.path(path)

    def read(self, path: str) -> bytes:
        return self.machine.path(path).read_bytes()

    def write(self, path: str, data: Union[bytes, str]) -> None:
        target = self.machine.path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data.encode() if isinstance(data, str) else data)


Responder = Callable[[FakeCall], Union[FakeResult, int, None]]
Match = Union[Sequence[str], Callable[[List[str]], bool]]

_FIELDS = {"name": ("name", "not_allowed"), "max_seconds": ("limits", "not_allowed"), "volumes": ("needs.volumes", "not_allowed"), "image": ("needs.image", "wrong_type")}


RING_BYTES = 8 << 20
"""What the computer keeps of each stream of a command: its last 8 MiB. A read from before them says how many bytes it
no longer holds (`dropped`), as the computer does."""

MAX_PUSHES = 8
"""How many uploads (tar.push.begin, not yet ended) the computer keeps open at once."""

ENDED_LISTED_S = 24 * 3600
MAX_SECONDS = 24 * 3600
"""How long a computer let go is still listed after its end, as the server lists it: a day."""

_SIGNALS = {"TERM": signals.SIGTERM, "INT": signals.SIGINT, "HUP": signals.SIGHUP, "KILL": signals.SIGKILL}


class _Process:
    def __init__(self, popen: Optional["subprocess.Popen[bytes]"], out: Path, result: Optional[FakeResult]) -> None:
        self.popen = popen
        self.out = out
        self.result = result
        self.signal: Optional[str] = None
        self.ended = threading.Event()
        if result is not None:
            for stream in ("stdout", "stderr"):
                given = getattr(result, stream)
                (out / stream).write_bytes(given.encode() if isinstance(given, str) else given)
            if not result.hang:
                self.ended.set()

    def wait(self, seconds: float) -> JsonObject:
        if self.popen is not None:
            try:
                code = self.popen.wait(timeout=max(seconds, 0))
            except subprocess.TimeoutExpired:
                return {"running": True, "exitCode": None, "signal": None}
            return {"running": False, "exitCode": code if code >= 0 else None, "signal": None if code >= 0 else signals.Signals(-code).name[3:]}
        if not self.ended.wait(timeout=max(seconds, 0)):
            return {"running": True, "exitCode": None, "signal": None}
        assert self.result is not None
        return {"running": False, "exitCode": None if self.signal else self.result.exit_code, "signal": self.signal}

    def kill(self, name: str) -> None:
        """Send `name` to the command's group, as the computer does (a responder's command just ends by it). KILL
        returns once the whole group has ended."""
        if self.popen is None:
            if not self.ended.is_set():
                self.signal = name
                self.ended.set()
            return
        try:
            os.killpg(self.popen.pid, _SIGNALS[name])
        except ProcessLookupError:
            return
        if name == "KILL":
            self.popen.wait()
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                try:
                    os.killpg(self.popen.pid, 0)
                except ProcessLookupError:
                    return
                time.sleep(0.01)

    def stop(self) -> None:
        """End the command and everything it started in its group, the leader gone or not."""
        if self.popen is not None or self.running():
            self.kill("KILL")

    def running(self) -> bool:
        return self.popen.poll() is None if self.popen is not None else not self.ended.is_set()


class _Machine:
    def __init__(self, id: str, root: Path, info: JsonObject, born: float) -> None:
        self.id = id
        self.root = root
        self.info = info
        self.born = born
        self.processes: Dict[str, _Process] = {}
        self.pushes: Dict[str, Tuple[str, Path]] = {}
        self.uploads = 0
        self.ended_at: Optional[float] = None
        """When it ended, on the fake's clock; None while it is held."""

    def path(self, path: str) -> Path:
        clean = posixpath.normpath(posixpath.join("/work", path))
        return self.root / clean.lstrip("/")


class _FakeBackend:
    def __init__(self, unsupported: Iterable[str]) -> None:
        self.unsupported = frozenset(unsupported)
        unknown = self.unsupported - {*_FIELDS, "port"}
        if unknown:
            raise ValueError(f"unsupported names {sorted(unknown)}: only name, max_seconds, volumes, image and port")
        self.root = Path(tempfile.mkdtemp(prefix="agentrun-fake-computers-"))
        self.starts: List[JsonObject] = []
        self.execs: List[JsonObject] = []
        self.calls: List[Tuple[str, str, JsonObject]] = []
        self.responders: List[Tuple[Match, Responder]] = []
        self.machines: Dict[str, _Machine] = {}
        self.keys: Dict[str, str] = {}
        self.offset = 0.0
        self.lock = threading.Lock()

    def now(self) -> float:
        return time.monotonic() + self.offset

    def volume(self, name: str) -> Path:
        path = self.root / "volumes" / name
        path.mkdir(parents=True, exist_ok=True)
        return path

    # ---- the routes

    def start(self, body: JsonObject, idempotency_key: str) -> JsonObject:
        with self.lock:
            return self._start(body, idempotency_key)

    def _start(self, body: JsonObject, idempotency_key: str) -> JsonObject:
        fake = self
        fake.starts.append(json.loads(json.dumps(body)))
        refused = [field for feature, field in _FIELDS.items() if feature in fake.unsupported and self._asks(body, feature)]
        if refused:
            error = {"code": "input_invalid", "message": "the request is not valid", "fields": [{"field": f, "reason": r, "message": f"The body keeps no field {f}."} for f, r in refused]}
            raise AgentRunRefused("POST /computers/held", 422, "input_invalid", error)
        seconds = body.get("limits", {}).get("max_seconds", MAX_SECONDS)
        if not 1 <= seconds <= MAX_SECONDS or int(seconds) != seconds:
            raise AgentRunRefused("POST /computers/held", 422, "input_invalid", {"code": "input_invalid", "message": f"limits.max_seconds must be a whole number from 1 to {MAX_SECONDS}"})
        if idempotency_key in fake.keys:
            return {"id": fake.keys[idempotency_key], "kind": body["kind"], "state": "starting", "provider": "fake", "tried": []}
        id = f"fake-{len(fake.machines) + 1}"
        root = fake.root / "computers" / id
        (root / "work").mkdir(parents=True)
        needs: JsonObject = body.get("needs", {})
        for at, volume in needs.get("volumes", {}).items():
            mount = root / posixpath.normpath(at).lstrip("/")
            mount.parent.mkdir(parents=True, exist_ok=True)
            mount.symlink_to(fake.volume(volume), target_is_directory=True)
        image: Any = needs.get("image")
        if isinstance(image, dict):
            spec = cast(JsonObject, image)
            image = {"ref": spec.get("from"), "id": "fake-im-" + hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()[:16]}
        info: JsonObject = {"id": id, "provider": "fake", "kind": body["kind"], "state": "started", "until": None, "image": image,
                            "gpu": needs.get("gpu"), "size": None, "size_file": None, "run_status": "running", "gpu_seconds": 0}
        if "name" in body:
            info["name"] = body["name"]
        info["limits"] = {"max_seconds": seconds}
        info["expires_at"] = datetime.fromtimestamp(time.time() + fake.offset + seconds, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        fake.machines[id] = _Machine(id, root, info, fake.now())
        fake.keys[idempotency_key] = id
        return {"id": id, "kind": body["kind"], "state": "starting", "provider": "fake", "tried": []}

    @staticmethod
    def _asks(body: JsonObject, feature: str) -> bool:
        needs = body.get("needs", {})
        return {"name": "name" in body, "max_seconds": "limits" in body, "volumes": "volumes" in needs, "image": isinstance(needs.get("image"), dict)}[feature]

    def get(self, id: str) -> JsonObject:
        return dict(self._machine(id, route="GET /computers/held/{id}", live=False).info)

    def list(self) -> List[JsonObject]:
        # As the server lists them: each held, and each let go in the last day (ENDED_LISTED_S), on the fake's clock.
        listed = [self.tick(one) for one in list(self.machines.values())]
        return [dict(one.info) for one in listed if one.ended_at is None or self.now() - one.ended_at <= ENDED_LISTED_S]

    def release(self, id: str) -> JsonObject:
        machine = self._machine(id, route="DELETE /computers/held/{id}", live=False)
        self._end(machine, "release")
        return {"id": id, "released": True, "run_status": machine.info["run_status"], "ended_by": machine.info["ended_by"]}

    def exec(self, id: str, body: JsonObject) -> JsonObject:
        machine = self._machine(id, route="POST /computers/held/{id}/exec")
        argv: List[str] = list(body["argv"])
        env: Dict[str, str] = dict(body.get("env", {}))
        cwd: str = body.get("cwd", "/work")
        pid = f"p{len(machine.processes) + 1}"
        out = self.root / "processes" / id / pid
        out.mkdir(parents=True)
        responder = next((fn for match, fn in self.responders if (match(argv) if callable(match) else argv[:len(match)] == list(match))), None)
        if responder is not None:
            answered = responder(FakeCall(argv, env, cwd, id, machine))
            result = answered if isinstance(answered, FakeResult) else FakeResult(exit_code=answered or 0)
            machine.processes[pid] = _Process(None, out, result)
        else:
            here = machine.path(cwd)
            here.mkdir(parents=True, exist_ok=True)
            with (out / "stdout").open("wb") as stdout, (out / "stderr").open("wb") as stderr:
                popen = subprocess.Popen(argv, cwd=here, env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(machine.path("/work")), **env},
                                         stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr, start_new_session=True)
            machine.processes[pid] = _Process(popen, out, None)
        self.execs.append({"id": id, "argv": argv, "env": env, "cwd": cwd})
        return {"id": id, "process_id": pid, "pid": None}

    def call(self, id: str, method: str, params: JsonObject, timeout: float) -> JsonObject:
        machine = self._machine(id, route="POST /computers/held/{id}/call")
        self.calls.append((id, method, params))
        handler: Optional[Callable[[_Machine, JsonObject], JsonObject]] = getattr(self, "_" + method.replace(".", "_"), None)
        if handler is None:
            return {"ok": False, "error": {"code": "unsupported", "message": f"the fake has no {method}"}}
        try:
            return {"ok": True, "value": handler(machine, params)}
        except _Refused as error:
            return {"ok": False, "error": {"code": error.code, "message": str(error)}}

    def port(self, id: str, port: int) -> JsonObject:
        self._machine(id, route="POST /computers/held/{id}/ports")
        if "port" in self.unsupported:
            raise NotSupportedYet("port()", "POST /computers/held/{id}/ports", "no route")
        # A name under .invalid (RFC 2606): the fake opens nothing, and no URL it gives reaches anything.
        return {"url": f"https://{id}-{port}.fake.invalid/", "auth": {"kind": "none"}}

    # ---- protocol calls

    def _files_read(self, machine: _Machine, params: JsonObject) -> JsonObject:
        path = machine.path(params["path"])
        if not path.is_file():
            raise _Refused("not_found", f"no file {params['path']}")
        data = path.read_bytes()
        offset = int(params.get("offset", 0))
        piece = data[offset:offset + min(int(params.get("length", CHUNK)), CHUNK)]
        return {"data": base64.b64encode(piece).decode(), "eof": offset + len(piece) >= len(data), "size": len(data)}

    def _files_write(self, machine: _Machine, params: JsonObject) -> JsonObject:
        path = machine.path(params["path"])
        if params.get("parents"):
            path.parent.mkdir(parents=True, exist_ok=True)
        elif not path.parent.is_dir():
            raise _Refused("not_found", f"no directory for {params['path']}")
        with path.open("ab" if params.get("append") else "wb") as f:
            f.write(base64.b64decode(params["data"]))
        if "mode" in params:
            path.chmod(int(params["mode"]))
        return {"size": path.stat().st_size}

    def _tar_push_begin(self, machine: _Machine, params: JsonObject) -> JsonObject:
        if len(machine.pushes) >= MAX_PUSHES:
            raise _Refused("limit", f"a connection has at most {MAX_PUSHES} pushes open: end one first")
        machine.uploads += 1
        push = f"t{machine.uploads}"
        spool = self.root / "uploads" / machine.id / push
        spool.parent.mkdir(parents=True, exist_ok=True)
        spool.write_bytes(b"")
        machine.pushes[push] = (params["path"], spool)
        return {"id": push}

    def _tar_push_write(self, machine: _Machine, params: JsonObject) -> JsonObject:
        with machine.pushes[self._push(machine, params)][1].open("ab") as f:
            f.write(base64.b64decode(params["data"]))
        return {}

    def _tar_push_end(self, machine: _Machine, params: JsonObject) -> JsonObject:
        at, spool = machine.pushes.pop(self._push(machine, params))
        target = machine.path(at)
        target.mkdir(parents=True, exist_ok=True)
        try:
            with spool.open("rb") as f, tarfile.open(fileobj=f, mode="r|") as archive:
                return {"entries": _extract(archive, Path(os.path.realpath(target)))}
        except tarfile.TarError as error:
            raise _Refused("invalid", f"the archive cannot be read: {error}") from None
        finally:
            spool.unlink()

    @staticmethod
    def _push(machine: _Machine, params: JsonObject) -> str:
        if params["id"] not in machine.pushes:
            raise _Refused("not_found", f"no push {params['id']!r} on this connection: it ended, failed, or was never begun")
        return str(params["id"])

    def _process_wait(self, machine: _Machine, params: JsonObject) -> JsonObject:
        return self._process(machine, params).wait(int(params["timeoutMs"]) / 1000)

    def _process_read(self, machine: _Machine, params: JsonObject) -> JsonObject:
        process = self._process(machine, params)
        data = (process.out / params["stream"]).read_bytes()
        # The computer keeps a stream's last RING_BYTES: a read from before them starts at the first it holds.
        held = max(len(data) - RING_BYTES, 0)
        offset = max(int(params["offset"]), held)
        piece = data[offset:offset + min(int(params.get("maxBytes", CHUNK)), CHUNK)]
        return {"data": base64.b64encode(piece).decode(), "nextOffset": offset + len(piece), "dropped": offset - int(params["offset"]),
                "exited": not process.running() and offset + len(piece) >= len(data), "size": len(data)}

    def _process_signal(self, machine: _Machine, params: JsonObject) -> JsonObject:
        self._process(machine, params).kill(params["signal"])
        return {}

    # ---- state

    def _process(self, machine: _Machine, params: JsonObject) -> _Process:
        found = machine.processes.get(params["id"])
        if found is None:
            raise _Refused("not_found", f"no process {params['id']}")
        return found

    def _machine(self, id: str, route: str, live: bool = True) -> _Machine:
        machine = self.machines.get(id)
        if machine is None:
            raise AgentRunRefused(route, 404, "not_found", {"code": "not_found", "message": f"no computer {id}"})
        self.tick(machine)
        if live and machine.info["state"] == "ended":
            raise AgentRunRefused(route, 410, "gone", {"code": "gone", "message": f"computer {id} was let go ({machine.info['ended_by']})"})
        return machine

    def tick(self, machine: _Machine) -> _Machine:
        """The cap and gpu_seconds, as of the fake's clock."""
        if machine.info["state"] == "ended":
            return machine
        alive = self.now() - machine.born
        cap = machine.info["limits"]["max_seconds"]
        if alive >= cap:
            alive = cap
            self._end(machine, "expired", machine.born + cap)
        machine.info["gpu_seconds"] = int(alive) * (machine.info["gpu"] or {"count": 0})["count"]
        return machine

    def _end(self, machine: _Machine, why: str, at: Optional[float] = None) -> None:
        if machine.info["state"] == "ended":
            return
        for process in machine.processes.values():
            process.stop()
        machine.ended_at = self.now() if at is None else at
        machine.info.update(state="ended", until=None, run_status="cancelled", ended_by=why)


class _Refused(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


_KINDS = {tarfile.REGTYPE: "file", tarfile.AREGTYPE: "file", tarfile.DIRTYPE: "dir", tarfile.SYMTYPE: "link"}


def _extract(archive: tarfile.TarFile, root: Path) -> int:
    """tar.push.end's extraction, the computer's rules: only files, directories and symlinks; no entry outside `root`,
    and nothing written through a symlink (a file or link replaces what is there by a rename, never following it); a
    directory's mode applied once the archive ends. The count of entries written."""
    entries = 0
    dirs: Dict[Path, int] = {}
    try:
        for member in archive:
            kind = _KINDS.get(member.type)
            if kind is None:
                raise _Refused("invalid", f"entry {member.name!r} has type {member.type.decode()!r}: a push makes only files, directories and symlinks")
            if member.name.startswith("/") or ".." in member.name.split("/"):
                raise _Refused("denied", f"entry {member.name!r} is outside the target directory")
            name = posixpath.normpath(member.name)
            if name == ".":
                continue
            parts = name.split("/")
            parent = root
            for part in parts[:-1]:
                parent = parent / part
                try:
                    on_way = os.lstat(parent)
                except FileNotFoundError:
                    parent.mkdir(mode=0o755)
                    parent.chmod(0o755)
                    continue
                if not stat.S_ISDIR(on_way.st_mode):
                    raise _Refused("denied", f"entry {member.name!r} is outside the target directory: a symlink or a file is on its way")
            leaf = parent / parts[-1]
            try:
                there: Optional[os.stat_result] = os.lstat(leaf)
            except FileNotFoundError:
                there = None
            if there is not None and stat.S_ISDIR(there.st_mode) != (kind == "dir"):
                raise _Refused("exists", f"entry {member.name!r} meets a {'directory' if stat.S_ISDIR(there.st_mode) else 'file'} already there")
            perm = member.mode & 0o777
            if kind == "dir":
                if there is None:
                    leaf.mkdir(mode=0o700)
                leaf.chmod(perm | 0o700)
                dirs[leaf] = perm
            else:
                temp = parent / f".fake-tmp-{uuid.uuid4().hex}"
                if kind == "link":
                    os.symlink(member.linkname, temp)
                else:
                    source = archive.extractfile(member)
                    assert source is not None
                    with temp.open("xb") as out:
                        shutil.copyfileobj(source, out)
                    temp.chmod(perm)
                    os.utime(temp, (member.mtime, member.mtime))
                os.replace(temp, leaf)
            entries += 1
    finally:
        for path in sorted(dirs, key=lambda one: -len(one.parts)):
            path.chmod(dirs[path])
    return entries


class FakeComputers(Computers):
    """Computers in this process (see the module's words). As a context manager it is what agentrun.computers' module
    functions use inside the block, and its folders are removed after it; nothing it started is released for you, so
    `left()` says what a launcher forgot."""

    def __init__(self, *, unsupported: Iterable[str] = ()) -> None:
        fake = _FakeBackend(unsupported)
        super().__init__(backend=fake, poll_s=0)
        self._fake = fake
        self.unsupported = fake.unsupported
        self.root = fake.root
        self.starts = fake.starts
        """Every start body sent, as the server would get it."""
        self.execs = fake.execs
        """Every command started: {id, argv, env, cwd}."""
        self.calls = fake.calls
        """Every protocol call: (computer id, method, params)."""
        self._using: Any = None

    def on(self, match: Match, responder: Responder) -> "FakeComputers":
        """Answer the commands whose argv starts with `match` (or for which `match(argv)` is true) with `responder`,
        before any responder added after it."""
        self._fake.responders.append((match, responder))
        return self

    def advance(self, seconds: float) -> None:
        """Move the fake's clock on: a computer past its max_seconds ends at its next touch."""
        self._fake.offset += seconds

    def volume(self, name: str) -> Path:
        """The folder here that is volume `name`, shared by every computer that mounts it."""
        return self._fake.volume(name)

    def path(self, id: str, path: str) -> Path:
        """The folder here that is `path` on computer `id`."""
        return self._fake.machines[id].path(path)

    def running(self, id: str) -> List[str]:
        """The process ids still running on computer `id`."""
        return [pid for pid, process in self._fake.machines[id].processes.items() if process.running()]

    def left(self) -> List[str]:
        """The computers started and not released (by the launcher, or by their cap)."""
        return [id for id, machine in self._fake.machines.items() if self._fake.tick(machine).info["state"] != "ended"]

    def close(self) -> None:
        """Kill what still runs (each command's whole group) and remove the fake's folders."""
        for machine in self._fake.machines.values():
            for process in machine.processes.values():
                process.stop()
        shutil.rmtree(self.root, ignore_errors=True)

    def __enter__(self) -> "FakeComputers":
        self._using = use(self)
        self._using.__enter__()
        return self

    def __exit__(self, *exc: Any) -> None:
        try:
            self._using.__exit__(None, None, None)
        finally:
            self.close()
