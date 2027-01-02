"""The Python counterparts of packages/client/test/restart.test.mjs. A loopback server sees each request.
Only the clock and sleeps are faked, so a two-minute restart takes no wall-clock wait."""

from __future__ import annotations

import time
import unittest
from typing import Any
from unittest import mock

from helpers import KEY, Listener, Reply, Request, json_answer

from agentrun import AgentRun, AgentRunRefused, AgentRunTimeout

RESTART = {"error": {"code": "unavailable", "details": {"reason": "server_unavailable"}}}


class Restart(unittest.TestCase):
    def setUp(self) -> None:
        self.now = 0.0
        self.waits: list[float] = []
        for patch in (mock.patch.object(time, "monotonic", lambda: self.now), mock.patch.object(time, "sleep", self.sleep)):
            patch.start()
            self.addCleanup(patch.stop)

    def sleep(self, seconds: float) -> None:
        self.waits.append(seconds)
        self.now += seconds
        self.assertLess(len(self.waits), 50, "the client kept retrying")

    def test_a_get_waits_out_a_restart_and_still_has_its_ordinary_retry(self) -> None:
        def answer(request: Request, reply: Reply) -> Any:
            if self.now < 90:
                return json_answer(503, RESTART, {"retry-after": "5"})
            if self.now == 90:
                return json_answer(503, {"error": {"code": "unavailable"}})
            return json_answer(200, {"agents": []})

        server = Listener(self, answer)
        client = AgentRun(base_url=server.base, api_key=KEY, max_retries=1)
        self.assertEqual(client.agents.list(), {"agents": []})
        self.assertEqual(self.waits, [5] * 18 + [0.5])

    def test_only_a_keyed_start_is_replayed_with_the_same_key_and_body(self) -> None:
        def answer(request: Request, reply: Reply) -> Any:
            if self.now < 1.5:
                return json_answer(503, RESTART)
            return json_answer(202, {"run_id": "r1"})

        server = Listener(self, answer)
        client = AgentRun(base_url=server.base, api_key=KEY, max_retries=1)
        with self.assertRaises(AgentRunRefused):
            client.runs.start("a", {"input": {}})
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(client.runs.start("a", {"input": {}}, idempotency_key="k1"), {"run_id": "r1"})
        self.assertEqual(self.waits, [0.5, 1])
        self.assertEqual([(r.headers.get("idempotency-key"), r.body) for r in server.requests[1:]], [("k1", b'{"input":{}}')] * 3)

    def test_a_restart_that_outlasts_two_minutes_keeps_the_last_refusal(self) -> None:
        server = Listener(self, lambda request, reply: json_answer(503, RESTART))
        client = AgentRun(base_url=server.base, api_key=KEY)
        with self.assertRaises(AgentRunRefused) as caught:
            client.agents.list()
        self.assertEqual((caught.exception.status, caught.exception.error), (503, RESTART["error"]))
        self.assertEqual(self.waits, [0.5, 1, 2, 4] + [5] * 22)

    def test_only_a_503_with_the_restart_reason_gets_extra_retries(self) -> None:
        for status, body in [(502, RESTART), (503, {"error": {"details": "server_unavailable"}})]:
            with self.subTest(status=status):
                server = Listener(self, lambda request, reply: json_answer(status, body))
                client = AgentRun(base_url=server.base, api_key=KEY, max_retries=1)
                with self.assertRaises(AgentRunRefused):
                    client.agents.list()
                self.assertEqual(len(server.requests), 2)

    def test_an_incomplete_503_still_gets_its_ordinary_retry(self) -> None:
        def answer(request: Request, reply: Reply) -> Any:
            if self.now == 0:
                reply.head(503, {"content-length": "100", "retry-after": "2"})
                reply.end(b'{"error":')
                return None
            return json_answer(200, {"agents": []})

        server = Listener(self, answer)
        client = AgentRun(base_url=server.base, api_key=KEY, max_retries=1)
        self.assertEqual(client.agents.list(), {"agents": []})
        self.assertEqual(self.waits, [2])

    def test_a_late_wakeup_sends_no_request_past_the_restart_window(self) -> None:
        server = Listener(self, lambda request, reply: json_answer(503, RESTART))
        client = AgentRun(base_url=server.base, api_key=KEY)
        with mock.patch.object(time, "sleep", lambda seconds: self.sleep(200)), self.assertRaises(AgentRunRefused):
            client.agents.list()
        self.assertEqual(len(server.requests), 1)

    def test_wait_keeps_its_shorter_deadline_during_a_restart(self) -> None:
        server = Listener(self, lambda request, reply: json_answer(503, RESTART, {"retry-after": "10"}))
        client = AgentRun(base_url=server.base, api_key=KEY, max_retries=0)
        with self.assertRaises(AgentRunTimeout):
            client.runs.wait("r1", timeout=2)
        self.assertEqual(self.waits, [2, 1], "the wait and its last read each kept their deadline")

    def test_follow_keeps_the_cursor_and_both_retry_floors_through_a_restart(self) -> None:
        def answer(request: Request, reply: Reply) -> Any:
            if self.now == 0:
                return 200, {"content-type": "text/event-stream"}, 'id: 1\nretry: 2000\nevent: rows\ndata: {"next_after":1}\n\nevent: end\ndata: {"reason":"reconnect"}\n\n'
            if self.now < 38:
                return json_answer(503, RESTART, {"retry-after": "1" if self.now == 2 else "7"})
            return 200, {"content-type": "text/event-stream"}, 'id: 2\nevent: rows\ndata: {"next_after":2}\n\nevent: end\ndata: {"reason":"terminal"}\n\n'

        server = Listener(self, answer)
        client = AgentRun(base_url=server.base, api_key=KEY)
        self.assertEqual([p["next_after"] for p in client.runs.follow("r1")], [1, 2])
        self.assertEqual(self.waits, [2, 2] + [7] * 5)
        self.assertEqual([r.headers.get("last-event-id") for r in server.requests], [None] + ["1"] * 7)
