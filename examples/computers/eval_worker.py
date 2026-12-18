"""The part of the eval job that runs on the computer: answers every item and writes answers.jsonl and a receipt with
its sha256. A stand-in for a real GPU worker (it loads no model), so the launcher and its tests have something to run.

    python3 eval_worker.py ARM OUT_DIR
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path


def main(arm: str, out: Path) -> None:
    here = Path(__file__).resolve().parent
    items = [json.loads(line) for line in (here / "items.jsonl").read_text().splitlines() if line.strip()]
    answers = "".join(json.dumps({"id": item["id"], "arm": arm, "answer": "A"}) + "\n" for item in items).encode()
    out.mkdir(parents=True, exist_ok=True)
    with (out / "answers.jsonl").open("xb") as f:
        f.write(answers)
    receipt = {"arm": arm, "items": len(items), "answers_sha256": hashlib.sha256(answers).hexdigest()}
    with (out / "receipt.json").open("x") as f:
        json.dump(receipt, f)


if __name__ == "__main__":
    main(sys.argv[1], Path(sys.argv[2]))
