"""Held computers from a Python launcher: start one (a GPU, an image, volumes, a lifetime cap), push code to it, run
commands, read results back, release it, with a launcher's tests run on testing.FakeComputers and no network.

    from agentrun import computers

    with computers.start(gpu="H100!", cpus=8, memory_gb=32, image="im-...", volumes={"/mnt/cache": "my-cache"},
                         name="eval-variant", max_seconds=3600) as c:
        c.push("recipe/eval", "/work/eval", ignore=["__pycache__"])
        p = c.run(["python3", "/work/eval/worker.py"], cwd="/work", timeout=3300, check=True)
        receipt = c.read("/work/out/receipt.json")

The module's functions use one Computers on AgentRun() (AGENTRUN_BASE_URL and AGENTRUN_API_KEY), made on first use;
`use()` puts another in its place (testing.FakeComputers does, as a context manager)."""

from __future__ import annotations

import builtins
from contextlib import contextmanager
from typing import Any, Generator, Mapping, Optional, Union

from ._core import (
    CommandFailed,
    Computer,
    ComputerCallError,
    ComputerEnded,
    Computers,
    Image,
    NotSupportedYet,
    Process,
    Pushed,
    gpu_of,
)

__all__ = [
    "CommandFailed",
    "Computer",
    "ComputerCallError",
    "ComputerEnded",
    "Computers",
    "Image",
    "NotSupportedYet",
    "Process",
    "Pushed",
    "gather",
    "get",
    "gpu_of",
    "list",
    "spawn",
    "start",
    "use",
]

_current: Optional[Computers] = None


def default() -> Computers:
    """The Computers the module's functions use."""
    global _current
    if _current is None:
        _current = Computers()
    return _current


@contextmanager
def use(computers: Computers) -> Generator[Computers, None, None]:
    """The module's functions on `computers` inside the block, on what they were before after it."""
    global _current
    before = _current
    _current = computers
    try:
        yield computers
    finally:
        _current = before


def start(kind: str = "sandbox", *, gpu: Optional[str] = None, cpus: Optional[float] = None, memory_gb: Optional[float] = None,
          size: Optional[str] = None, image: Union[str, Image, None] = None, volumes: Optional[Mapping[str, str]] = None, name: Optional[str] = None,
          max_seconds: Optional[float] = None, provider: Optional[str] = None, region: Optional[str] = None, hold_minutes: Optional[int] = None,
          start_timeout: float = 900.0) -> Computer:
    """Computers.start on the module's Computers."""
    return default().start(kind, gpu=gpu, cpus=cpus, memory_gb=memory_gb, size=size, image=image, volumes=volumes, name=name, max_seconds=max_seconds,
                           provider=provider, region=region, hold_minutes=hold_minutes, start_timeout=start_timeout)


def spawn(count: int, kind: str = "sandbox", **start: Any) -> builtins.list[Computer]:
    """Computers.spawn on the module's Computers."""
    return default().spawn(count, kind, **start)


def get(id: str) -> Computer:
    """Computers.get on the module's Computers."""
    return default().get(id)


def list(name: Optional[str] = None) -> builtins.list[Computer]:
    """Computers.list on the module's Computers."""
    return default().list(name)


def gather(*processes: Process, timeout: Optional[float] = None) -> builtins.list[Process]:
    """Wait for every process at once; them, ended, in order."""
    return Computers.gather(*processes, timeout=timeout)
