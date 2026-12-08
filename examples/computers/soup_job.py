"""A GPU launcher kept in git with its tests: one bounded run of a "soup" arm on a held H100.

Before anything starts it checks the approval (the sha256 of the preregistration the run was approved under) and that
no output is there yet. Then it takes one computer:
- a pinned image;
- the model cache volume;
- an H100, and a lifetime cap the server enforces whatever happens to this process.

It pushes this directory, runs the worker under the cap less startup and drain, and reads the letters and their
receipt back. It refuses letters whose sha256 is not the receipt's. It writes outputs once (an existing file is an
error, never overwritten), and the receipt gains the computer's id, the approval, the head and the GPU-seconds used.
The computer is released on any exit: the block's end, an exception, Ctrl-C, or SIGTERM/SIGHUP (turned into an exit).

    SOUP_GO=<prereg sha256> python soup_job.py --arm s2 --out runs/s2 --head $(git rev-parse HEAD) --image im-... --prereg PREREG.md

Its tests (test_soup_job.py) run it on agentrun.computers.testing.FakeComputers: no network, no GPU.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import signal
import sys
from pathlib import Path
from typing import Any, Dict

from agentrun import computers

HERE = Path(__file__).resolve().parent
ARMS: Dict[str, float] = {"ha": 440, "s2": 3380, "s3": 3380}
"""Each arm's cap in H100-seconds: the computer's whole lifetime."""
STARTUP, DRAIN = 60, 17
"""Seconds of the cap kept for the computer to come up, and for the results to come back."""
VOLUME, MOUNT = "model-cache", "/mnt/cache"
GPU = "H100!"


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def launch(arm: str, out: Path, *, head: str, image: str, prereg: Path, approval: str) -> Dict[str, Any]:
    """Run arm `arm` once, its outputs written to `out` (a directory that exists); the receipt."""
    if arm not in ARMS:
        raise ValueError(f"no arm {arm}: {sorted(ARMS)}")
    if approval != sha256(prereg.read_bytes()):
        raise ValueError("wrong approval: SOUP_GO is not the preregistration's sha256")
    for name in ("computer-id", "letters.jsonl", "receipt.json"):
        if (out / name).exists():
            raise FileExistsError(f"{out / name} is there: outputs are written once")
    cap = ARMS[arm]
    with computers.start(gpu=GPU, cpus=8, memory_gb=32, image=image, volumes={MOUNT: VOLUME}, name=f"soup-{arm}", max_seconds=cap) as c:
        with (out / "computer-id").open("x") as f:
            f.write(c.id + "\n")
        c.push(HERE, "/work/soup", ignore=["__pycache__", "*.pyc", "test_*"])
        # Paths relative to cwd, so the fake runs the same argv in its folder for /work/soup.
        worker = c.run(["python3", "soup_worker.py", arm, "../out"], cwd="/work/soup", env={"HF_HOME": f"{MOUNT}/hf"}, timeout=cap - STARTUP - DRAIN)
        if worker.exit_code != 0:
            raise RuntimeError(f"{arm} worker failed (exit {worker.exit_code}): {worker.stderr[-2000:]}")
        letters = c.read("/work/out/letters.jsonl")
        receipt: Dict[str, Any] = json.loads(c.read("/work/out/receipt.json"))
        used = c.refresh().get("gpu_seconds")
    if sha256(letters) != receipt.get("letters_sha256") or receipt.get("arm") != arm:
        raise ValueError("output checksum mismatch")
    with (out / "letters.jsonl").open("xb") as f:
        f.write(letters)
    receipt.update(computer_id=c.id, prereg_sha256=approval, head=head, cap_h100_s=cap, gpu_seconds=used)
    with (out / "receipt.json").open("x") as f:
        json.dump(receipt, f, indent=2)
    return receipt


def _exit_on(signum: int, frame: Any) -> None:
    raise SystemExit(128 + signum)


def main(argv: Any = None) -> int:
    parser = argparse.ArgumentParser(description="Run one soup arm on a held H100, once.")
    parser.add_argument("--arm", required=True, choices=sorted(ARMS))
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--head", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--prereg", required=True, type=Path)
    args = parser.parse_args(argv)
    for one in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(one, _exit_on)
    receipt = launch(args.arm, args.out, head=args.head, image=args.image, prereg=args.prereg, approval=os.environ.get("SOUP_GO", ""))
    print(json.dumps(receipt))
    return 0


if __name__ == "__main__":
    sys.exit(main())
