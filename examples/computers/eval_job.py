"""A GPU launcher kept in git with its tests: one bounded run of an eval arm on a held H100.

Before anything starts it checks the approval (the sha256 of the approval file the run was approved under) and that
no output is there yet. Then it takes one computer:
- a pinned image;
- the model cache volume;
- an H100, and a lifetime cap the server enforces whatever happens to this process.

It pushes this directory, runs the worker under the cap less startup and drain, and reads the answers and their
receipt back. It refuses answers whose sha256 is not the receipt's. It writes outputs once (an existing file is an
error, never overwritten), and the receipt gains the computer's id, the approval, the head and the GPU-seconds used.
The computer is released on any exit: the block's end, an exception, Ctrl-C, or SIGTERM/SIGHUP (turned into an exit).

    EVAL_APPROVAL=<approval sha256> python eval_job.py --arm variant --out runs/variant --head $(git rev-parse HEAD) --image im-... --approval-file APPROVAL.md

Its tests (test_eval_job.py) run it on agentrun.computers.testing.FakeComputers: no network, no GPU.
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
ARMS: Dict[str, float] = {"baseline": 600, "variant": 1800}
"""Each arm's cap in GPU-seconds: the computer's whole lifetime."""
STARTUP, DRAIN = 60, 17
"""Seconds of the cap kept for the computer to come up, and for the results to come back."""
VOLUME, MOUNT = "model-cache", "/mnt/cache"
GPU = "H100!"


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def launch(arm: str, out: Path, *, head: str, image: str, approval_file: Path, approval: str) -> Dict[str, Any]:
    """Run arm `arm` once, its outputs written to `out` (a directory that exists); the receipt."""
    if arm not in ARMS:
        raise ValueError(f"no arm {arm}: {sorted(ARMS)}")
    if approval != sha256(approval_file.read_bytes()):
        raise ValueError("wrong approval: EVAL_APPROVAL is not the approval file's sha256")
    for name in ("computer-id", "answers.jsonl", "receipt.json"):
        if (out / name).exists():
            raise FileExistsError(f"{out / name} is there: outputs are written once")
    cap = ARMS[arm]
    with computers.start(gpu=GPU, cpus=8, memory_gb=32, image=image, volumes={MOUNT: VOLUME}, name=f"eval-{arm}", max_seconds=cap) as c:
        with (out / "computer-id").open("x") as f:
            f.write(c.id + "\n")
        c.push(HERE, "/work/eval", ignore=["__pycache__", "*.pyc", "test_*"])
        # Paths relative to cwd, so the fake runs the same argv in its folder for /work/eval.
        worker = c.run(["python3", "eval_worker.py", arm, "../out"], cwd="/work/eval", env={"HF_HOME": f"{MOUNT}/hf"}, timeout=cap - STARTUP - DRAIN)
        if worker.exit_code != 0:
            raise RuntimeError(f"{arm} worker failed (exit {worker.exit_code}): {worker.stderr[-2000:]}")
        answers = c.read("/work/out/answers.jsonl")
        receipt: Dict[str, Any] = json.loads(c.read("/work/out/receipt.json"))
        used = c.refresh().get("gpu_seconds")
    if sha256(answers) != receipt.get("answers_sha256") or receipt.get("arm") != arm:
        raise ValueError("output checksum mismatch")
    with (out / "answers.jsonl").open("xb") as f:
        f.write(answers)
    receipt.update(computer_id=c.id, approval_sha256=approval, head=head, cap_gpu_s=cap, gpu_seconds=used)
    with (out / "receipt.json").open("x") as f:
        json.dump(receipt, f, indent=2)
    return receipt


def _exit_on(signum: int, frame: Any) -> None:
    raise SystemExit(128 + signum)


def main(argv: Any = None) -> int:
    parser = argparse.ArgumentParser(description="Run one eval arm on a held H100, once.")
    parser.add_argument("--arm", required=True, choices=sorted(ARMS))
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--head", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--approval-file", required=True, type=Path)
    args = parser.parse_args(argv)
    for one in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(one, _exit_on)
    receipt = launch(args.arm, args.out, head=args.head, image=args.image, approval_file=args.approval_file, approval=os.environ.get("EVAL_APPROVAL", ""))
    print(json.dumps(receipt))
    return 0


if __name__ == "__main__":
    sys.exit(main())
