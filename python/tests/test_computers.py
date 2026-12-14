"""agentrun.computers: the handle a launcher holds (start, exec and run, read and write, push, port, release, a context
manager), spawn and gather, on testing.FakeComputers; and the same calls on the wire against a loopback listener that
plays the server (a start sent with wait false and read until it is up, a long wait cut into waits of 50 s at most, a
feature the server has not got refused as NotSupportedYet)."""

from __future__ import annotations

import base64
import io
import json
import os
import stat
import tarfile
import threading
import time
import tracemalloc
import unittest
from pathlib import Path
from typing import Any, Dict, List
from urllib.parse import urlsplit

from helpers import KEY, Listener, Reply, Request, json_answer

from agentrun import AgentRun, AgentRunRefused, computers
from agentrun.computers import CommandFailed, ComputerCallError, ComputerEnded, Computers, Image, NotSupportedYet, gpu_of
from agentrun.computers._core import CHUNK, JsonObject, _files_of, files_hash, tar_to
from agentrun.computers.testing import RING_BYTES, FakeCall, FakeComputers, FakeResult


class FakeTest(unittest.TestCase):
    def fake(self, **kwargs: Any) -> FakeComputers:
        fake = FakeComputers(**kwargs)
        self.addCleanup(fake.close)
        return fake


class StartTest(FakeTest):
    def test_a_start_sends_the_contracts_body_and_the_handle_reads_its_answer(self) -> None:
        fake = self.fake()
        c = fake.start(gpu="H100!", cpus=8, memory_gb=32, image=Image("python:3.12-slim", build=["pip install uv"], env={"A": "1"}),
                       volumes={"/mnt/cache": "model-cache"}, name="eval-variant", max_seconds=1800)
        self.assertEqual(fake.starts, [{"kind": "sandbox", "wait": False, "needs": {"gpu": {"type": "H100", "count": 1}, "cpus": 8, "memory_gb": 32,
                                        "image": {"from": "python:3.12-slim", "build": ["pip install uv"], "env": {"A": "1"}}, "volumes": {"/mnt/cache": "model-cache"}},
                                        "name": "eval-variant", "limits": {"max_seconds": 1800}}])
        self.assertEqual((c.provider, c.name, c.gpu), ("fake", "eval-variant", {"type": "H100", "count": 1}))
        self.assertEqual(c.image["ref"], "python:3.12-slim")
        self.assertTrue(c.image["id"].startswith("fake-im-"), "a built image answers an id a later start can name")
        self.assertEqual(c.port(8000), {"url": f"https://{c.id}-8000.fake.invalid/", "auth": {"kind": "none"}}, "a URL that reaches nothing")
        c.release()
        self.assertEqual(fake.left(), [])

    def test_a_start_whose_read_finds_its_computer_ended_raises_computer_ended_never_a_dead_handle(self) -> None:
        class Ended:
            def start(self, body: JsonObject, idempotency_key: str) -> JsonObject:
                return {"id": "walk-1", "kind": "sandbox", "state": "starting", "provider": "modal", "tried": []}

            def get(self, id: str) -> JsonObject:
                return {"id": id, "provider": "modal", "kind": "sandbox", "state": "ended", "ended_by": "expired", "until": None, "run_status": "cancelled", "processes": []}

            def release(self, id: str) -> JsonObject:
                return {"id": id, "released": True}

        with self.assertRaises(ComputerEnded) as raised:
            Computers(backend=Ended(), poll_s=0.01).start(max_seconds=30)  # type: ignore[arg-type]
        self.assertEqual((raised.exception.id, raised.exception.ended_by, raised.exception.kind), ("walk-1", "expired", "refused"))
        self.assertIn("ended_by expired", str(raised.exception))

    def test_gpu_strings_as_launchers_write_them(self) -> None:
        self.assertEqual(gpu_of("H100"), {"type": "H100", "count": 1})
        self.assertEqual(gpu_of("H100:4"), {"type": "H100", "count": 4})
        self.assertEqual(gpu_of("H100!"), {"type": "H100", "count": 1})
        self.assertEqual(gpu_of("A100-80GB:2"), {"type": "A100-80GB", "count": 2})
        for bad in ("", "H100:0", "H100:x", ":2", "H 100"):
            with self.assertRaises(ValueError, msg=bad):
                gpu_of(bad)

    def test_a_context_manager_releases_on_any_exit(self) -> None:
        fake = self.fake()
        c = fake.start(name="a")
        with self.assertRaises(KeyboardInterrupt):
            with c:
                raise KeyboardInterrupt
        self.assertTrue(c.released)
        self.assertEqual(fake.left(), [])
        c.release()  # again: nothing

    def test_features_an_older_server_lacks_are_refused_by_name_and_nothing_starts(self) -> None:
        fake = self.fake(unsupported=["name", "max_seconds", "volumes", "image", "port"])
        cases: List[tuple[Dict[str, Any], str]] = [({"name": "x"}, "name"), ({"max_seconds": 60}, "max_seconds"), ({"volumes": {"/mnt/x": "v"}}, "volumes"),
                                                   ({"image": Image("python:3.12-slim")}, "image (a built Image)")]
        for kwargs, feature in cases:
            with self.assertRaises(NotSupportedYet, msg=feature) as caught:
                fake.start(**kwargs)
            self.assertEqual(caught.exception.feature, feature)
            self.assertIn(f"doesn't support {feature} yet", str(caught.exception))
        self.assertEqual(fake.left(), [])
        with fake.start(image="registry.example/plain:1") as c:  # a string image is any server's
            with self.assertRaises(NotSupportedYet):
                c.port(8000)

    def test_the_module_functions_use_the_fake_inside_its_block_and_list_by_name(self) -> None:
        with FakeComputers() as fake:
            a = computers.start(name="arm-a")
            b = computers.start(name="arm-b")
            b.release()
            self.assertEqual([one.id for one in computers.list(name="arm-a")], [a.id])
            # A released one is listed a day after, ended, as the server lists it.
            self.assertEqual([(one.id, one.info["state"]) for one in computers.list()], [(a.id, "started"), (b.id, "ended")])
            self.assertEqual(computers.get(a.id).name, "arm-a")
            a.release()
            self.assertEqual(fake.left(), [])
        self.assertIsNot(computers._current, fake, "after the block, the module's functions are back on what they were")
        self.assertFalse(fake.root.exists(), "its folders are removed after the block")


