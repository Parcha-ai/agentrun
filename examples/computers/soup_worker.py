"""The part of the soup job that runs on the computer: answers every panel item and writes letters.jsonl and a receipt
with its sha256. A stand-in for a real GPU worker (it loads no model), so the launcher and its tests have something to run.

    python3 soup_worker.py ARM OUT_DIR
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path


def main(arm: str, out: Path) -> None:
    here = Path(__file__).resolve().parent
    items = [json.loads(line) for line in (here / "panel.jsonl").read_text().splitlines() if line.strip()]
    letters = "".join(json.dumps({"id": item["id"], "arm": arm, "letter": "A"}) + "\n" for item in items).encode()
    out.mkdir(parents=True, exist_ok=True)
    with (out / "letters.jsonl").open("xb") as f:
        f.write(letters)
    receipt = {"arm": arm, "items": len(items), "letters_sha256": hashlib.sha256(letters).hexdigest()}
    with (out / "receipt.json").open("x") as f:
        json.dump(receipt, f)


if __name__ == "__main__":
    main(sys.argv[1], Path(sys.argv[2]))
