"""eval_job on agentrun.computers.testing.FakeComputers: the real worker runs in the fake's folder, so these are the
launcher's checks end to end with no network and no GPU.

    python -m unittest discover -s examples/computers
"""

from __future__ import annotations

import hashlib
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[1] / "python")]

import eval_job  # noqa: E402

from agentrun.computers import NotSupportedYet  # noqa: E402
from agentrun.computers.testing import FakeCall, FakeComputers, FakeResult  # noqa: E402

HEAD = "a" * 40


class EvalJobTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        self.out = tmp / "out"
        self.out.mkdir()
        self.approval_file = tmp / "APPROVAL.md"
        self.approval_file.write_text("Arms baseline and variant; answers scored against the items.\n")
        self.approval = hashlib.sha256(self.approval_file.read_bytes()).hexdigest()

    def launch(self, arm: str = "variant", approval: str = "") -> Dict[str, Any]:
        return eval_job.launch(arm, self.out, head=HEAD, image="im-pinned", approval_file=self.approval_file, approval=approval or self.approval)

    def test_one_arm_runs_on_an_h100_under_its_cap_and_writes_its_receipt_once(self) -> None:
        with FakeComputers() as fake:
            receipt = self.launch()
            self.assertEqual(fake.starts, [{"kind": "sandbox", "wait": False, "needs": {"gpu": {"type": "H100", "count": 1}, "cpus": 8, "memory_gb": 32,
                                            "image": "im-pinned", "volumes": {"/mnt/cache": "model-cache"}}, "name": "eval-variant", "limits": {"max_seconds": 1800}}])
            self.assertEqual(fake.left(), [], "released")
            pushed = {p.name for p in fake.path("fake-1", "/work/eval").iterdir()}
            self.assertIn("eval_worker.py", pushed)
            self.assertNotIn("test_eval_job.py", pushed, "tests stay here")
            self.assertEqual(fake.execs[0]["argv"], ["python3", "eval_worker.py", "variant", "../out"])
        answers = (self.out / "answers.jsonl").read_bytes()
        self.assertEqual(len(answers.splitlines()), 2)
        self.assertEqual(receipt["answers_sha256"], hashlib.sha256(answers).hexdigest())
        self.assertEqual(json.loads((self.out / "receipt.json").read_text()), receipt)
        self.assertEqual((receipt["computer_id"], receipt["head"], receipt["approval_sha256"], receipt["cap_gpu_s"]), ("fake-1", HEAD, self.approval, 1800))
        self.assertEqual((self.out / "computer-id").read_text(), "fake-1\n")
        with FakeComputers() as fake:
            with self.assertRaises(FileExistsError):
                self.launch()
            self.assertEqual(fake.starts, [], "outputs there: nothing started")

    def test_a_wrong_approval_or_arm_starts_nothing(self) -> None:
        with FakeComputers() as fake:
            with self.assertRaisesRegex(ValueError, "wrong approval"):
                self.launch(approval="0" * 64)
            with self.assertRaisesRegex(ValueError, "no arm"):
                self.launch("other")
            self.assertEqual(fake.starts, [])

    def test_a_failed_worker_is_released_and_writes_no_answers(self) -> None:
        with FakeComputers() as fake:
            fake.on(["python3", "eval_worker.py"], lambda call: FakeResult(exit_code=1, stderr="CUDA out of memory"))
            with self.assertRaisesRegex(RuntimeError, "exit 1.*CUDA out of memory"):
                self.launch()
            self.assertEqual(fake.left(), [])
        self.assertFalse((self.out / "answers.jsonl").exists())

    def test_answers_that_are_not_the_receipts_are_refused(self) -> None:
        def lying(call: FakeCall) -> None:
            call.write("/work/out/answers.jsonl", b'{"answer": "B"}\n')
            call.write("/work/out/receipt.json", json.dumps({"arm": "variant", "answers_sha256": "0" * 64}))

        with FakeComputers() as fake:
            fake.on(["python3", "eval_worker.py"], lying)
            with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                self.launch()
            self.assertEqual(fake.left(), [])
        self.assertFalse((self.out / "answers.jsonl").exists())

    def test_a_worker_past_its_time_is_killed_and_its_computer_released(self) -> None:
        with FakeComputers() as fake, mock.patch.dict(eval_job.ARMS, {"baseline": eval_job.STARTUP + eval_job.DRAIN + 0.2}):
            fake.on(["python3", "eval_worker.py"], lambda call: FakeResult(hang=True))
            with self.assertRaises(TimeoutError):
                self.launch("baseline")
            self.assertEqual(fake.left(), [])

    def test_an_interrupt_mid_run_still_releases(self) -> None:
        def interrupted(call: FakeCall) -> None:
            raise KeyboardInterrupt

        with FakeComputers() as fake:
            fake.on(["python3", "eval_worker.py"], interrupted)
            with self.assertRaises(KeyboardInterrupt):
                self.launch()
            self.assertEqual(fake.left(), [])

    def test_a_server_without_volumes_refuses_before_anything_runs(self) -> None:
        with FakeComputers(unsupported=["volumes"]) as fake:
            with self.assertRaisesRegex(NotSupportedYet, "volumes"):
                self.launch()
            self.assertEqual(fake.left(), [])
            self.assertEqual(fake.execs, [])


if __name__ == "__main__":
    unittest.main()