class RunTest(FakeTest):
    def test_run_gives_the_exit_code_and_both_streams_and_check_raises(self) -> None:
        with self.fake().start() as c:
            p = c.run(["sh", "-c", "echo hi; echo oops >&2; exit 3"])
            self.assertEqual((p.exit_code, p.stdout, p.stderr, p.running), (3, "hi\n", "oops\n", False))
            with self.assertRaises(CommandFailed) as caught:
                c.run(["sh", "-c", "echo bad >&2; exit 2"], check=True)
            self.assertIn("exit 2: bad", str(caught.exception))
            env = c.run(["sh", "-c", "pwd; echo $X"], env={"X": "y"}, cwd="/work/sub")
            self.assertTrue(env.stdout.endswith("/work/sub\ny\n"), env.stdout)

    def test_a_responder_answers_a_command_and_writes_its_computers_files(self) -> None:
        fake = self.fake()

        def worker(call: FakeCall) -> FakeResult:
            call.write("/work/out/answers.jsonl", b'{"a": 1}\n')
            return FakeResult(exit_code=0, stdout=f"ran {call.argv[1]} in {call.cwd}")

        fake.on(["python3", "/opt/w.py"], worker)
        with fake.start() as c:
            p = c.run(["python3", "/opt/w.py", "variant"], cwd="/work")
            self.assertEqual(p.stdout, "ran /opt/w.py in /work")
            self.assertEqual(c.read("/work/out/answers.jsonl"), b'{"a": 1}\n')
        self.assertEqual(fake.execs[0]["argv"], ["python3", "/opt/w.py", "variant"])

    def test_a_wait_past_its_timeout_raises_and_run_kills_it(self) -> None:
        fake = self.fake()
        fake.on(["serve"], lambda call: FakeResult(hang=True))
        with fake.start() as c:
            p = c.exec(["serve"])
            with self.assertRaises(TimeoutError):
                p.wait(0.05)
            self.assertIsNone(p.poll())
            p.kill()
            self.assertEqual((p.wait(1).exit_code, p.signal), (None, "TERM"))
            with self.assertRaises(TimeoutError):
                c.run(["sh", "-c", "sleep 30"], timeout=0.2)
            self.assertEqual(fake.running(c.id), [], "run killed it")

    def test_spawn_starts_several_and_gather_waits_for_all(self) -> None:
        fake = self.fake()
        hosts = fake.spawn(3, gpu="H100:2", name="seed")
        self.assertEqual(sorted(h.name or "" for h in hosts), ["seed-0", "seed-1", "seed-2"])
        done = computers.gather(*[h.exec(["sh", "-c", f"echo {i}"]) for i, h in enumerate(hosts)])
        self.assertEqual([p.stdout for p in done], ["0\n", "1\n", "2\n"])
        for h in hosts:
            h.release()
        self.assertEqual(fake.left(), [])

    def test_a_spawn_with_one_failed_start_releases_the_others(self) -> None:
        fake = self.fake()
        real = fake.backend.start
        count = {"n": 0}
        lock = threading.Lock()

        def flaky(body: JsonObject, key: str) -> JsonObject:
            with lock:
                count["n"] += 1
                if count["n"] == 2:
                    raise AgentRunRefused("POST /computers/held", 503, "computer_unavailable", {"code": "computer_unavailable", "message": "none"})
            return real(body, key)

        fake.backend.start = flaky  # type: ignore[method-assign]
        with self.assertRaises(AgentRunRefused):
            fake.spawn(3)
        self.assertEqual(fake.left(), [])


