"""agentrun.computers: the handle a launcher holds (start, exec and run, read and write, push, port, release, a context
manager), spawn and gather, on testing.FakeComputers; and the same calls on the wire against a loopback listener that
plays the server (a start sent with wait false and read until it is up, a long wait cut into waits of 50 s at most, a
feature the server has not got refused as NotSupportedYet)."""

from __future__ import annotations

import base64
import json
import os
import threading
import unittest
from typing import Any, Dict, List
from urllib.parse import urlsplit

from helpers import KEY, Listener, Reply, Request, json_answer

from agentrun import AgentRun, AgentRunRefused, computers
from agentrun.computers import CommandFailed, Computers, Image, NotSupportedYet, gpu_of
from agentrun.computers._core import CHUNK, JsonObject
from agentrun.computers.testing import FakeCall, FakeComputers, FakeResult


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
        c.release()
        self.assertEqual(fake.left(), [])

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
            computers.start(name="arm-b").release()
            self.assertEqual([one.id for one in computers.list(name="arm-a")], [a.id])
            self.assertEqual([one.id for one in computers.list()], [a.id])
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


class CapTest(FakeTest):
    def test_max_seconds_ends_the_computer_its_commands_with_it(self) -> None:
        fake = self.fake()
        fake.on(["train"], lambda call: FakeResult(hang=True))
        c = fake.start(gpu="H100:2", max_seconds=100)
        p = c.exec(["train"])
        fake.advance(40)
        self.assertEqual(c.refresh()["gpu_seconds"], 80)
        fake.advance(70)
        info = c.refresh()
        self.assertEqual((info["state"], info["ended_by"], info["gpu_seconds"]), ("released", "cap", 200))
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