class FilesTest(FakeTest):
    def test_write_and_read_carry_a_file_larger_than_one_call(self) -> None:
        fake = self.fake()
        data = os.urandom(CHUNK * 2 + 17)
        with fake.start() as c:
            c.write("/work/big.bin", data)
            self.assertEqual(c.read("/work/big.bin"), data)
            writes = [params for _, method, params in fake.calls if method == "files.write"]
            self.assertEqual([("append" in w, "parents" in w) for w in writes], [(False, True), (True, False), (True, False)])
            self.assertEqual(len([1 for _, method, _ in fake.calls if method == "files.read"]), 3)
            c.write("/work/empty", b"")
            self.assertEqual(c.read("/work/empty"), b"")
            with self.assertRaises(FileNotFoundError):
                c.read("/work/missing")

    def test_push_copies_a_tree_leaves_out_what_ignore_names_and_skips_the_same_tree_again(self) -> None:
        fake = self.fake()
        src = fake.root / "src"
        (src / "pkg" / "__pycache__").mkdir(parents=True)
        (src / "pkg" / "a.py").write_text("A = 1\n")
        (src / "pkg" / "__pycache__" / "a.pyc").write_bytes(b"x")
        (src / "run.sh").write_text("echo run\n")
        (src / "secret.env").write_text("K=v\n")
        os.symlink("run.sh", src / "link.sh")
        with fake.start() as c:
            first = c.push(src, "/work/code", ignore=["__pycache__", "*.env"])
            self.assertEqual((first.files, first.skipped), (3, False))
            self.assertEqual(c.read("/work/code/pkg/a.py"), b"A = 1\n")
            self.assertEqual(c.run(["sh", "link.sh"], cwd="/work/code").stdout, "run\n")
            for gone in ("/work/code/secret.env", "/work/code/pkg/__pycache__/a.pyc"):
                with self.assertRaises(FileNotFoundError):
                    c.read(gone)
            again = c.push(src, "/work/code", ignore=["__pycache__", "*.env"])
            self.assertEqual((again.files_hash, again.skipped, again.bytes), (first.files_hash, True, 0))
            (src / "run.sh").write_text("echo changed\n")
            self.assertNotEqual(c.push(src, "/work/code", ignore=["__pycache__", "*.env"]).files_hash, first.files_hash)

    def test_a_volume_outlives_its_computer_and_the_next_one_reads_it(self) -> None:
        fake = self.fake()
        with fake.start(volumes={"/mnt/models": "cache"}) as a:
            a.write("/mnt/models/weights/w.bin", b"w")
        with fake.start(volumes={"/mnt/cache": "cache"}) as b:
            self.assertEqual(b.read("/mnt/cache/weights/w.bin"), b"w")
        self.assertEqual((fake.volume("cache") / "weights" / "w.bin").read_bytes(), b"w")


def alive(pid: int) -> bool:
    """Whether `pid` runs: a signal 0 reaches it, and where there is a /proc (Linux), it is not a zombie its new parent
    has yet to reap."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    if not Path("/proc/self/stat").exists():
        return True
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except (FileNotFoundError, ProcessLookupError):
        return False


def until(test: unittest.TestCase, done: Any, what: str, seconds: float = 10) -> None:
    deadline = time.monotonic() + seconds
    while not done():
        if time.monotonic() > deadline:
            test.fail(f"no {what} after {seconds} s")
        time.sleep(0.02)


class CleanupTest(FakeTest):
    def test_a_start_whose_reads_fail_releases_the_computer_it_asked_for(self) -> None:
        fake = self.fake()
        real = fake.backend.get
        reads = {"n": 0}

        def interrupted(id: str) -> JsonObject:
            reads["n"] += 1
            if reads["n"] == 1:
                raise KeyboardInterrupt
            return real(id)

        fake.backend.get = interrupted
        with self.assertRaises(KeyboardInterrupt):
            fake.start(name="interrupted")
        self.assertEqual(fake.left(), [], "the start's computer is released: no handle reached the caller")

    def test_a_spawn_releases_every_started_computer_though_a_release_is_refused_and_raises_the_starts_error(self) -> None:
        fake = self.fake()
        real_start, real_release = fake.backend.start, fake.backend.release
        starts = {"n": 0}
        releases: List[str] = []
        lock = threading.Lock()

        def flaky(body: JsonObject, key: str) -> JsonObject:
            with lock:
                starts["n"] += 1
                if starts["n"] == 3:
                    raise AgentRunRefused("POST /computers/held", 503, "computer_unavailable", {"code": "computer_unavailable", "message": "none"})
            return real_start(body, key)

        def refused_once(id: str) -> JsonObject:
            releases.append(id)
            if len(releases) == 1:
                raise AgentRunRefused("DELETE /computers/held/{id}", 500, "internal", {"code": "internal", "message": "try again"})
            return real_release(id)

        fake.backend.start = flaky  # type: ignore[method-assign]
        fake.backend.release = refused_once
        with self.assertRaises(AgentRunRefused) as caught:
            fake.spawn(3)
        self.assertEqual(caught.exception.status, 503, "the start's error, not the refused release's")
        self.assertEqual(len(releases), 2, "each started computer's release was tried")
        self.assertEqual(fake.left(), releases[:1], "only the one whose release was refused is left")

    def test_a_release_ends_the_commands_whole_group_and_waits_for_it(self) -> None:
        fake = self.fake()
        c = fake.start()
        c.exec(["sh", "-c", "sleep 300 & echo $! > bg.pid; wait"])
        pid_file = fake.path(c.id, "/work/bg.pid")
        until(self, lambda: pid_file.exists() and pid_file.read_text().strip(), "background pid")
        pid = int(pid_file.read_text())
        self.assertTrue(alive(pid))
        c.release()
        self.assertFalse(alive(pid), "the command's background child ended with it, before release returned")

    def test_a_signal_is_the_one_asked_for_and_a_command_that_handles_it_exits_its_own_way(self) -> None:
        with self.fake().start() as c:
            p = c.exec(["sh", "-c", "trap 'echo got-int; exit 7' INT; echo ready; while :; do sleep 0.05; done"])
            until(self, lambda: b"ready" in p.read("stdout"), "ready")
            p.kill("INT")
            p.wait(10)
            self.assertEqual((p.exit_code, p.signal, p.stdout), (7, None, "ready\ngot-int\n"))
            q = c.exec(["sleep", "30"])
            q.kill("HUP")
            self.assertEqual((q.wait(10).exit_code, q.signal), (None, "HUP"))

    def test_an_ended_runs_output_is_kept_so_it_reads_after_the_release(self) -> None:
        with self.fake().start() as c:
            p = c.run(["sh", "-c", "echo out; echo err >&2"])
        self.assertEqual((p.stdout, p.stderr), ("out\n", "err\n"))

    def test_output_past_the_computers_ring_is_counted_as_dropped(self) -> None:
        fake = self.fake()
        fake.on(["chatty"], lambda call: FakeResult(stdout=b"a" * 5 + b"b" * RING_BYTES))
        with fake.start() as c:
            p = c.run(["chatty"])
            self.assertEqual((len(p.stdout), p.stdout[:1], p.dropped), (RING_BYTES, "b", {"stdout": 5, "stderr": 0}))

    def test_an_upload_whose_write_fails_is_ended_and_the_writes_error_raised(self) -> None:
        fake = self.fake()
        src = fake.root / "src"
        src.mkdir()
        (src / "a.txt").write_text("a")
        real = fake.backend.call

        def failing(id: str, method: str, params: JsonObject, timeout: float) -> JsonObject:
            if method == "tar.push.write":
                return {"ok": False, "error": {"code": "timeout", "message": "no answer"}}
            return real(id, method, params, timeout)

        fake.backend.call = failing
        with fake.start() as c:
            with self.assertRaises(ComputerCallError) as caught:
                c.push(src, "/work/code")
            self.assertEqual(caught.exception.code, "timeout")
            self.assertEqual([method for _, method, _ in fake.calls], ["tar.push.begin", "tar.push.end"])


class PushTreeTest(FakeTest):
    def tree(self) -> Path:
        src = self.fake_root / "src"
        src.mkdir()
        return src

    def setUp(self) -> None:
        self.f = self.fake()
        self.fake_root = self.f.root

    def test_a_hard_link_goes_as_a_file_of_its_own(self) -> None:
        src = self.tree()
        (src / "a.txt").write_text("same\n")
        os.link(src / "a.txt", src / "b.txt")
        with tarfile.open(fileobj=io.BytesIO(tar_bytes(_files_of(src, ())))) as archive:
            self.assertEqual([(m.name, m.isfile()) for m in archive.getmembers()], [("a.txt", True), ("b.txt", True)])
        with self.f.start() as c:
            c.push(src, "/work/code")
            self.assertEqual((c.read("/work/code/a.txt"), c.read("/work/code/b.txt")), (b"same\n", b"same\n"))

    def test_a_mode_change_alone_is_a_new_tree_and_reaches_the_computer(self) -> None:
        src = self.tree()
        (src / "run.sh").write_text("#!/bin/sh\necho run\n")
        (src / "run.sh").chmod(0o644)
        with self.f.start() as c:
            first = c.push(src, "/work/code")
            (src / "run.sh").chmod(0o755)
            again = c.push(src, "/work/code")
            self.assertFalse(again.skipped, "an executable bit is part of the tree")
            self.assertNotEqual(again.files_hash, first.files_hash)
            self.assertEqual(stat.S_IMODE(self.f.path(c.id, "/work/code/run.sh").stat().st_mode), 0o755)
            self.assertEqual(c.run(["./run.sh"], cwd="/work/code").stdout, "run\n")
        linked, written = self.fake_root / "linked", self.fake_root / "written"
        linked.mkdir()
        written.mkdir()
        os.symlink("x", linked / "l")
        (written / "l").write_text("x")
        (written / "l").chmod(0o777)
        self.assertNotEqual(files_hash(_files_of(linked, ())), files_hash(_files_of(written, ())), "a symlink is not a file of its target's text")

    def test_directories_go_with_their_modes_an_empty_one_too(self) -> None:
        src = self.tree()
        (src / "out").mkdir()
        (src / "conf").mkdir(mode=0o750)
        (src / "conf").chmod(0o750)
        (src / "conf" / "c.toml").write_text("a = 1\n")
        with self.f.start() as c:
            pushed = c.push(src, "/work/code")
            self.assertEqual(pushed.files, 1, "files counts files and symlinks, not directories")
            self.assertTrue(self.f.path(c.id, "/work/code/out").is_dir(), "an empty directory arrives")
            self.assertEqual(stat.S_IMODE(self.f.path(c.id, "/work/code/conf").stat().st_mode), 0o750)

    def test_a_named_pipe_is_left_out_never_read(self) -> None:
        src = self.tree()
        (src / "a.txt").write_text("a")
        os.mkfifo(src / "pipe")
        self.assertEqual([one.rel for one in _files_of(src, ())], ["a.txt"])

    def test_a_push_holds_a_piece_of_the_tree_in_memory_not_all_of_it(self) -> None:
        src = self.tree()
        size = 32 * 1024 * 1024
        with (src / "big.bin").open("wb") as f:
            for _ in range(size // CHUNK):
                f.write(os.urandom(CHUNK))
        real = self.f.backend.call

        def forgetting(id: str, method: str, params: JsonObject, timeout: float) -> JsonObject:
            answer = real(id, method, params, timeout)
            self.f.calls.clear()  # the fake's own record of each call's data is not the SDK's memory
            return answer

        self.f.backend.call = forgetting
        with self.f.start() as c:
            tracemalloc.start()
            try:
                pushed = c.push(src, "/work/code")
                _, peak = tracemalloc.get_traced_memory()
            finally:
                tracemalloc.stop()
            self.assertGreater(pushed.bytes, size)
            self.assertLess(peak, 12 * 1024 * 1024, f"a {size >> 20} MiB push peaked at {peak >> 20} MiB")
            self.assertEqual(self.f.path(c.id, "/work/code/big.bin").stat().st_size, size)

    def test_a_file_dated_before_1970_pushes_its_mtime_kept(self) -> None:
        src = self.tree()
        (src / "old.txt").write_text("old\n")
        when = -315619200  # 1960-01-01
        os.utime(src / "old.txt", (when, when))
        with self.f.start() as c:
            c.push(src, "/work/code")
            self.assertEqual(c.read("/work/code/old.txt"), b"old\n")
            self.assertEqual(int(self.f.path(c.id, "/work/code/old.txt").stat().st_mtime), when)

    def test_a_fake_push_replaces_a_symlink_never_writing_through_it(self) -> None:
        src = self.tree()
        outside = self.fake_root / "outside.txt"
        outside.write_text("keep\n")
        os.symlink(str(outside), src / "entry")
        with self.f.start() as c:
            c.push(src, "/work/code")
            (src / "entry").unlink()
            (src / "entry").write_text("new\n")
            c.push(src, "/work/code")
            self.assertEqual(outside.read_text(), "keep\n", "the link's target is untouched")
            self.assertFalse(self.f.path(c.id, "/work/code/entry").is_symlink())
            self.assertEqual(c.read("/work/code/entry"), b"new\n")

    def test_a_fake_push_refuses_what_the_computer_refuses(self) -> None:
        with self.f.start() as c:
            for name, kind, code in (("h", tarfile.LNKTYPE, "invalid"), ("../up", tarfile.REGTYPE, "denied"), ("p", tarfile.FIFOTYPE, "invalid")):
                buffer = io.BytesIO()
                with tarfile.open(fileobj=buffer, mode="w", format=tarfile.PAX_FORMAT) as archive:
                    info = tarfile.TarInfo(name)
                    info.type = kind
                    info.linkname = "a" if kind == tarfile.LNKTYPE else ""
                    archive.addfile(info, io.BytesIO(b""))
                push = str(c.call("tar.push.begin", {"path": "/work/x"})["id"])
                c.call("tar.push.write", {"id": push, "data": base64.b64encode(buffer.getvalue()).decode()})
                with self.assertRaises(ComputerCallError, msg=name) as caught:
                    c.call("tar.push.end", {"id": push})
                self.assertEqual(caught.exception.code, code, name)


def tar_bytes(entries: Any) -> bytes:
    buffer = io.BytesIO()
    tar_to(entries, buffer)
    return buffer.getvalue()


class CapTest(FakeTest):
    def test_the_fake_says_a_let_go_computer_as_the_server_does_and_a_start_onto_an_ended_one_raises_computer_ended(self) -> None:
        fake = self.fake()
        c = fake.start()
        c.release()
        info = c.refresh()
        self.assertEqual((info["state"], info["ended_by"], info["run_status"]), ("ended", "release", "cancelled"))
        # The cap passes between the start and its first read.
        backend: Any = fake.backend
        answered = backend.start

        def start_then_cap(body: JsonObject, idempotency_key: str) -> JsonObject:
            answer = answered(body, idempotency_key)
            fake.advance(10)
            return answer

        backend.start = start_then_cap
        with self.assertRaises(ComputerEnded) as raised:
            fake.start(max_seconds=5)
        self.assertEqual((raised.exception.id, raised.exception.ended_by), ("fake-2", "expired"))
        self.assertEqual(fake.left(), [])

    def test_the_fake_lists_a_computer_let_go_for_a_day_by_name_too_and_left_says_only_live_ones(self) -> None:
        fake = self.fake()
        released = fake.start(name="job")
        capped = fake.start(name="other", max_seconds=10)
        live = fake.start(name="job")
        released.release()
        fake.advance(20)
        listed = [(one.id, one.info["state"], one.info.get("ended_by")) for one in fake.list()]
        self.assertEqual(listed, [(released.id, "ended", "release"), (capped.id, "ended", "expired"), (live.id, "started", None)])
        self.assertEqual([one.id for one in fake.list(name="job")], [released.id, live.id])
        self.assertEqual(fake.left(), [live.id])
        # A day after each ended, it is listed no more.
        fake.advance(24 * 3600)
        self.assertEqual([one.id for one in fake.list()], [live.id])
        self.assertEqual(live.refresh()["ended_by"], "expired")
        self.assertIn("expires_at", live.info)
        live.release()

    def test_max_seconds_ends_the_computer_its_commands_with_it(self) -> None:
        fake = self.fake()
        fake.on(["train"], lambda call: FakeResult(hang=True))
        c = fake.start(gpu="H100:2", max_seconds=100)
        p = c.exec(["train"])
        fake.advance(40)
        self.assertEqual(c.refresh()["gpu_seconds"], 80)
        fake.advance(70)
        info = c.refresh()
        self.assertEqual((info["state"], info["ended_by"], info["gpu_seconds"]), ("ended", "expired", 200))
        self.assertEqual(fake.left(), [])
        with self.assertRaises(AgentRunRefused) as caught:
            p.wait(1)
        self.assertEqual(caught.exception.status, 410)
        c.release()  # the server let it go: nothing


# ---- On the wire ---------------------------------------------------------------------------------------------------------


class Server:
    """A listener that plays the held-computer routes: a start up on its third read, a process that ends on its
    `waits`th wait, one file."""

    def __init__(self, test: unittest.TestCase, waits: int = 3, refuse: Any = None, ports: bool = False) -> None:
        self.reads = 0
        self.waits: List[int] = []
        self.left = waits
        self.refuse = refuse
        self.ports = ports
        self.listener = Listener(test, self.answer)

    def body(self, request: Request) -> Any:
        return json.loads(request.body or b"null")

    def answer(self, request: Request, reply: Reply) -> Any:
        path = urlsplit(request.url).path
        if (request.method, path) == ("POST", "/v2/computers/held"):
            if self.refuse:
                return json_answer(422, {"error": {"code": "input_invalid", "message": "no", "fields": self.refuse}})
            return json_answer(202, {"id": "c1", "kind": "sandbox", "state": "starting", "provider": "modal", "tried": []})
        if (request.method, path) == ("GET", "/v2/computers/held/c1"):
            self.reads += 1
            if self.reads < 3:
                return json_answer(200, {"id": "c1", "kind": "sandbox", "state": "starting", "provider": "modal", "tried": []})
            return json_answer(200, {"id": "c1", "provider": "modal", "kind": "sandbox", "state": "started", "until": None, "image": None, "gpu": None,
                                     "size": None, "size_file": None, "run_status": "running"})
        if (request.method, path) == ("POST", "/v2/computers/held/c1/exec"):
            return json_answer(200, {"id": "c1", "process_id": "p1", "pid": 7})
        if (request.method, path) == ("POST", "/v2/computers/held/c1/call"):
            call = self.body(request)
            if call["method"] == "process.wait":
                self.waits.append(call["params"]["timeoutMs"])
                self.left -= 1
                return json_answer(200, {"ok": True, "value": {"running": self.left > 0, "exitCode": None if self.left > 0 else 0, "signal": None}})
            if call["method"] == "process.read":
                return json_answer(200, {"ok": True, "value": {"data": "", "nextOffset": 0, "dropped": 0, "exited": True, "size": 0}})
            if call["method"] == "files.read":
                return json_answer(200, {"ok": True, "value": {"data": base64.b64encode(b"hello").decode(), "eof": True, "size": 5}})
        if (request.method, path) == ("POST", "/v2/computers/held/c1/ports"):
            if self.ports:
                return json_answer(200, {"url": "https://p.example/x", "auth": {"kind": "header", "header": "x-key"}})
            return json_answer(404, {"error": {"code": "not_found", "message": "no route /v2/computers/held/c1/ports"}})
        if (request.method, path) == ("DELETE", "/v2/computers/held/c1"):
            return json_answer(200, {"id": "c1", "released": True, "run_status": "canceled"})
        return json_answer(500, {"error": {"code": "unexpected", "message": f"{request.method} {path}"}})


class WireTest(unittest.TestCase):
    def computers(self, server: Server) -> Computers:
        return Computers(AgentRun(base_url=server.listener.base, api_key=KEY, max_retries=0), poll_s=0.01)

    def test_a_start_is_sent_with_wait_false_and_a_key_then_read_until_it_is_up(self) -> None:
        server = Server(self)
        with self.computers(server).start(gpu="H100!") as c:
            self.assertEqual((c.id, c.provider), ("c1", "modal"))
        first = server.listener.requests[0]
        self.assertEqual(json.loads(first.body), {"kind": "sandbox", "wait": False, "needs": {"gpu": {"type": "H100", "count": 1}}})
        self.assertTrue(first.headers.get("idempotency-key"), "a start is retried only under its key")
        self.assertEqual(server.reads, 3)
        self.assertEqual(server.listener.requests[-1].method, "DELETE")

    def test_a_long_wait_is_waits_of_50_s_at_most_until_the_end(self) -> None:
        server = Server(self, waits=4)
        with self.computers(server).start() as c:
            p = c.exec(["python3", "train.py"]).wait()
            self.assertEqual(p.exit_code, 0)
        self.assertEqual(server.waits, [50_000] * 4)

    def test_a_field_the_server_keeps_none_of_is_not_supported_yet_and_any_other_refusal_stays_one(self) -> None:
        server = Server(self, refuse=[{"field": "needs.volumes", "reason": "not_allowed", "message": "needs keeps no field volumes"}])
        with self.assertRaises(NotSupportedYet) as caught:
            self.computers(server).start(volumes={"/mnt/x": "v"})
        self.assertEqual((caught.exception.feature, caught.exception.field), ("volumes", "needs.volumes"))
        other = Server(self, refuse=[{"field": "needs.cpus", "reason": "wrong_type", "message": "cpus is a number"}])
        with self.assertRaises(AgentRunRefused) as refused:
            self.computers(other).start(cpus=4)
        self.assertNotIsInstance(refused.exception, NotSupportedYet)

    def test_files_come_back_decoded_and_a_port_is_the_routes_or_not_supported_yet(self) -> None:
        server = Server(self)
        with self.computers(server).start() as c:
            self.assertEqual(c.read("/work/x"), b"hello")
            with self.assertRaises(NotSupportedYet):
                c.port(8000)
        opened = Server(self, ports=True)
        with self.computers(opened).start() as c:
            self.assertEqual(c.port(8000), {"url": "https://p.example/x", "auth": {"kind": "header", "header": "x-key"}})
        self.assertEqual(json.loads([r for r in opened.listener.requests if r.url.endswith("/ports")][0].body), {"port": 8000})


if __name__ == "__main__":
    unittest.main()
