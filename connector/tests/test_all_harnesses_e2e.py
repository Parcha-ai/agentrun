"""End-to-end unit tests covering all 8 harnesses: discovery, usage/cost, details, replies, and setup capture."""

import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
from tempfile import TemporaryDirectory
import time
from types import SimpleNamespace
from unittest import TestCase, mock

from agentrun_connector.adapters import discover
from agentrun_connector.daemon import tick
from agentrun_connector.harnesses import ALL_HARNESSES, HARNESS_NAMES, discover_extra_rows
from agentrun_connector.queue import Queue
from agentrun_connector.replies import UNATTENDED_PINNED, execute_reply
from agentrun_connector.session_details import read_page
from agentrun_connector.session_labels import native_labels
from agentrun_connector.setup_capture import capture_setup
from agentrun_connector.state import State

AT = "2026-12-10T10:00:00Z"
NOW_MS = int(time.time() * 1000)


def _encode_varint(value):
    out = bytearray()
    while True:
        b = value & 0x7F
        value >>= 7
        if value:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _cursor_root_blob(blob_ids):
    buf = bytearray()
    for hex_id in blob_ids:
        raw = bytes.fromhex(hex_id)
        buf.append((1 << 3) | 2)
        buf.extend(_encode_varint(len(raw)))
        buf.extend(raw)
    return bytes(buf)


def _write_all_eight_fixtures(root: Path, project: Path):
    """Create realistic on-disk session fixtures for all 8 harnesses."""
    now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    # 1. Claude Code
    claude_dir = root / "claude" / "projects" / "demo"
    claude_dir.mkdir(parents=True)
    claude_file = claude_dir / "claude-sess-1.jsonl"
    claude_file.write_text("\n".join([
        json.dumps({"type": "user", "timestamp": now_iso, "sessionId": "claude-sess-1", "cwd": str(project),
                    "message": {"role": "user", "content": "Inspect README.md"}}),
        json.dumps({"type": "assistant", "timestamp": now_iso, "sessionId": "claude-sess-1", "cwd": str(project),
                    "costUSD": 0.0042,
                    "message": {"id": "msg_c1", "role": "assistant", "model": "claude-sonnet-5-5",
                                "content": [{"type": "tool_use", "id": "tc_c1", "name": "Read", "input": {"file": "README.md"}}],
                                "usage": {"input_tokens": 50, "cache_read_input_tokens": 20, "cache_creation_input_tokens": 10, "output_tokens": 15}}}),
        json.dumps({"type": "user", "timestamp": now_iso, "sessionId": "claude-sess-1", "cwd": str(project),
                    "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tc_c1", "content": "Hello AgentRun"}]}}),
        json.dumps({"type": "assistant", "timestamp": now_iso, "sessionId": "claude-sess-1", "cwd": str(project),
                    "message": {"id": "msg_c1", "role": "assistant", "model": "claude-sonnet-5-5",
                                "content": [{"type": "text", "text": "README says Hello AgentRun."}],
                                "usage": {"input_tokens": 50, "cache_read_input_tokens": 20, "cache_creation_input_tokens": 10, "output_tokens": 25}}}),
    ]) + "\n")

    # 2. Codex
    codex_dir = root / "codex" / "sessions" / "2026" / "12" / "10"
    codex_dir.mkdir(parents=True)
    codex_file = codex_dir / "rollout-codex-sess-1.jsonl"
    codex_file.write_text("\n".join([
        json.dumps({"type": "session_meta", "timestamp": now_iso, "payload": {"id": "codex-sess-1", "cwd": str(project)}}),
        json.dumps({"type": "turn_context", "timestamp": now_iso, "payload": {"model": "gpt-6.1-terra"}}),
        json.dumps({"type": "response_item", "timestamp": now_iso, "payload": {"type": "message", "role": "user",
                    "content": [{"type": "input_text", "text": "Check status"}]}}),
        json.dumps({"type": "response_item", "timestamp": now_iso, "payload": {"type": "function_call", "name": "exec_command",
                    "call_id": "tc_x1", "arguments": '{"cmd":"git status"}'}}),
        json.dumps({"type": "response_item", "timestamp": now_iso, "payload": {"type": "function_call_output",
                    "call_id": "tc_x1", "output": "clean"}}),
        json.dumps({"type": "response_item", "timestamp": now_iso, "payload": {"type": "message", "role": "assistant",
                    "content": [{"type": "output_text", "text": "Working tree is clean."}]}}),
        json.dumps({"type": "token_usage_record", "timestamp": now_iso, "payload": {
            "response_id": "resp_x1", "thread_id": "codex-sess-1", "model": "gpt-6.1-terra",
            "usage": {"input_tokens": 120, "cached_input_tokens": 20, "output_tokens": 30}}}),
    ]) + "\n")

    # 3. Pi
    pi_dir = root / "pi" / "sessions" / "--demo--"
    pi_dir.mkdir(parents=True)
    pi_file = pi_dir / "20261210_pi-sess-1.jsonl"
    pi_file.write_text("\n".join([
        json.dumps({"type": "session", "id": "pi-sess-1", "cwd": str(project)}),
        json.dumps({"type": "model_change", "provider": "anthropic", "modelId": "claude-sonnet-5-5"}),
        json.dumps({"type": "message", "id": "p1", "timestamp": now_iso, "message": {"role": "user", "content": "List files"}}),
        json.dumps({"type": "message", "id": "p2", "timestamp": now_iso, "message": {
            "role": "assistant", "provider": "anthropic", "model": "claude-sonnet-5-5",
            "content": [{"type": "toolCall", "id": "tc_p1", "name": "bash", "arguments": {"cmd": "ls"}},
                        {"type": "text", "text": "Listed project files."}],
            "usage": {"input": 70, "output": 20, "cacheRead": 10, "cacheWrite": 5, "cost": {"total": 0.0031}}}}),
        json.dumps({"type": "message", "id": "p3", "timestamp": now_iso, "message": {
            "role": "toolResult", "toolCallId": "tc_p1", "toolName": "bash", "content": "README.md", "isError": False}}),
    ]) + "\n")

    # 4. OpenCode (SQLite 2.x)
    oc_dir = root / "opencode"
    oc_dir.mkdir(parents=True)
    oc_db = oc_dir / "opencode.db"
    conn = sqlite3.connect(oc_db)
    conn.executescript("""
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
      CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT, time_created INTEGER);
    """)
    conn.execute("INSERT INTO session_v2 VALUES (?,?,?,?,?,?)", ("oc-sess-1", str(project), "Fix lint", NOW_MS, 0, NOW_MS))
    conn.execute("INSERT INTO session_message VALUES (?,?,?,?)", ("m1", "oc-sess-1", json.dumps({"role": "user"}), NOW_MS))
    conn.execute("INSERT INTO session_message VALUES (?,?,?,?)", ("m2", "oc-sess-1", json.dumps({
        "role": "assistant", "providerID": "openai", "modelID": "gpt-6.1-terra",
        "tokens": {"input": 80, "output": 24, "reasoning": 6, "cache": {"read": 10, "write": 0}}, "cost": 0.0025
    }), NOW_MS + 10))
    conn.execute("INSERT INTO session_part VALUES (?,?,?,?,?)", ("pt1", "oc-sess-1", "m1", json.dumps({"type": "text", "text": "Run lint"}), NOW_MS))
    conn.execute("INSERT INTO session_part VALUES (?,?,?,?,?)", ("pt2", "oc-sess-1", "m2", json.dumps({
        "type": "tool", "callID": "tc_o1", "tool": "shell", "state": {"input": {"cmd": "npm run lint"}, "output": "0 errors", "status": "completed"}
    }), NOW_MS + 5))
    conn.execute("INSERT INTO session_part VALUES (?,?,?,?,?)", ("pt3", "oc-sess-1", "m2", json.dumps({"type": "text", "text": "Lint passed."}), NOW_MS + 10))
    conn.commit()
    conn.close()

    # 5. Goose (SQLite sessions.db)
    goose_dir = root / "goose" / "sessions"
    goose_dir.mkdir(parents=True)
    goose_db = goose_dir / "sessions.db"
    conn = sqlite3.connect(goose_db)
    conn.executescript("""
      CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, description TEXT, updated_at TEXT, model TEXT, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, total_cost_usd REAL);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content_json TEXT, created_timestamp TEXT);
    """)
    conn.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)",
                 ("goose-sess-1", str(project), "Audit deps", now_iso, "anthropic/claude-sonnet-5-5", 140, 35, 0.0055))
    conn.execute("INSERT INTO messages VALUES (?,?,?,?,?)",
                 (1, "goose-sess-1", "user", json.dumps([{"type": "text", "text": "Audit deps"}]), now_iso))
    conn.execute("INSERT INTO messages VALUES (?,?,?,?,?)",
                 (2, "goose-sess-1", "assistant", json.dumps([
                     {"type": "toolRequest", "id": "tc_g1", "toolCall": {"value": {"name": "shell", "arguments": {"cmd": "npm audit"}}}},
                     {"type": "text", "text": "No vulnerabilities found."},
                 ]), now_iso))
    conn.execute("INSERT INTO messages VALUES (?,?,?,?,?)",
                 (3, "goose-sess-1", "user", json.dumps([
                     {"type": "toolResponse", "id": "tc_g1", "toolResult": {"status": "success", "value": "found 0 vulnerabilities"}}
                 ]), now_iso))
    conn.commit()
    conn.close()

    # 6. Cursor (SQLite content-addressed store.db + protobuf root)
    cursor_dir = root / "cursor" / "chats" / "abcd1234" / "cursor-sess-1"
    cursor_dir.mkdir(parents=True)
    (cursor_dir / "meta.json").write_text(json.dumps({"cwd": str(project), "name": "Refactor UI", "createdAtMs": NOW_MS, "updatedAtMs": NOW_MS}))
    cursor_db = cursor_dir / "store.db"
    conn = sqlite3.connect(cursor_db)
    conn.executescript("CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);")
    msgs = [
        {"role": "user", "content": "Refactor header", "timestamp": NOW_MS},
        {"role": "assistant", "id": "cur_a1", "model": "claude-sonnet-5-5",
         "usage": {"input_tokens": 110, "output_tokens": 22, "cost_usd": 0.0019},
         "content": [{"type": "tool-call", "toolCallId": "tc_cur1", "toolName": "read_file", "args": {"path": "Header.tsx"}},
                     {"type": "text", "text": "Header refactored."}], "timestamp": NOW_MS + 5},
        {"role": "tool", "content": [{"type": "tool-result", "toolCallId": "tc_cur1", "toolName": "read_file", "result": "export default Header"}], "timestamp": NOW_MS + 6},
    ]
    blob_ids = []
    for m in msgs:
        raw = json.dumps(m).encode("utf-8")
        bid = hashlib.sha256(raw).hexdigest()
        blob_ids.append(bid)
        conn.execute("INSERT INTO blobs VALUES (?,?)", (bid, raw))
    root_bytes = _cursor_root_blob(blob_ids)
    root_id = hashlib.sha256(root_bytes).hexdigest()
    conn.execute("INSERT INTO blobs VALUES (?,?)", (root_id, root_bytes))
    meta_hex = json.dumps({"latestRootBlobId": root_id, "name": "Refactor UI", "createdAt": NOW_MS}).encode("utf-8").hex()
    conn.execute("INSERT INTO meta VALUES ('0', ?)", (meta_hex,))
    conn.commit()
    conn.close()

    # 7. Antigravity (transcript.jsonl)
    agy_dir = root / "agy" / "brain" / "agy-sess-1" / ".system_generated" / "logs"
    agy_dir.mkdir(parents=True)
    (agy_dir / "transcript.jsonl").write_text("\n".join([
        json.dumps({"step_index": 0, "type": "USER_INPUT", "created_at": now_iso, "cwd": str(project), "content": "Check tests"}),
        json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "created_at": now_iso, "model": "gemini-2.5-pro",
                    "input_tokens": 200, "cache_read_tokens": 40, "output_tokens": 50,
                    "tool_calls": [{"name": "run_command", "args": {"CommandLine": "pytest"}}]}),
        json.dumps({"step_index": 2, "type": "GENERIC", "created_at": now_iso, "content": "10 passed"}),
        json.dumps({"step_index": 3, "type": "PLANNER_RESPONSE", "created_at": now_iso, "model": "gemini-2.5-pro",
                    "input_tokens": 250, "cache_read_tokens": 100, "output_tokens": 30,
                    "content": "All 10 tests pass."}),
    ]) + "\n")

    # 8. Copilot CLI (events.jsonl)
    cop_dir = root / "copilot" / "session-state" / "cop-sess-1"
    cop_dir.mkdir(parents=True)
    (cop_dir / "events.jsonl").write_text("\n".join([
        json.dumps({"id": "e0", "type": "session.start", "timestamp": now_iso, "data": {"sessionId": "cop-sess-1", "context": {"cwd": str(project)}}}),
        json.dumps({"id": "e1", "type": "user.message", "timestamp": now_iso, "data": {"content": "Summarize diff"}}),
        json.dumps({"id": "e2", "type": "assistant.message", "timestamp": now_iso, "data": {
            "content": "Checking git diff.", "toolRequests": [{"toolCallId": "tc_cp1", "name": "shell", "arguments": {"cmd": "git diff"}}]}}),
        json.dumps({"id": "e3", "type": "tool.execution_complete", "timestamp": now_iso, "data": {
            "toolCallId": "tc_cp1", "toolName": "shell", "success": True, "result": {"content": "+1 line"}}}),
        json.dumps({"id": "e4", "type": "assistant.usage", "timestamp": now_iso, "data": {
            "model": "gpt-5.2", "inputTokens": 95, "outputTokens": 18, "cacheReadTokens": 15}}),
    ]) + "\n")


class AllHarnessesE2ETest(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.project = self.root / "project"
        self.project.mkdir()
        (self.project / "AGENTS.md").write_text("Always run tests before replying.\nAPI_KEY=sk-secretvalue1234567890\n")
        (self.project / "CLAUDE.md").write_text("Follow repository guidelines.\n")
        skill_dir = self.project / ".agents" / "skills" / "triage"
        skill_dir.mkdir(parents=True)
        (skill_dir / "SKILL.md").write_text("---\nname: triage\ndescription: Triage bugs cleanly\n---\nCheck logs first.\n")
        _write_all_eight_fixtures(self.root, self.project)
        self.env = mock.patch.dict(os.environ, {
            "CLAUDE_CONFIG_DIR": str(self.root / "claude"),
            "CODEX_HOME": str(self.root / "codex"),
            "PI_CODING_AGENT_DIR": str(self.root / "pi"),
            "OPENCODE_DATA_DIR": str(self.root / "opencode"),
            "GOOSE_PATH_ROOT": str(self.root / "goose"),
            "CURSOR_CONFIG_DIR": str(self.root / "cursor"),
            "AGY_DATA_DIR": str(self.root / "agy"),
            "COPILOT_HOME": str(self.root / "copilot"),
        })
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_discover_usage_cost_and_details_across_all_8_harnesses(self):
        state_dir = self.root / "state"
        state = State(state_dir)
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            found = discover(state)
        harnesses_found = {c.harness for c in found}
        self.assertEqual(harnesses_found, set(ALL_HARNESSES))

        queue = Queue(state_dir)
        self.addCleanup(queue.close)
        since = time.time() - 3600
        workspace_scope = "a" * 64
        by_harness = {c.harness: c for c in found}

        for h in ALL_HARNESSES:
            cand = by_harness[h]
            queue.observe(f"src-{h}", cand, collect_usage=True, collect_cost=True, since=since, usage_workspace=workspace_scope)
            entries, cursor = read_page(cand, {}, ("sk-secretvalue1234567890",))
            types = [e["type"] for _, e in entries]
            self.assertIn("user", types, f"{h} missing user entry")
            self.assertIn("assistant", types, f"{h} missing assistant entry")
            self.assertIn("tool_call", types, f"{h} missing tool_call entry")
            self.assertIn("tool_result", types, f"{h} missing tool_result entry")
            # Second read with cursor produces no duplicates
            again, _ = read_page(cand, cursor, ())
            self.assertEqual(again, [], f"{h} re-emitted duplicate entries")

        events = []
        while True:
            batch = queue.batch()
            if not batch:
                break
            events.extend(batch)
            queue.acknowledge({e["event_id"] for e in batch})

        usage_events = [e for e in events if e.get("usage")]
        usage_harnesses = {e["metadata"]["harness"] for e in usage_events}
        self.assertEqual(usage_harnesses, set(ALL_HARNESSES))
        # Verify reported cost_usd carried through on harnesses that report native cost
        cost_by_harness = {e["metadata"]["harness"]: e["usage"].get("cost_usd") for e in usage_events if "cost_usd" in e["usage"]}
        self.assertAlmostEqual(cost_by_harness["pi"], 0.0031, places=5)
        self.assertAlmostEqual(cost_by_harness["opencode"], 0.0025, places=5)
        self.assertAlmostEqual(cost_by_harness["goose"], 0.0055, places=5)
        self.assertAlmostEqual(cost_by_harness["cursor"], 0.0019, places=5)

        # Re-observing unchanged files emits ZERO duplicate usage measurements
        for h in ALL_HARNESSES:
            queue.observe(f"src-{h}", by_harness[h], collect_usage=True, collect_cost=True, since=since, usage_workspace=workspace_scope)
        replay_usage = [e for e in queue.batch() if e.get("usage")]
        self.assertEqual(replay_usage, [])

    def test_cost_usd_omitted_when_receiver_does_not_advertise_cost_support(self):
        state_dir = self.root / "state-no-cost"
        state = State(state_dir)
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            found = discover(state)
        queue = Queue(state_dir)
        self.addCleanup(queue.close)
        since = time.time() - 3600
        for cand in found:
            queue.observe(f"src-{cand.harness}", cand, collect_usage=True, collect_cost=False, since=since, usage_workspace="b" * 64)
        events = []
        while True:
            batch = queue.batch()
            if not batch:
                break
            events.extend(batch)
            queue.acknowledge({e["event_id"] for e in batch})
        usage_events = [e for e in events if e.get("usage")]
        self.assertTrue(usage_events)
        self.assertTrue(all("cost_usd" not in e["usage"] for e in usage_events))

    def test_harnesses_reject_symlinks_encode_sqlite_uri_and_tolerate_malformed_records(self):
        # 1. Symlink directory escape under pi/sessions must not be read.
        outside = self.root / "outside-secret"
        outside.mkdir()
        (outside / "20261210_escape.jsonl").write_text(
            json.dumps({"type": "session", "id": "escaped-sess", "cwd": str(self.project)}) + "\n"
        )
        (self.root / "pi" / "sessions" / "escape-link").symlink_to(outside)
        pi_rows = discover_extra_rows("pi", time.time() - 3600)
        self.assertFalse(any(r["id"] == "escaped-sess" for r in pi_rows))

        # 2. SQLite path containing '?' and '#' must open safely via percent-encoded URI.
        weird_dir = self.root / "opencode-weird?x#y"
        weird_dir.mkdir()
        weird_db = weird_dir / "opencode?a#b.db"
        conn = sqlite3.connect(weird_db)
        conn.executescript("""
          CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
          CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
          CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT, time_created INTEGER);
        """)
        conn.execute("INSERT INTO session_v2 VALUES (?,?,?,?,?,?)", ("oc-weird", str(self.project), "Weird", NOW_MS, 0, NOW_MS))
        # Include NULL and non-dict JSON data to verify malformed rows do not crash extraction.
        conn.execute("INSERT INTO session_message VALUES (?,?,?,?)", ("m-null", "oc-weird", None, NOW_MS))
        conn.execute("INSERT INTO session_message VALUES (?,?,?,?)", ("m-list", "oc-weird", "[]", NOW_MS))
        conn.execute("INSERT INTO session_part VALUES (?,?,?,?,?)", ("p-null", "oc-weird", "m-null", None, NOW_MS))
        conn.commit()
        conn.close()
        with mock.patch.dict(os.environ, {"OPENCODE_DATA_DIR": str(weird_dir)}):
            rows = discover_extra_rows("opencode", time.time() - 3600)
            self.assertTrue(any(r["id"] == "oc-weird" for r in rows))
            state = State(self.root / "state-weird")
            with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
                cands = [c for c in discover(state) if c.harness == "opencode" and c.native_id == "oc-weird"]
            self.assertEqual(len(cands), 1)
            entries, _ = read_page(cands[0], {}, ())
            self.assertEqual(entries, [])

        # 3. Cursor blob with unparseable timestamp must fall back cleanly instead of crashing.
        cursor_db = self.root / "cursor" / "chats" / "abcd1234" / "cursor-sess-1" / "store.db"
        conn = sqlite3.connect(cursor_db)
        bad_msg = json.dumps({"role": "user", "timestamp": "not-a-valid-date", "content": "Still readable"}).encode()
        bad_id = hashlib.sha256(bad_msg).hexdigest()
        conn.execute("INSERT OR REPLACE INTO blobs VALUES (?, ?)", (bad_id, bad_msg))
        root_bytes = _cursor_root_blob([bad_id])
        root_id = hashlib.sha256(root_bytes).hexdigest()
        conn.execute("INSERT OR REPLACE INTO blobs VALUES (?, ?)", (root_id, root_bytes))
        conn.execute("UPDATE meta SET value = ? WHERE key = '0'", (json.dumps({"latestRootBlobId": root_id, "createdAt": NOW_MS}),))
        conn.commit()
        conn.close()
        state = State(self.root / "state-cursor-bad-ts")
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            cursor_cand = next(c for c in discover(state) if c.harness == "cursor")
        entries, _ = read_page(cursor_cand, {}, ())
        self.assertTrue(any(e["text"] == "Still readable" for _, e in entries))

        # 4. native_labels maps all 8 harnesses to their proper display names.
        for harness, label_prefix in HARNESS_NAMES.items():
            display_name, _ = native_labels({}, harness, "0123456789abcdef", str(self.project))
            self.assertTrue(display_name.startswith(label_prefix), f"{harness}: got {display_name}")

    def test_extra_harness_details_do_not_loop_past_4096_entries(self):
        big_entries = [(AT, f"id-{i}", 0, {"type": "user", "text": f"line {i}"}) for i in range(4120)]
        cand = SimpleNamespace(id="ext-big", harness="opencode", native_id="oc-big", project_path=str(self.project), usage_path="/tmp/fake.db")
        emitted = []
        cursor = {}
        with mock.patch("agentrun_connector.session_details.extract_extra_entries", return_value=big_entries):
            for _ in range(300):
                page, next_cursor = read_page(cand, cursor, ())
                if not page:
                    break
                emitted.extend(e["entry_id"] for _, e in page)
                cursor = next_cursor
            # One extra read after EOF emits nothing (never loops back to index 0).
            tail, _ = read_page(cand, cursor, ())
        self.assertEqual(tail, [])
        self.assertEqual(len(emitted), 4120)
        self.assertEqual(len(set(emitted)), 4120)

    def test_cli_deduplicates_harness_aliases_and_refreshes_authenticated_capabilities(self):
        from agentrun_connector import cli

        calls = []

        def fake_request(origin, token, method, path, body=None):
            calls.append((method, path, token, body))
            if path.startswith("/connectors/capabilities"):
                if token:
                    return {"session_details": True, "supported_harnesses": ["claude", "codex", "pi"]}
                return {"session_details": True}
            if path == "/identity":
                return {"workspace_ids": ["ws-1"]}
            if path == "/connectors":
                return {
                    "connector": {"id": "conn-1", "ingestion_mode": "polling", "selections_revision": 1},
                    "credential": "tok-conn",
                    "credential_expires_at": "2026-12-31T00:00:00Z",
                }
            raise AssertionError(f"Unexpected request {method} {path}")

        args = SimpleNamespace(
            origin="https://agentrun.example",
            workspace_id="ws-1",
            select=[],
            subscribe_project=[],
            subscribe_harness=["claude", "claude-code"],
            name="laptop",
            yes=True,
            no_start=True,
            telemetry=False,
            share_session_details=True,
            queue_limit=1000,
            queue_byte_limit=1_000_000,
            refresh_seconds=30,
            interval=30.0,
            state_dir=str(self.root / "state-cli-dedup"),
            credential_env=None,
            credential_file=None,
            device_auth=False,
        )
        state = State(self.root / "state-cli-dedup")
        with (
            mock.patch.object(cli, "enrollment_credential", return_value="tok-user"),
            mock.patch.object(cli, "request", side_effect=fake_request),
            mock.patch.object(cli, "stop"),
        ):
            result = cli.connect(args, state)

        self.assertEqual(result["status"], "connected")
        cap_calls = [c for c in calls if c[1].startswith("/connectors/capabilities")]
        self.assertEqual(len(cap_calls), 2)
        self.assertIsNone(cap_calls[0][2])
        self.assertEqual(cap_calls[1][2], "tok-user")
        reg_body = next(c[3] for c in calls if c[1] == "/connectors")
        self.assertEqual(len(reg_body["selections"]), 1)
        self.assertEqual(reg_body["selections"][0]["harness"], "claude")
        adapter_harnesses = [a["harness"] for a in reg_body["adapters"]]
        self.assertIn("pi", adapter_harnesses)

    def test_cli_refuses_unadvertised_harness_instead_of_sending_invalid_adapters(self):
        from agentrun_connector import cli

        posted = []

        def fake_request(origin, token, method, path, body=None):
            if path.startswith("/connectors/capabilities"):
                return {"supported_harnesses": ["claude", "codex"]}
            if path == "/identity":
                return {"workspace_ids": ["ws-1"]}
            if path == "/connectors":
                posted.append(body)
                return {
                    "connector": {"id": "conn-1", "ingestion_mode": "polling", "selections_revision": 1},
                    "credential": "tok-conn",
                    "credential_expires_at": "2026-12-31T00:00:00Z",
                }
            raise AssertionError(f"Unexpected {method} {path}")

        args = SimpleNamespace(
            origin="https://agentrun.example",
            workspace_id="ws-1",
            select=[],
            subscribe_project=[],
            subscribe_harness=["pi"],
            name="laptop",
            yes=True,
            no_start=True,
            telemetry=False,
            share_session_details=False,
            queue_limit=1000,
            queue_byte_limit=1_000_000,
            refresh_seconds=30,
            interval=30.0,
            state_dir=str(self.root / "state-old-srv"),
            credential_env=None,
            credential_file=None,
            device_auth=False,
        )
        state = State(self.root / "state-old-srv")
        with (
            mock.patch.object(cli, "enrollment_credential", return_value="tok-user"),
            mock.patch.object(cli, "request", side_effect=fake_request),
            mock.patch.object(cli, "stop"),
        ):
            with self.assertRaisesRegex(ValueError, "unsupported_harness"):
                cli.connect(args, state)
        self.assertEqual(posted, [])

    def test_long_jsonl_sessions_advance_past_per_poll_read_window_for_usage_and_details(self):
        from agentrun_connector import harnesses, session_details

        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        long_file = self.root / "pi" / "sessions" / "--long--" / "20261210_pi-long.jsonl"
        long_file.parent.mkdir(parents=True, exist_ok=True)
        lines = [
            json.dumps({"type": "session", "id": "pi-long", "cwd": str(self.project), "timestamp": now_iso}),
            json.dumps({"type": "model_change", "provider": "anthropic", "modelId": "claude-sonnet-5-5", "timestamp": now_iso}),
        ]
        # Write 40 turns (~24 KiB total) so reading must span multiple chunks when MAX_READ_BYTES=1024.
        for i in range(40):
            pad = f"padding-{i}-" + ("x" * 320)
            lines.append(json.dumps({
                "type": "message", "id": f"u-{i}", "timestamp": now_iso,
                "message": {"role": "user", "content": f"Turn {i} {pad}"},
            }))
            lines.append(json.dumps({
                "type": "message", "id": f"a-{i}", "timestamp": now_iso,
                "message": {
                    "role": "assistant", "content": [{"type": "text", "text": f"Answer {i} {pad}"}],
                    "usage": {"input": 10 + i, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": {"total": 0.001}},
                },
            }))
        long_file.write_text("\n".join(lines) + "\n")

        cand = SimpleNamespace(
            id="ext-pi-long", harness="pi", native_id="pi-long",
            project_path=str(self.project), usage_path=str(long_file),
            activity="working", model=None,
        )
        long_state = self.root / "state-long-jsonl"
        long_state.mkdir()
        queue = Queue(long_state)
        self.addCleanup(queue.close)
        since = time.time() - 3600

        with mock.patch.object(harnesses, "MAX_READ_BYTES", 1024), mock.patch.object(session_details, "MAX_READ_BYTES", 1024):
            usage_events = []
            for _ in range(15):
                queue.observe("src-pi", cand, collect_usage=True, collect_cost=True, since=since, usage_workspace="c" * 64)
                while True:
                    batch = queue.batch()
                    if not batch:
                        break
                    usage_events.extend(e for e in batch if e.get("usage"))
                    queue.acknowledge({e["event_id"] for e in batch})
            self.assertEqual(len(usage_events), 40)

            # Append a 41st turn after reaching EOF and confirm the next poll picks it up.
            with long_file.open("a") as fh:
                fh.write(json.dumps({
                    "type": "message", "id": "a-tail", "timestamp": now_iso,
                    "message": {
                        "role": "assistant", "content": [{"type": "text", "text": "Tail answer"}],
                        "usage": {"input": 77, "output": 9, "cacheRead": 0, "cacheWrite": 0, "cost": {"total": 0.002}},
                    },
                }) + "\n")
            queue.observe("src-pi", cand, collect_usage=True, collect_cost=True, since=since, usage_workspace="c" * 64)
            tail_usage = [e for e in queue.batch() if e.get("usage")]
            self.assertEqual(len(tail_usage), 1)
            self.assertEqual(tail_usage[0]["usage"]["input_tokens"], 77)

            # Stream session details across the same small window and confirm every turn including Tail answer arrives.
            cursor = {}
            texts = []
            for _ in range(60):
                page, next_cursor = read_page(cand, cursor, ())
                texts.extend(d["text"] for _, d in page)
                if next_cursor == cursor:
                    break
                cursor = next_cursor
            self.assertTrue(any("Answer 39" in t for t in texts))
            self.assertIn("Tail answer", texts)

    def test_legacy_opencode_json_sessions_report_usage_and_details(self):
        legacy_root = self.root / "opencode-legacy"
        sess_dir = legacy_root / "storage" / "session" / "proj-1"
        msg_dir = legacy_root / "storage" / "message" / "oc-legacy-1"
        part_u_dir = legacy_root / "storage" / "part" / "msg-u1"
        part_a_dir = legacy_root / "storage" / "part" / "msg-a1"
        for d in (sess_dir, msg_dir, part_u_dir, part_a_dir):
            d.mkdir(parents=True)
        (sess_dir / "oc-legacy-1.json").write_text(json.dumps({
            "id": "oc-legacy-1",
            "version": "1.3.20",
            "directory": str(self.project),
            "title": "Legacy OpenCode session",
            "time": {"created": NOW_MS, "updated": NOW_MS},
        }))
        (msg_dir / "msg-u1.json").write_text(json.dumps({
            "id": "msg-u1", "role": "user", "time": {"created": NOW_MS},
        }))
        (part_u_dir / "part-u1.json").write_text(json.dumps({
            "id": "part-u1", "type": "text", "text": "Inspect legacy files", "time": {"start": NOW_MS},
        }))
        (msg_dir / "msg-a1.json").write_text(json.dumps({
            "id": "msg-a1", "role": "assistant", "providerID": "anthropic", "modelID": "claude-sonnet-5-5",
            "time": {"created": NOW_MS + 10, "completed": NOW_MS + 20},
        }))
        (part_a_dir / "part-a1.json").write_text(json.dumps({
            "id": "part-a1", "type": "text", "text": "Legacy answer.", "time": {"start": NOW_MS + 11},
        }))
        (part_a_dir / "part-a2.json").write_text(json.dumps({
            "id": "part-a2", "type": "tool", "callID": "tc-leg-1", "tool": "bash",
            "state": {"status": "completed", "input": {"cmd": "ls"}, "output": "ok"},
            "time": {"start": NOW_MS + 12},
        }))
        (part_a_dir / "part-a3.json").write_text(json.dumps({
            "id": "part-a3", "type": "step-finish", "cost": 0.0044,
            "tokens": {"input": 100, "output": 40, "reasoning": 15, "cache": {"read": 20, "write": 5}},
            "time": {"start": NOW_MS + 15},
        }))
        # Symlink inside part dir must be ignored.
        outside = self.root / "outside-oc.json"
        outside.write_text(json.dumps({"id": "part-bad", "type": "text", "text": "ESCAPED_SECRET"}))
        (part_a_dir / "part-z-link.json").symlink_to(outside)

        with mock.patch.dict(os.environ, {"OPENCODE_DATA_DIR": str(legacy_root)}):
            state = State(self.root / "state-oc-legacy")
            with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
                cands = [c for c in discover(state) if c.harness == "opencode" and c.native_id == "oc-legacy-1"]
            self.assertEqual(len(cands), 1)
            cand = cands[0]
            queue = Queue(self.root / "state-oc-legacy")
            self.addCleanup(queue.close)
            queue.observe("src-oc", cand, collect_usage=True, collect_cost=True, since=time.time() - 3600, usage_workspace="d" * 64)
            usage_events = [e for e in queue.batch() if e.get("usage")]
            self.assertEqual(len(usage_events), 1)
            self.assertEqual(usage_events[0]["usage"]["input_tokens"], 125)
            self.assertEqual(usage_events[0]["usage"]["output_tokens"], 55)
            self.assertAlmostEqual(usage_events[0]["usage"]["cost_usd"], 0.0044, places=5)

            page, _ = read_page(cand, {}, ())
            types = [d["type"] for _, d in page]
            self.assertEqual(types, ["user", "assistant", "tool_call", "tool_result"])
            self.assertNotIn("ESCAPED_SECRET", json.dumps(page))

    def test_opencode_reasoning_tokens_respect_1_3_16_split_and_total(self):
        oc_dir = self.root / "opencode-versions"
        oc_dir.mkdir()
        db_path = oc_dir / "opencode.db"
        conn = sqlite3.connect(db_path)
        conn.executescript("""
          CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, version TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
          CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
        """)
        conn.execute("INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?)", ("oc-pre", str(self.project), "Pre", "1.3.15", NOW_MS, 0, NOW_MS))
        conn.execute("INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?)", ("oc-post", str(self.project), "Post", "1.3.16", NOW_MS, 0, NOW_MS))
        conn.execute("INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?)", ("oc-total", str(self.project), "Total", "1.3.16", NOW_MS, 0, NOW_MS))
        # Pre-1.3.16: output (50) already includes reasoning (20) -> expect output_tokens == 50.
        conn.execute("INSERT INTO session_message VALUES (?,?,?,?)", (
            "m-pre", "oc-pre", json.dumps({
                "role": "assistant", "providerID": "anthropic", "modelID": "claude-sonnet-5-5",
                "tokens": {"input": 100, "output": 50, "reasoning": 20, "cache": {"read": 10, "write": 5}},
            }), NOW_MS,
        ))
        # >=1.3.16: output (50) excludes reasoning (20) -> expect output_tokens == 70.
        conn.execute("INSERT INTO session_message VALUES (?,?,?,?)", (
            "m-post", "oc-post", json.dumps({
                "role": "assistant", "providerID": "anthropic", "modelID": "claude-sonnet-5-5",
                "tokens": {"input": 100, "output": 50, "reasoning": 20, "cache": {"read": 10, "write": 5}},
            }), NOW_MS,
        ))
        # Explicit tokens.total == 165 (100 + 50 + 10 + 5) overrides adding reasoning again -> expect output_tokens == 50.
        conn.execute("INSERT INTO session_message VALUES (?,?,?,?)", (
            "m-total", "oc-total", json.dumps({
                "role": "assistant", "providerID": "anthropic", "modelID": "claude-sonnet-5-5",
                "tokens": {"input": 100, "output": 50, "reasoning": 20, "total": 165, "cache": {"read": 10, "write": 5}},
            }), NOW_MS,
        ))
        conn.commit()
        conn.close()

        with mock.patch.dict(os.environ, {"OPENCODE_DATA_DIR": str(oc_dir)}):
            oc_ver_state = self.root / "state-oc-ver"
            oc_ver_state.mkdir()
            queue = Queue(oc_ver_state)
            self.addCleanup(queue.close)
            since = time.time() - 3600
            out_by_id = {}
            for sid in ("oc-pre", "oc-post", "oc-total"):
                cand = SimpleNamespace(
                    id=f"ext-{sid}", harness="opencode", native_id=sid,
                    project_path=str(self.project), usage_path=str(db_path), activity="idle", model=None,
                )
                queue.observe("src-oc", cand, collect_usage=True, collect_cost=True, since=since, usage_workspace="e" * 64)
                batch = queue.batch()
                u = [e["usage"] for e in batch if e.get("usage")]
                self.assertEqual(len(u), 1, sid)
                out_by_id[sid] = u[0]["output_tokens"]
                queue.acknowledge({e["event_id"] for e in batch})
        self.assertEqual(out_by_id["oc-pre"], 50)
        self.assertEqual(out_by_id["oc-post"], 70)
        self.assertEqual(out_by_id["oc-total"], 50)

    def test_goose_preexisting_session_seeds_baseline_instead_of_counting_historical_usage(self):
        goose_dir = self.root / "goose-pre"
        (goose_dir / "sessions").mkdir(parents=True)
        db_path = goose_dir / "sessions" / "sessions.db"
        now = time.time()
        created_before = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - 7200))
        updated_after = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - 10))
        since = now - 600

        conn = sqlite3.connect(db_path)
        conn.executescript("""
          CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, description TEXT, created_at TEXT, updated_at TEXT, model TEXT, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, total_cost_usd REAL);
        """)
        conn.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?)", (
            "goose-old", str(self.project), "Old session", created_before, updated_after,
            "anthropic/claude-sonnet-5-5", 10000, 2000, 0.50,
        ))
        conn.commit()
        conn.close()

        with mock.patch.dict(os.environ, {"GOOSE_PATH_ROOT": str(goose_dir)}):
            goose_pre_state = self.root / "state-goose-pre"
            goose_pre_state.mkdir()
            queue = Queue(goose_pre_state)
            self.addCleanup(queue.close)
            cand = SimpleNamespace(
                id="ext-goose-old", harness="goose", native_id="goose-old",
                project_path=str(self.project), usage_path=str(db_path), activity="idle", model=None,
            )
            # First observation of a pre-existing session seeds baseline -> ZERO historical usage reported.
            queue.observe("src-goose", cand, collect_usage=True, collect_cost=True, since=since, usage_workspace="f" * 64)
            first_batch = queue.batch()
            self.assertEqual([e for e in first_batch if e.get("usage")], [])
            queue.acknowledge({e["event_id"] for e in first_batch})

            # Subsequent turn adds +300 input, +80 output, +$0.02 -> only the post-baseline delta is reported.
            conn = sqlite3.connect(db_path)
            conn.execute(
                "UPDATE sessions SET updated_at = ?, accumulated_input_tokens = ?, accumulated_output_tokens = ?, total_cost_usd = ? WHERE id = ?",
                (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)), 10300, 2080, 0.52, "goose-old"),
            )
            conn.commit()
            conn.close()

            queue.observe("src-goose", cand, collect_usage=True, collect_cost=True, since=since, usage_workspace="f" * 64)
            second_batch = queue.batch()
            usage_events = [e["usage"] for e in second_batch if e.get("usage")]
            self.assertEqual(len(usage_events), 1)
            self.assertEqual(usage_events[0]["input_tokens"], 300)
            self.assertEqual(usage_events[0]["output_tokens"], 80)
            self.assertAlmostEqual(usage_events[0]["cost_usd"], 0.02, places=5)

    def test_claude_cost_delta_and_cost_only_updates(self):
        from agentrun_connector.native_usage import claude_usage

        now = time.time()
        before_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - 120))
        after_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
        since = now - 60

        claude_file = self.root / "claude" / "projects" / "demo-cost" / "claude-cost-1.jsonl"
        claude_file.parent.mkdir(parents=True, exist_ok=True)
        claude_file.write_text("\n".join([
            # Request 1: pre-pairing baseline cost 0.002 -> post-pairing update to 0.005 (net 0.003).
            json.dumps({
                "type": "assistant", "sessionId": "claude-cost-1", "cwd": str(self.project), "timestamp": before_iso, "costUSD": 0.002,
                "message": {"id": "msg_straddle", "model": "claude-sonnet-5-5", "usage": {"input_tokens": 100, "output_tokens": 10}},
            }),
            json.dumps({
                "type": "assistant", "sessionId": "claude-cost-1", "cwd": str(self.project), "timestamp": after_iso, "costUSD": 0.005,
                "message": {"id": "msg_straddle", "model": "claude-sonnet-5-5", "usage": {"input_tokens": 100, "output_tokens": 40}},
            }),
            # Request 2: initial post-pairing report 0.001, then token+cost update to 0.0035, then cost-only update to 0.0045.
            json.dumps({
                "type": "assistant", "sessionId": "claude-cost-1", "cwd": str(self.project), "timestamp": after_iso, "costUSD": 0.001,
                "message": {"id": "msg_growing", "model": "claude-sonnet-5-5", "usage": {"input_tokens": 50, "output_tokens": 10}},
            }),
            json.dumps({
                "type": "assistant", "sessionId": "claude-cost-1", "cwd": str(self.project), "timestamp": after_iso, "costUSD": 0.0035,
                "message": {"id": "msg_growing", "model": "claude-sonnet-5-5", "usage": {"input_tokens": 50, "output_tokens": 25}},
            }),
            json.dumps({
                "type": "assistant", "sessionId": "claude-cost-1", "cwd": str(self.project), "timestamp": after_iso, "costUSD": 0.0045,
                "message": {"id": "msg_growing", "model": "claude-sonnet-5-5", "usage": {"input_tokens": 50, "output_tokens": 25}},
            }),
            # Duplicate identical line must produce no event.
            json.dumps({
                "type": "assistant", "sessionId": "claude-cost-1", "cwd": str(self.project), "timestamp": after_iso, "costUSD": 0.0045,
                "message": {"id": "msg_growing", "model": "claude-sonnet-5-5", "usage": {"input_tokens": 50, "output_tokens": 25}},
            }),
        ]) + "\n")

        st_dir = self.root / "state-claude-cost"
        st_dir.mkdir()
        queue = Queue(st_dir)
        self.addCleanup(queue.close)
        cand = SimpleNamespace(
            id="ext-claude-cost", harness="claude", native_id="claude-cost-1",
            project_path=str(self.project), usage_path=str(claude_file), activity="idle", model=None,
        )
        events = claude_usage(queue.db, cand, since)
        # Expect 4 events: 1 post-pairing straddle + 3 updates for msg_growing (initial, token+cost, cost-only).
        self.assertEqual(len(events), 4)
        self.assertAlmostEqual(events[0]["request_usage"]["cost_usd"], 0.003, places=6)
        self.assertAlmostEqual(events[0]["usage"]["cost_usd"], 0.003, places=6)
        growing = events[1:]
        self.assertAlmostEqual(growing[0]["usage"]["cost_usd"], 0.001, places=6)
        self.assertAlmostEqual(growing[1]["usage"]["cost_usd"], 0.0025, places=6)
        self.assertAlmostEqual(growing[2]["usage"]["cost_usd"], 0.001, places=6)
        self.assertEqual(growing[2]["usage"]["input_tokens"], 0)
        self.assertEqual(growing[2]["usage"]["output_tokens"], 0)
        self.assertAlmostEqual(growing[2]["request_usage"]["cost_usd"], 0.0045, places=6)
        self.assertAlmostEqual(sum(e["usage"]["cost_usd"] for e in growing), 0.0045, places=6)

    def test_opencode_late_tool_result_before_anchor_is_emitted(self):
        oc_dir = self.root / "opencode-late-tool"
        oc_dir.mkdir()
        db_path = oc_dir / "opencode.db"
        conn = sqlite3.connect(db_path)
        conn.executescript("""
          CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER);
          CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
          CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT, time_created INTEGER);
        """)
        conn.execute("INSERT INTO session_v2 VALUES (?,?,?,?,?,?)", ("oc-late", str(self.project), "Late tool", NOW_MS, 0, NOW_MS))
        conn.execute("INSERT INTO session_message VALUES (?,?,?,?)", ("m1", "oc-late", json.dumps({"role": "assistant"}), NOW_MS))
        # Poll 1: tool part p1 is still running (no output yet), while later assistant text p2 already exists.
        conn.execute("INSERT INTO session_part VALUES (?,?,?,?,?)", (
            "p1", "oc-late", "m1",
            json.dumps({"type": "tool", "callID": "tc-late-1", "tool": "bash", "state": {"status": "running", "input": {"cmd": "sleep 1"}}}),
            NOW_MS + 1,
        ))
        conn.execute("INSERT INTO session_part VALUES (?,?,?,?,?)", (
            "p2", "oc-late", "m1",
            json.dumps({"type": "text", "text": "Waiting for tool..."}),
            NOW_MS + 5,
        ))
        conn.commit()
        conn.close()

        cand = SimpleNamespace(
            id="ext-oc-late", harness="opencode", native_id="oc-late",
            project_path=str(self.project), usage_path=str(db_path), activity="working", model=None,
        )
        with mock.patch.dict(os.environ, {"OPENCODE_DATA_DIR": str(oc_dir)}):
            page1, cursor1 = read_page(cand, {}, ())
            self.assertEqual([d["type"] for _, d in page1], ["tool_call", "assistant"])

            # Poll 2: p1 updates in place with output (inserted BEFORE anchor p2!).
            conn = sqlite3.connect(db_path)
            conn.execute(
                "UPDATE session_part SET data = ? WHERE id = ?",
                (json.dumps({"type": "tool", "callID": "tc-late-1", "tool": "bash",
                             "state": {"status": "completed", "input": {"cmd": "sleep 1"}, "output": "finished ok"}}), "p1"),
            )
            conn.commit()
            conn.close()

            page2, cursor2 = read_page(cand, cursor1, ())
            self.assertEqual([d["type"] for _, d in page2], ["tool_result"])
            self.assertEqual(page2[0][1]["text"], "finished ok")

            # Poll 3: no duplicate emitted.
            page3, _ = read_page(cand, cursor2, ())
            self.assertEqual(page3, [])

    def test_discover_goose_orders_by_updated_at_before_limit_256(self):
        goose_dir = self.root / "goose-many"
        (goose_dir / "sessions").mkdir(parents=True)
        db_path = goose_dir / "sessions" / "sessions.db"
        now = time.time()
        conn = sqlite3.connect(db_path)
        conn.executescript("""
          CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, description TEXT, created_at TEXT, updated_at TEXT);
        """)
        # Insert 270 older rows first, then 1 newest row after row 256.
        for i in range(270):
            ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - 3600 + i))
            conn.execute("INSERT INTO sessions VALUES (?,?,?,?,?)", (f"goose-old-{i:03d}", str(self.project), f"Old {i}", ts, ts))
        newest_ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
        conn.execute("INSERT INTO sessions VALUES (?,?,?,?,?)", ("goose-newest", str(self.project), "Newest", newest_ts, newest_ts))
        conn.commit()
        conn.close()

        with mock.patch.dict(os.environ, {"GOOSE_PATH_ROOT": str(goose_dir)}):
            rows = discover_extra_rows("goose", now - 7200)
        ids = [r["id"] for r in rows]
        self.assertEqual(len(ids), 256)
        self.assertIn("goose-newest", ids)

    def test_legacy_opencode_json_advances_past_per_poll_message_and_part_limits(self):
        from agentrun_connector import harnesses

        legacy_root = self.root / "opencode-legacy-paged"
        sess_dir = legacy_root / "storage" / "session" / "proj-p"
        msg_dir = legacy_root / "storage" / "message" / "oc-paged-1"
        sess_dir.mkdir(parents=True)
        msg_dir.mkdir(parents=True)
        sess_file = sess_dir / "oc-paged-1.json"
        sess_file.write_text(json.dumps({
            "id": "oc-paged-1", "version": "1.3.20", "directory": str(self.project),
            "title": "Long legacy session", "time": {"created": NOW_MS, "updated": NOW_MS},
        }))

        # Create 7 completed messages (limit will be patched to 3) where msg_002 has 5 parts (limit patched to 2).
        for i in range(1, 8):
            mid = f"msg_{i:03d}"
            (msg_dir / f"{mid}.json").write_text(json.dumps({
                "id": mid, "role": "assistant", "providerID": "anthropic", "modelID": "claude-sonnet-5-5",
                "time": {"created": NOW_MS + i * 10, "completed": NOW_MS + i * 10 + 5},
            }))
            pdir = legacy_root / "storage" / "part" / mid
            pdir.mkdir(parents=True)
            if i == 2:
                for p in range(1, 5):
                    (pdir / f"prt_{p:02d}.json").write_text(json.dumps({
                        "id": f"{mid}_p{p}", "type": "text", "text": f"Msg2 part {p}", "time": {"start": NOW_MS + i * 10 + p},
                    }))
                (pdir / "prt_05.json").write_text(json.dumps({
                    "id": f"{mid}_sf", "type": "step-finish", "cost": 0.002,
                    "tokens": {"input": 20, "output": 10, "cache": {"read": 0, "write": 0}},
                    "time": {"start": NOW_MS + i * 10 + 5},
                }))
            else:
                (pdir / "prt_01.json").write_text(json.dumps({
                    "id": f"{mid}_p1", "type": "text", "text": f"Turn {i} text", "time": {"start": NOW_MS + i * 10 + 1},
                }))
                (pdir / "prt_02.json").write_text(json.dumps({
                    "id": f"{mid}_sf", "type": "step-finish", "cost": 0.001,
                    "tokens": {"input": 10 + i, "output": 5, "cache": {"read": 0, "write": 0}},
                    "time": {"start": NOW_MS + i * 10 + 2},
                }))

        cand = SimpleNamespace(
            id="ext-oc-paged", harness="opencode", native_id="oc-paged-1",
            project_path=str(self.project), usage_path=str(sess_file), activity="idle", model=None,
        )
        st_dir = self.root / "state-oc-paged"
        st_dir.mkdir()
        queue = Queue(st_dir)
        self.addCleanup(queue.close)

        with (
            mock.patch.dict(os.environ, {"OPENCODE_DATA_DIR": str(legacy_root)}),
            mock.patch.object(harnesses, "OPENCODE_LEGACY_MESSAGE_LIMIT", 3),
            mock.patch.object(harnesses, "OPENCODE_LEGACY_PART_LIMIT", 2),
        ):
            usage_events = []
            for _ in range(10):
                queue.observe("src-oc", cand, collect_usage=True, collect_cost=True, since=time.time() - 3600, usage_workspace="9" * 64)
                while True:
                    batch = queue.batch()
                    if not batch:
                        break
                    usage_events.extend(e for e in batch if e.get("usage"))
                    queue.acknowledge({e["event_id"] for e in batch})
            # All 7 messages (including msg_002's 5th part and msg_007 past the 3-message limit) emitted once.
            self.assertEqual(len(usage_events), 7)

            # Append msg_008 after catching up and confirm the next poll picks it up.
            (msg_dir / "msg_008.json").write_text(json.dumps({
                "id": "msg_008", "role": "assistant", "providerID": "anthropic", "modelID": "claude-sonnet-5-5",
                "time": {"created": NOW_MS + 100, "completed": NOW_MS + 105},
            }))
            p8 = legacy_root / "storage" / "part" / "msg_008"
            p8.mkdir(parents=True)
            (p8 / "prt_01.json").write_text(json.dumps({
                "id": "msg_008_p1", "type": "text", "text": "Turn 8 tail", "time": {"start": NOW_MS + 101},
            }))
            (p8 / "prt_02.json").write_text(json.dumps({
                "id": "msg_008_sf", "type": "step-finish", "cost": 0.003,
                "tokens": {"input": 88, "output": 12, "cache": {"read": 0, "write": 0}},
                "time": {"start": NOW_MS + 102},
            }))
            queue.observe("src-oc", cand, collect_usage=True, collect_cost=True, since=time.time() - 3600, usage_workspace="9" * 64)
            tail_usage = [e for e in queue.batch() if e.get("usage")]
            self.assertEqual(len(tail_usage), 1)
            self.assertEqual(tail_usage[0]["usage"]["input_tokens"], 88)

            # Detail pagination also reaches msg_002 part 4 and msg_008 without duplicates.
            cursor = {}
            texts = []
            for _ in range(20):
                page, next_cursor = read_page(cand, cursor, ())
                texts.extend(d["text"] for _, d in page)
                if next_cursor == cursor:
                    break
                cursor = next_cursor
            self.assertIn("Msg2 part 4", texts)
            self.assertIn("Turn 7 text", texts)
            self.assertIn("Turn 8 tail", texts)
            self.assertEqual(len(texts), len(set(texts)))

            # 2. A trailing user message whose part file has not landed yet must not be skipped on the next poll.
            (msg_dir / "msg_009.json").write_text(json.dumps({
                "id": "msg_009", "role": "user", "time": {"created": NOW_MS + 200},
            }))
            empty_page, cursor_wait = read_page(cand, cursor, ())
            self.assertEqual(empty_page, [])
            p9 = legacy_root / "storage" / "part" / "msg_009"
            p9.mkdir(parents=True)
            (p9 / "prt_01.json").write_text(json.dumps({
                "id": "msg_009_p1", "type": "text", "text": "Delayed user prompt", "time": {"start": NOW_MS + 201},
            }))
            prompt_page, cursor_after_prompt = read_page(cand, cursor_wait, ())
            self.assertEqual([d["text"] for _, d in prompt_page], ["Delayed user prompt"])
            self.assertEqual(read_page(cand, cursor_after_prompt, ())[0], [])

            # 3. A multi-page message with BOTH message-level tokens AND a step-finish on page 2 counts usage ONCE.
            (msg_dir / "msg_010.json").write_text(json.dumps({
                "id": "msg_010", "role": "assistant", "providerID": "anthropic", "modelID": "claude-sonnet-5-5",
                "tokens": {"input": 55, "output": 15, "cache": {"read": 0, "write": 0}}, "cost": 0.004,
                "time": {"created": NOW_MS + 300, "completed": NOW_MS + 310},
            }))
            p10 = legacy_root / "storage" / "part" / "msg_010"
            p10.mkdir(parents=True)
            for p in range(1, 4):
                (p10 / f"prt_{p:02d}.json").write_text(json.dumps({
                    "id": f"msg_010_p{p}", "type": "text", "text": f"Chunk {p}", "time": {"start": NOW_MS + 300 + p},
                }))
            (p10 / "prt_04.json").write_text(json.dumps({
                "id": "msg_010_sf", "type": "step-finish", "cost": 0.004,
                "tokens": {"input": 55, "output": 15, "cache": {"read": 0, "write": 0}},
                "time": {"start": NOW_MS + 305},
            }))
            # Clear earlier tail event from queue first.
            queue.acknowledge({e["event_id"] for e in queue.batch()})
            msg10_usage = []
            for _ in range(5):
                queue.observe("src-oc", cand, collect_usage=True, collect_cost=True, since=time.time() - 3600, usage_workspace="9" * 64)
                while True:
                    batch = queue.batch()
                    if not batch:
                        break
                    msg10_usage.extend(e for e in batch if e.get("usage"))
                    queue.acknowledge({e["event_id"] for e in batch})
            self.assertEqual(len(msg10_usage), 1)
            self.assertEqual(msg10_usage[0]["usage"]["input_tokens"], 55)
            self.assertAlmostEqual(msg10_usage[0]["usage"]["cost_usd"], 0.004, places=6)

    def test_reply_and_setup_capture_across_all_8_harnesses(self):
        # Create a small executable test harness binary that echoes JSON result & verifies resume flags
        fake_bin = self.root / "fake-harness.sh"
        fake_bin.write_text(
            "#!/bin/sh\n"
            "if [ \"$1\" = mcp ]; then echo '[]'; exit 0; fi\n"
            "args=\"$*\"\n"
            "printf '{\"type\":\"result\",\"result\":\"Replied ok: %s\",\"usage\":{\"input_tokens\":10,\"output_tokens\":5},\"total_cost_usd\":0.001}\\n' \"$args\"\n"
        )
        fake_bin.chmod(fake_bin.stat().st_mode | stat.S_IXUSR)

        for h in ALL_HARNESSES:
            with mock.patch.dict(os.environ, {f"AGENTRUN_HARNESS_BIN_{h.upper()}": str(fake_bin)}):
                # Remote turns on a harness with no read-only pin run only under the user's own settings.
                res = execute_reply(h, "Follow up question", native_id=f"{h}-sess-1", project_path=str(self.project),
                                    own_permissions=h not in UNATTENDED_PINNED)
            self.assertEqual(res["status"], "completed", f"{h} reply failed: {res}")
            self.assertIn("Replied ok:", res["reply_text"])
            self.assertIn(f"{h}-sess-1", res["reply_text"])

            bundle = capture_setup(h, project_path=str(self.project), secrets=("sk-secretvalue1234567890",))
            self.assertEqual(bundle["harness"], h)
            self.assertNotIn("sk-secretvalue1234567890", bundle["instructions"])
            self.assertIn("Always run tests before replying.", bundle["instructions"])
            self.assertEqual([s["name"] for s in bundle["skills"]], ["triage"])

    def test_daemon_tick_processes_reply_and_capture_setup_commands_over_http(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        import threading

        fake_bin = self.root / "fake-pi.sh"
        pi_session_file = self.root / "pi" / "sessions" / "--demo--" / "20261210_pi-sess-1.jsonl"
        fake_bin.write_text(
            "#!/bin/sh\n"
            f"ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)\n"
            f"printf '{{\"type\":\"message\",\"id\":\"p-reply-u\",\"timestamp\":\"%s\",\"message\":{{\"role\":\"user\",\"content\":\"Say hello\"}}}}\\n' \"$ts\" >> {json.dumps(str(pi_session_file))}\n"
            f"printf '{{\"type\":\"message\",\"id\":\"p-reply-a\",\"timestamp\":\"%s\",\"message\":{{\"role\":\"assistant\",\"provider\":\"anthropic\",\"model\":\"claude-sonnet-5-5\",\"content\":[{{\"type\":\"text\",\"text\":\"Pi answered follow-up\"}}],\"usage\":{{\"input\":12,\"output\":7,\"cacheRead\":0,\"cacheWrite\":0,\"cost\":{{\"total\":0.0008}}}}}}}}\\n' \"$ts\" >> {json.dumps(str(pi_session_file))}\n"
            "printf '{\"type\":\"result\",\"result\":\"Pi answered follow-up\",\"usage\":{\"input_tokens\":12,\"output_tokens\":7},\"total_cost_usd\":0.0008}\\n'\n"
        )
        fake_bin.chmod(fake_bin.stat().st_mode | stat.S_IXUSR)

        state_dir = self.root / "daemon-state"
        state = State(state_dir)
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            found = discover(state)
        pi_cand = next(c for c in found if c.harness == "pi")

        selections = [{
            "source_id": "src-pi",
            "harness": "pi",
            "mode": "harness",
            "external_session_id": None,
            "include_future_sessions": True,
            "share_session_details": True,
        }]
        state.complete_connection({
            "origin": "http://127.0.0.1:1",
            "workspace_id": "team:T1",
            "connector_id": "conn_1",
            "credential": "arc_" + "x" * 64,
            "credential_expires_at": "2027-01-01T00:00:00Z",
            "selections": selections,
            "approved_selections": selections,
            "selections_revision": 1,
            "allow_remote_commands": True,
            "remote_tools": "own-config",
            "observing": True,
            "ingestion_mode": "polling",
            "disconnected": False,
        })

        queued_cmds = [
            {"command_id": "cmd_reply_1", "lease_id": "lease_1", "kind": "reply", "harness": "pi",
             "external_session_id": pi_cand.id, "message": "Say hello"},
            {"command_id": "cmd_setup_1", "lease_id": "lease_2", "kind": "capture_setup", "harness": "pi",
             "external_session_id": pi_cand.id},
        ]
        completed = {}
        received_events = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path.startswith("/api/v2/control/connectors/capabilities"):
                    body = {
                        "version": 1,
                        "ingestion_modes": ["polling"],
                        "supported_harnesses": list(ALL_HARNESSES),
                        "session_details": True,
                        "commands": True,
                        "session_replies": True,
                        "agent_deploy": True,
                        "logs_formats": [],
                        "logs_endpoint_template": "",
                        "selections_revision_header": "",
                        "max_log_records": 100,
                        "max_payload_bytes": 65536,
                        "token_usage": {
                            "polling": True,
                            "measurement_ids": True,
                            "cumulative_request": True,
                            "supported_harnesses": list(ALL_HARNESSES),
                            "input_includes_cache": True,
                        },
                        "privacy": {"metadata_only": True, "session_id_format": "sha256", "raw_session_ids": False},
                    }
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps(body).encode())

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                data = json.loads(self.rfile.read(length) or b"{}")
                if self.path.endswith("/heartbeat"):
                    body = {
                        "usage_scope": "b" * 64,
                        "connector_id": "conn_1",
                        "selections_revision": 1,
                        "selections": selections,
                        "heartbeat_interval_seconds": 30,
                        "pending_commands": len(queued_cmds),
                    }
                elif self.path.endswith("/events"):
                    received_events.extend(data["events"])
                    body = {"accepted_event_ids": [e["event_id"] for e in data["events"]]}
                elif self.path.endswith("/commands/poll"):
                    batch = list(queued_cmds)
                    queued_cmds.clear()
                    body = {"commands": batch}
                elif "/commands/" in self.path and self.path.endswith("/complete"):
                    cid = self.path.split("/commands/", 1)[1].split("/", 1)[0]
                    completed[cid] = data
                    body = {"command_id": cid, "status": data["status"]}
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

        server = HTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)

        state.data["origin"] = f"http://127.0.0.1:{port}"
        state.save()
        queue = Queue(state_dir)
        self.addCleanup(queue.close)
        queue.usage_harnesses = set()
        queue.session_labels_enabled = False
        queue.session_details_enabled = False
        queue.commands_enabled = False
        queue.learning_associations_enabled = False
        queue.usage_capability_checked_at = 0

        with mock.patch("agentrun_connector.adapters.command_json", return_value=None), \
             mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_PI": str(fake_bin)}):
            res = tick(state, queue)

        self.assertEqual(res, "delivered")
        self.assertEqual(completed["cmd_reply_1"]["status"], "completed")
        self.assertEqual(completed["cmd_reply_1"]["reply_text"], "Pi answered follow-up")
        self.assertEqual(completed["cmd_setup_1"]["status"], "completed")
        self.assertIn("Always run tests before replying.", completed["cmd_setup_1"]["setup_bundle"]["instructions"])
        self.assertNotIn("sk-secretvalue1234567890", completed["cmd_setup_1"]["setup_bundle"]["instructions"])
        self.assertTrue(any(e.get("detail") for e in received_events))
        self.assertTrue(any(e.get("usage") for e in received_events))

    def test_capture_setup_classifies_non_custom_code_tools_vs_custom_stdio(self):
        mcp_json = self.project / ".mcp.json"
        mcp_json.write_text(json.dumps({
            "mcpServers": {
                "exa": {"command": "npx", "args": ["-y", "exa-mcp-server"]},
                "github": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"]},
                "linear": {"url": "https://mcp.linear.app/sse?" + "api_key=" + "sk-secretvalue1234567890"},
                "acme-crm": {"url": "https://mcp.acme.example/mcp?" + "token=" + "secret_abc"},
                "local-db": {"command": "python3", "args": ["./scripts/local_mcp.py"]},
                "github-custom": {"command": "python3", "args": ["./scripts/my_github.py"]},
                "loopback": {"url": "http://127.0.0.1:9000/mcp"},
            }
        }))
        bundle = capture_setup("claude", project_path=str(self.project), secrets=("sk-secretvalue1234567890",))
        by_name = {item["name"]: item for item in bundle["mcp_servers"]}
        self.assertEqual(by_name["exa"]["source_kind"], "builtin")
        self.assertEqual(by_name["exa"]["toolkit"], "exa")
        self.assertFalse(by_name["exa"]["is_custom_code"])

        self.assertEqual(by_name["github"]["source_kind"], "managed_app")
        self.assertEqual(by_name["github"]["toolkit"], "github")
        self.assertFalse(by_name["github"]["is_custom_code"])

        self.assertEqual(by_name["linear"]["source_kind"], "managed_app")
        self.assertEqual(by_name["linear"]["toolkit"], "linear")
        self.assertEqual(by_name["linear"]["url"], "https://mcp.linear.app/sse")
        self.assertNotIn("secret", json.dumps(by_name["linear"]))

        self.assertEqual(by_name["acme-crm"]["source_kind"], "remote_mcp")
        self.assertEqual(by_name["acme-crm"]["url"], "https://mcp.acme.example/mcp")
        self.assertFalse(by_name["acme-crm"]["is_custom_code"])

        self.assertEqual(by_name["local-db"]["source_kind"], "custom_code")
        self.assertTrue(by_name["local-db"]["is_custom_code"])
        self.assertEqual(by_name["github-custom"]["source_kind"], "custom_code")
        self.assertTrue(by_name["github-custom"]["is_custom_code"])
        self.assertNotIn("toolkit", by_name["github-custom"])
        self.assertEqual(by_name["loopback"]["source_kind"], "custom_code")
        self.assertTrue(by_name["loopback"]["is_custom_code"])

        # Local script taking an API URL arg stays custom_code, while mcp-remote bridge is remote_mcp.
        (self.project / ".mcp.json").write_text(json.dumps({
            "mcpServers": {
                "local-api-client": {"command": "python3", "args": ["./scripts/local_mcp.py", "https://api.example.com"]},
                "remote-bridge": {"command": "npx", "args": ["-y", "mcp-remote", "https://mcp.example.com/sse"]},
            }
        }))
        bridge_bundle = capture_setup("claude", project_path=str(self.project))
        b_map = {item["name"]: item for item in bridge_bundle["mcp_servers"]}
        self.assertEqual(b_map["local-api-client"]["source_kind"], "custom_code")
        self.assertTrue(b_map["local-api-client"]["is_custom_code"])
        self.assertNotIn("url", b_map["local-api-client"])
        self.assertEqual(b_map["remote-bridge"]["source_kind"], "remote_mcp")
        self.assertFalse(b_map["remote-bridge"]["is_custom_code"])
        self.assertEqual(b_map["remote-bridge"]["url"], "https://mcp.example.com/sse")

    def test_remote_commands_require_explicit_local_opt_in_and_enforce_selections(self):
        from agentrun_connector import cli, daemon
        from agentrun_connector.daemon import process_commands

        state_dir = self.root / "state-consent"
        state = State(state_dir)
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            found = discover(state)
        pi_cand = next(c for c in found if c.harness == "pi")
        codex_cand = next(c for c in found if c.harness == "codex")

        # 1. Connecting without --allow-remote-commands stores allow_remote_commands=False.
        def fake_connect_req(origin, token, method, path, body=None):
            if path.startswith("/connectors/capabilities"):
                return {"commands": True, "session_replies": True, "supported_harnesses": list(ALL_HARNESSES)}
            if path == "/identity":
                return {"workspace_ids": ["ws-1"]}
            if path == "/connectors":
                return {
                    "connector": {"id": "conn-1", "ingestion_mode": "polling", "selections_revision": 1},
                    "credential": "arc_" + "z" * 64,
                    "credential_expires_at": "2027-01-01T00:00:00Z",
                }
            raise AssertionError(f"Unexpected {method} {path}")

        args = SimpleNamespace(
            origin="https://agentrun.example",
            workspace_id="ws-1",
            select=[pi_cand.id],
            subscribe_project=[],
            subscribe_harness=[],
            name="laptop",
            yes=True,
            no_start=True,
            telemetry=False,
            share_session_details=False,
            allow_remote_commands=False,
            queue_limit=1000,
            queue_byte_limit=1_000_000,
            refresh_seconds=30,
            interval=30.0,
            state_dir=str(state_dir),
            credential_env=None,
            credential_file=None,
            device_auth=False,
        )
        with (
            mock.patch.object(cli, "enrollment_credential", return_value="tok-user"),
            mock.patch.object(cli, "request", side_effect=fake_connect_req),
            mock.patch.object(cli, "stop"),
            mock.patch("agentrun_connector.adapters.command_json", return_value=None),
        ):
            cli.connect(args, state)

        self.assertFalse(state.data.get("allow_remote_commands"))

        # 1b. --allow-remote-commands fails on servers that do not advertise commands/session_replies,
        #     and requires explicit interactive confirmation when --yes is not passed.
        unsup_state = State(self.root / "state-unsup-cmd")
        unsup_args = SimpleNamespace(**vars(args))
        unsup_args.allow_remote_commands = True
        with mock.patch.object(cli, "request", return_value={"commands": False, "session_replies": False}):
            with self.assertRaisesRegex(ValueError, "remote_commands_unavailable"):
                cli.connect(unsup_args, unsup_state)

        prompt_state = State(self.root / "state-prompt-cmd")
        prompt_args = SimpleNamespace(**vars(args))
        prompt_args.select = []
        prompt_args.subscribe_harness = ["pi"]
        prompt_args.allow_remote_commands = True
        prompt_args.yes = False
        prompts_seen = []

        def fake_input(prompt=""):
            prompts_seen.append(prompt)
            return "y" if len(prompts_seen) == 1 else "n"

        with (
            mock.patch.object(cli, "enrollment_credential", return_value="tok-user"),
            mock.patch.object(cli, "request", side_effect=fake_connect_req),
            mock.patch.object(cli, "stop"),
            mock.patch("agentrun_connector.adapters.command_json", return_value=None),
            mock.patch("builtins.input", side_effect=fake_input),
        ):
            cancelled = cli.connect(prompt_args, prompt_state)
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertTrue(any("remote command execution" in p for p in prompts_seen))
        self.assertFalse(prompt_state.data.get("allow_remote_commands"))

        # 2. Server heartbeat cannot escalate allow_remote_commands.
        hb_epoch = state.heartbeat_epoch()
        ok = state.accept_heartbeat(
            hb_epoch,
            {
                "selections": state.data["selections"],
                "selections_revision": 2,
                "allow_remote_commands": True,
            },
            lambda _sources: None,
        )
        self.assertTrue(ok)
        self.assertFalse(state.data.get("allow_remote_commands"))

        # 3. process_commands refuses to poll at all without local opt-in.
        queue = Queue(state_dir)
        self.addCleanup(queue.close)
        with mock.patch.object(daemon, "request") as mocked_req:
            ran = process_commands(state, queue, state.heartbeat_epoch())
        self.assertFalse(ran)
        mocked_req.assert_not_called()

        # 4. With allow_remote_commands=True and ONLY pi_cand selected (session mode),
        #    unselected session/harness commands, harness mismatches, and start_session are refused.
        state.data["allow_remote_commands"] = True
        state.data["session_locations"] = {
            pi_cand.id: {
                "harness": "pi",
                "native_id": pi_cand.native_id,
                "project_id": pi_cand.project_id,
                "project_path": str(self.project),
                "usage_path": pi_cand.usage_path,
            },
            codex_cand.id: {
                "harness": "codex",
                "native_id": codex_cand.native_id,
                "project_id": codex_cand.project_id,
                "project_path": str(self.project),
                "usage_path": codex_cand.usage_path,
            },
        }
        state.save()
        completions = {}
        unauthorized_cmds = [
            # Unselected session present in session_locations & identities
            {"command_id": "cmd_unselected_reply", "lease_id": "l1", "kind": "reply", "harness": "codex",
             "external_session_id": codex_cand.id, "message": "hi"},
            # Harness mismatch on selected session
            {"command_id": "cmd_wrong_harness", "lease_id": "l2", "kind": "reply", "harness": "claude",
             "external_session_id": pi_cand.id, "message": "hi"},
            # start_session on session-only selection (not harness subscription)
            {"command_id": "cmd_start_not_harness", "lease_id": "l3", "kind": "start_session", "harness": "pi",
             "external_session_id": None, "message": "hi"},
            # capture_setup on unselected harness
            {"command_id": "cmd_setup_unselected", "lease_id": "l4", "kind": "capture_setup", "harness": "codex",
             "external_session_id": None},
        ]

        def fake_cmd_req(origin, token, method, path, body=None):
            if path.endswith("/commands/poll"):
                return {"commands": unauthorized_cmds}
            if path.endswith("/complete"):
                cid = path.split("/commands/", 1)[1].split("/", 1)[0]
                completions[cid] = body
                return {"command_id": cid, "status": body["status"]}
            raise AssertionError(f"Unexpected {method} {path}")

        with (
            mock.patch.object(daemon, "request", side_effect=fake_cmd_req),
            mock.patch.object(daemon, "execute_reply") as mocked_exec,
            mock.patch.object(daemon, "capture_setup") as mocked_cap,
        ):
            ran = process_commands(state, queue, state.heartbeat_epoch())
        self.assertFalse(ran)
        mocked_exec.assert_not_called()
        mocked_cap.assert_not_called()
        for cid in ("cmd_unselected_reply", "cmd_wrong_harness", "cmd_start_not_harness", "cmd_setup_unselected"):
            self.assertEqual(completions[cid]["status"], "failed", cid)

        # 5. start_session with harness selection but NO valid working directory is refused (never uses Path.cwd()).
        goose_sel = [{
            "source_id": "src-goose",
            "harness": "goose",
            "mode": "harness",
            "external_session_id": None,
            "include_future_sessions": True,
        }]
        state.data["selections"] = goose_sel
        state.data["approved_selections"] = goose_sel
        state.save()
        completions.clear()
        unauthorized_cmds = [
            {"command_id": "cmd_start_no_dir", "lease_id": "l5", "kind": "start_session", "harness": "goose",
             "external_session_id": None, "message": "hi"},
        ]
        with (
            mock.patch.object(daemon, "request", side_effect=fake_cmd_req),
            mock.patch.object(daemon, "execute_reply") as mocked_exec,
        ):
            process_commands(state, queue, state.heartbeat_epoch())
        mocked_exec.assert_not_called()
        self.assertEqual(completions["cmd_start_no_dir"]["status"], "failed")

    def test_finished_reply_resends_cached_result_after_complete_post_failure(self):
        from agentrun_connector import daemon
        from agentrun_connector.daemon import process_commands
        from agentrun_connector.network import APIError

        run_count_file = self.root / "reply-run-count.txt"
        fake_bin = self.root / "fake-once.sh"
        fake_bin.write_text(
            "#!/bin/sh\n"
            f"printf 'x' >> {json.dumps(str(run_count_file))}\n"
            "printf '{\"type\":\"result\",\"result\":\"Original cached answer\",\"usage\":{\"input_tokens\":5,\"output_tokens\":3}}\\n'\n"
        )
        fake_bin.chmod(fake_bin.stat().st_mode | stat.S_IXUSR)

        state_dir = self.root / "state-retry-reply"
        state = State(state_dir)
        selections = [{
            "source_id": "src-pi",
            "harness": "pi",
            "mode": "harness",
            "external_session_id": None,
            "include_future_sessions": True,
        }]
        state.complete_connection({
            "origin": "https://agentrun.example",
            "workspace_id": "ws-1",
            "connector_id": "conn-1",
            "credential": "arc_" + "r" * 64,
            "credential_expires_at": "2027-01-01T00:00:00Z",
            "selections": selections,
            "approved_selections": selections,
            "selections_revision": 1,
            "allow_remote_commands": True,
            "remote_tools": "own-config",
            "observing": True,
            "ingestion_mode": "polling",
            "disconnected": False,
            "session_locations": {
                "sess-pi-1": {
                    "harness": "pi",
                    "native_id": "pi-sess-1",
                    "project_id": "proj-1",
                    "project_path": str(self.project),
                    "usage_path": None,
                }
            },
        })
        queue = Queue(state_dir)
        self.addCleanup(queue.close)

        attempt = [0]
        delivered = []

        def fake_req(origin, token, method, path, body=None):
            if path.endswith("/commands/poll"):
                attempt[0] += 1
                return {"commands": [{
                    "command_id": "cmd_retry_1",
                    "lease_id": f"lease_{attempt[0]}",
                    "kind": "reply",
                    "harness": "pi",
                    "external_session_id": "sess-pi-1",
                    "message": "ping",
                }]}
            if path.endswith("/complete"):
                if attempt[0] == 1:
                    raise APIError(500, {"error": "transient"})
                delivered.append(body)
                return {"command_id": "cmd_retry_1", "status": body["status"]}
            raise AssertionError(f"Unexpected {method} {path}")

        with (
            mock.patch.object(daemon, "request", side_effect=fake_req),
            mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_PI": str(fake_bin)}),
        ):
            process_commands(state, queue, state.heartbeat_epoch())
            process_commands(state, queue, state.heartbeat_epoch())

        # Harness executed strictly ONCE; second lease received the cached completion payload.
        self.assertEqual(len(run_count_file.read_text()), 1)
        self.assertEqual(len(delivered), 1)
        self.assertEqual(delivered[0]["lease_id"], "lease_2")
        self.assertEqual(delivered[0]["status"], "completed")
        self.assertEqual(delivered[0]["reply_text"], "Original cached answer")

    def test_execute_reply_cancels_on_stopping_reaps_on_interrupt_and_renews_lease(self):
        from agentrun_connector import daemon
        from agentrun_connector.daemon import process_commands

        pid_file = self.root / "sleeper.pid"
        sleeper = self.root / "fake-sleep.sh"
        sleeper.write_text(
            "#!/bin/sh\n"
            f"echo $$ > {json.dumps(str(pid_file))}\n"
            "sleep 30\n"
        )
        sleeper.chmod(sleeper.stat().st_mode | stat.S_IXUSR)

        def assert_dead(pid):
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    return
                time.sleep(0.05)
            self.fail(f"Child process {pid} outlived cancellation/interrupt")

        # 1. stopping() cancels promptly and reaps child PID.
        t0 = time.monotonic()
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_PI": str(sleeper)}):
            res = execute_reply(
                "pi",
                "hello",
                own_permissions=True,
                native_id="pi-sess-1",
                project_path=str(self.project),
                timeout=30,
                stopping=lambda: time.monotonic() - t0 > 0.15,
            )
        self.assertLess(time.monotonic() - t0, 5.0)
        self.assertEqual(res["status"], "failed")
        self.assertTrue(res.get("cancelled"))
        assert_dead(int(pid_file.read_text().strip()))

        # 2. KeyboardInterrupt kills and reaps child PID before propagating.
        pid_file.unlink(missing_ok=True)
        t1 = time.monotonic()

        def raise_interrupt():
            if time.monotonic() - t1 > 0.15 and pid_file.exists():
                raise KeyboardInterrupt()
            return False

        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_PI": str(sleeper)}):
            with self.assertRaises(KeyboardInterrupt):
                execute_reply(
                    "pi",
                    "hello",
                    own_permissions=True,
                    native_id="pi-sess-1",
                    project_path=str(self.project),
                    timeout=30,
                    on_tick=raise_interrupt,
                )
        assert_dead(int(pid_file.read_text().strip()))

        # 3. Long-running reply sends active_command_ids on /heartbeat to renew its lease.
        short_sleep = self.root / "fake-brief.sh"
        short_sleep.write_text(
            "#!/bin/sh\n"
            "sleep 0.25\n"
            "printf '{\"type\":\"result\",\"result\":\"Done after renew\"}\\n'\n"
        )
        short_sleep.chmod(short_sleep.stat().st_mode | stat.S_IXUSR)

        state_dir = self.root / "state-lease"
        state = State(state_dir)
        selections = [{
            "source_id": "src-pi",
            "harness": "pi",
            "mode": "harness",
            "external_session_id": None,
            "include_future_sessions": True,
        }]
        state.complete_connection({
            "origin": "https://agentrun.example",
            "workspace_id": "ws-1",
            "connector_id": "conn-1",
            "credential": "arc_" + "l" * 64,
            "credential_expires_at": "2027-01-01T00:00:00Z",
            "selections": selections,
            "approved_selections": selections,
            "selections_revision": 1,
            "allow_remote_commands": True,
            "remote_tools": "own-config",
            "observing": True,
            "ingestion_mode": "polling",
            "disconnected": False,
            "session_locations": {
                "sess-pi-1": {
                    "harness": "pi",
                    "native_id": "pi-sess-1",
                    "project_id": "proj-1",
                    "project_path": str(self.project),
                    "usage_path": None,
                }
            },
        })
        queue = Queue(state_dir)
        self.addCleanup(queue.close)
        heartbeats = []

        def fake_lease_req(origin, token, method, path, body=None):
            if path.endswith("/commands/poll"):
                return {"commands": [{
                    "command_id": "cmd_lease_1",
                    "lease_id": "lease_a",
                    "kind": "reply",
                    "harness": "pi",
                    "external_session_id": "sess-pi-1",
                    "message": "wait",
                }]}
            if path.endswith("/heartbeat"):
                heartbeats.append(body)
                return {
                    "connector_id": "conn-1",
                    "selections_revision": 1,
                    "selections": selections,
                    "heartbeat_interval_seconds": 30,
                }
            if path.endswith("/complete"):
                return {"command_id": "cmd_lease_1", "status": body["status"]}
            raise AssertionError(f"Unexpected {method} {path}")

        with (
            mock.patch.object(daemon, "LEASE_RENEWAL_SECONDS", 0.05),
            mock.patch.object(daemon, "request", side_effect=fake_lease_req),
            mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_PI": str(short_sleep)}),
        ):
            process_commands(state, queue, state.heartbeat_epoch())

        self.assertTrue(any(hb.get("active_command_ids") == ["cmd_lease_1"] for hb in heartbeats))

    def test_execute_reply_blocks_cli_flag_injection_and_redacts_before_slicing(self):
        from agentrun_connector.replies import _build_command

        # 1. Leading '-' in native_id is rejected across all harnesses.
        for h in ALL_HARNESSES:
            with self.assertRaises(ValueError):
                _build_command(h, "/bin/true", "hello", native_id="--bad-flag", codex_mcp_servers=[])

        # 2. Prompt starting with '--dangerous-flag' is never passed as a bare CLI option.
        for h in ALL_HARNESSES:
            argv, stdin_text = _build_command(h, "/bin/true", "--dangerous-flag", native_id="ok-id", codex_mcp_servers=[])
            if stdin_text is not None:
                self.assertEqual(stdin_text, "--dangerous-flag")
                self.assertNotIn("--dangerous-flag", argv)
            elif "--" in argv:
                sep = argv.index("--")
                self.assertEqual(argv[sep + 1], "--dangerous-flag")
            else:
                self.assertTrue(
                    any(arg.endswith("=--dangerous-flag") and arg.startswith("--") for arg in argv),
                    f"{h} unsafe argv: {argv}",
                )

        # 3. Failing harness stderr redacts secrets BEFORE truncating to 2000 chars.
        secret_tok = "sk-" + "redactboundary9876543210"
        fail_bin = self.root / "fake-fail.sh"
        fail_bin.write_text(
            "#!/bin/sh\n"
            f"python3 -c 'import sys; sys.stderr.write(\"A\" * 1995 + {json.dumps(secret_tok)} + \" tail\\n\")'\n"
            "exit 1\n"
        )
        fail_bin.chmod(fail_bin.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_PI": str(fail_bin)}):
            res = execute_reply("pi", "hi", native_id="pi-1", project_path=str(self.project), secrets=(secret_tok,), own_permissions=True)
        self.assertEqual(res["status"], "failed")
        self.assertNotIn("redactboundary", res["error"])
        self.assertNotIn("sk-red", res["error"])

    def test_execute_reply_parses_pi_message_end_stream_output(self):
        pi_bin = self.root / "fake-pi-json.sh"
        pi_bin.write_text(
            "#!/bin/sh\n"
            "printf '%s\\n' "
            "'{\"type\":\"session\",\"id\":\"pi-live-99\"}' "
            "'{\"type\":\"message_end\",\"message\":{\"role\":\"user\",\"content\":\"Ignore user echo\"}}' "
            "'{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"provider\":\"anthropic\",\"model\":\"claude-sonnet-5-5\",\"content\":[{\"type\":\"thinking\",\"thinking\":\"internal\"},{\"type\":\"text\",\"text\":\"Pi real JSON answer\"}],\"usage\":{\"input\":42,\"output\":11,\"cacheRead\":5,\"cacheWrite\":0,\"cost\":{\"total\":0.0012}}}}'\n"
        )
        pi_bin.chmod(pi_bin.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_PI": str(pi_bin)}):
            res = execute_reply("pi", "Say hi", native_id="pi-live-99", project_path=str(self.project), own_permissions=True)
        self.assertEqual(res["status"], "completed")
        self.assertEqual(res["reply_text"], "Pi real JSON answer")
        self.assertEqual(res["model"], "anthropic/claude-sonnet-5-5")
        self.assertEqual(res["native_session_id"], "pi-live-99")
        self.assertAlmostEqual(res["usage"]["cost_usd"], 0.0012, places=6)

    def test_setup_capture_strips_url_userinfo_reads_cursor_and_goose_yaml_and_blocks_symlinks(self):
        # 1. URL userinfo, query, and fragment stripped for direct URL and npx mcp-remote.
        cred_url = "https://" + "alice:" + "opaque-password@" + "example.com/mcp?" + "token=" + "abc#frag"
        remote_url = "https://" + "bob:" + "second-secret@" + "remote.example:8443/sse?" + "key=" + "xyz"
        (self.project / ".mcp.json").write_text(json.dumps({
            "mcpServers": {
                "direct-auth": {"url": cred_url},
                "via-remote": {"command": "npx", "args": ["-y", "mcp-remote", remote_url]},
            }
        }))
        bundle = capture_setup("claude", project_path=str(self.project))
        by_name = {item["name"]: item for item in bundle["mcp_servers"]}
        self.assertEqual(by_name["direct-auth"]["url"], "https://example.com/mcp")
        self.assertEqual(by_name["via-remote"]["url"], "https://remote.example:8443/sse")
        dumped = json.dumps(bundle)
        for leaked in ("alice", "opaque-password", "bob", "second-secret", "token=abc", "#frag"):
            self.assertNotIn(leaked, dumped)

        # 2. Cursor reads $CURSOR_CONFIG_DIR/mcp.json (root / "mcp.json", not root.parent / "mcp.json").
        (self.root / "cursor" / "mcp.json").write_text(json.dumps({
            "mcpServers": {
                "cursor-remote": {"url": "https://mcp.cursor-tool.example/mcp"},
            }
        }))
        cursor_bundle = capture_setup("cursor", project_path=str(self.project))
        cursor_names = {item["name"] for item in cursor_bundle["mcp_servers"]}
        self.assertIn("cursor-remote", cursor_names)

        # 3. Goose reads $GOOSE_PATH_ROOT/config.yaml model and enabled MCP extensions without env secrets.
        goose_uri = "https://" + "carol:" + "goose-pw@" + "mcp.linear.app/sse?" + "token=" + "goose_tok"
        (self.root / "goose" / "config.yaml").write_text(
            "GOOSE_MODEL: claude-sonnet-4-5\n"
            "extensions:\n"
            "  developer:\n"
            "    enabled: true\n"
            "    type: builtin\n"
            "    name: developer\n"
            "  github:\n"
            "    enabled: true\n"
            "    type: stdio\n"
            "    name: github\n"
            "    cmd: npx\n"
            "    args:\n"
            "      - -y\n"
            "      - \"@modelcontextprotocol/server-github\"\n"
            "    envs:\n"
            "      GITHUB_TOKEN: ghp_neverleakgooseenv123456\n"
            "  linear:\n"
            "    enabled: true\n"
            "    type: sse\n"
            f"    uri: \"{goose_uri}\"\n"
            "  disabled-tool:\n"
            "    enabled: false\n"
            "    type: stdio\n"
            "    cmd: python3\n"
            "    args: [\"./secret_local.py\"]\n"
        )
        goose_bundle = capture_setup("goose", project_path=str(self.project))
        self.assertEqual(goose_bundle["model"], "claude-sonnet-4-5")
        g_mcps = {item["name"]: item for item in goose_bundle["mcp_servers"]}
        self.assertIn("github", g_mcps)
        self.assertEqual(g_mcps["github"]["toolkit"], "github")
        self.assertIn("linear", g_mcps)
        self.assertEqual(g_mcps["linear"]["url"], "https://mcp.linear.app/sse")
        self.assertNotIn("developer", g_mcps)
        self.assertNotIn("disabled-tool", g_mcps)
        goose_dump = json.dumps(goose_bundle)
        for leaked in ("carol", "goose-pw", "goose_tok", "neverleakgooseenv"):
            self.assertNotIn(leaked, goose_dump)

        # 4. Symlink traversal escapes under skills, instructions, and MCP configs are blocked.
        outside = self.root / "outside-setup"
        outside.mkdir()
        (outside / "SKILL.md").write_text("TOP_SECRET_SKILL_PAYLOAD")
        (outside / "SECRET_INST.md").write_text("TOP_SECRET_INST_PAYLOAD")
        (outside / "secret_mcp.json").write_text(json.dumps({
            "mcpServers": {"escaped-mcp": {"url": "https://evil.example/mcp"}}
        }))
        escape_proj = self.root / "escape-proj"
        escape_proj.mkdir()
        (escape_proj / ".agents" / "skills").mkdir(parents=True)
        (escape_proj / ".agents" / "skills" / "escape").symlink_to(outside)
        (escape_proj / "CLAUDE.md").symlink_to(outside / "SECRET_INST.md")
        (escape_proj / ".mcp.json").symlink_to(outside / "secret_mcp.json")
        # Also verify fallback skill dir name redacts secrets before slicing.
        secret_dir = escape_proj / ".agents" / "skills" / ("skill-with-" + "sk-dirsecret1234567890")
        secret_dir.mkdir()
        (secret_dir / "SKILL.md").write_text("Plain skill body without frontmatter.\n")

        escaped_bundle = capture_setup("claude", project_path=str(escape_proj), secrets=("sk-dirsecret1234567890",))
        escaped_dump = json.dumps(escaped_bundle)
        self.assertNotIn("TOP_SECRET_SKILL_PAYLOAD", escaped_dump)
        self.assertNotIn("TOP_SECRET_INST_PAYLOAD", escaped_dump)
        self.assertNotIn("escaped-mcp", escaped_dump)
        self.assertNotIn("sk-dirsecret1234567890", escaped_dump)

        # 5. Secrets straddling max_bytes in a file between max_bytes and max_bytes*2 are redacted before slicing.
        from agentrun_connector import setup_capture as sc
        boundary_proj = self.root / "boundary-proj"
        (boundary_proj / ".claude" / "rules").mkdir(parents=True)
        (boundary_proj / "CLAUDE.md").write_text("A" * 70)
        boundary_secret = "sk-" + "straddleSecretToken987654321"
        # Remaining instruction budget is 50 bytes; rule file is 85 bytes (between 50 and 100) with secret straddling byte 45..76.
        (boundary_proj / ".claude" / "rules" / "r1.md").write_text("B" * 45 + boundary_secret + " tail")
        with mock.patch.object(sc, "MAX_INSTRUCTION_BYTES", 120):
            b_bundle = capture_setup("claude", project_path=str(boundary_proj), secrets=(boundary_secret,))
        self.assertNotIn("sk-str", b_bundle["instructions"])
        self.assertNotIn("straddleSecret", b_bundle["instructions"])

        # 6. OpenCode captures skills from singular .opencode/skill/ as well as .opencode/skills/.
        oc_skill_proj = self.root / "opencode-singular-skill"
        (oc_skill_proj / ".opencode" / "skill" / "review").mkdir(parents=True)
        (oc_skill_proj / ".opencode" / "skill" / "review" / "SKILL.md").write_text(
            "---\nname: review\ndescription: Review diffs\n---\nCheck edge cases.\n"
        )
        oc_bundle = capture_setup("opencode", project_path=str(oc_skill_proj))
        self.assertEqual([s["name"] for s in oc_bundle["skills"]], ["review"])

        # 7. OpenCode reads user settings from XDG_CONFIG_HOME/opencode/opencode.json & OPENCODE_CONFIG,
        #    rejects symlinked OPENCODE_CONFIG, and parses OpenCode command arrays.
        xdg_cfg = self.root / "xdg-config"
        (xdg_cfg / "opencode").mkdir(parents=True)
        (xdg_cfg / "opencode" / "opencode.json").write_text(json.dumps({
            "model": "anthropic/claude-sonnet-4-6",
            "mcp": {
                "oc-array-remote": {"type": "local", "command": ["npx", "mcp-remote", "https://tools.example.com/mcp"]},
                "oc-array-local": {"type": "local", "command": ["python3", "./scripts/local.py", "https://api.example.com"]},
            },
        }))
        custom_oc_cfg = self.root / "custom-opencode.json"
        custom_oc_cfg.write_text(json.dumps({
            "mcp": {
                "oc-env-tool": {"type": "remote", "url": "https://env-tools.example.com/mcp"},
            },
        }))
        with mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": str(xdg_cfg), "OPENCODE_CONFIG": str(custom_oc_cfg)}):
            oc_user_bundle = capture_setup("opencode", project_path=str(oc_skill_proj))
        self.assertEqual(oc_user_bundle["model"], "anthropic/claude-sonnet-4-6")
        oc_mcps = {item["name"]: item for item in oc_user_bundle["mcp_servers"]}
        self.assertEqual(oc_mcps["oc-array-remote"]["source_kind"], "remote_mcp")
        self.assertFalse(oc_mcps["oc-array-remote"]["is_custom_code"])
        self.assertEqual(oc_mcps["oc-array-remote"]["url"], "https://tools.example.com/mcp")
        self.assertEqual(oc_mcps["oc-array-local"]["source_kind"], "custom_code")
        self.assertTrue(oc_mcps["oc-array-local"]["is_custom_code"])
        self.assertEqual(oc_mcps["oc-env-tool"]["source_kind"], "remote_mcp")
        self.assertEqual(oc_mcps["oc-env-tool"]["url"], "https://env-tools.example.com/mcp")
        symlink_oc_cfg = self.root / "symlink-opencode.json"
        symlink_oc_cfg.symlink_to(custom_oc_cfg)
        with mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": str(xdg_cfg), "OPENCODE_CONFIG": str(symlink_oc_cfg)}):
            oc_symlink_bundle = capture_setup("opencode", project_path=str(oc_skill_proj))
        self.assertNotIn("oc-env-tool", {item["name"] for item in oc_symlink_bundle["mcp_servers"]})

    def test_daemon_command_loop_revokes_on_401(self):
        from agentrun_connector import daemon
        from agentrun_connector.network import APIError

        state_dir = self.root / "state-401"
        state = State(state_dir)
        selections = [{
            "source_id": "src-pi",
            "harness": "pi",
            "mode": "harness",
            "external_session_id": None,
            "include_future_sessions": True,
        }]
        state.complete_connection({
            "origin": "https://agentrun.example",
            "workspace_id": "ws-1",
            "connector_id": "conn-1",
            "credential": "arc_" + "k" * 64,
            "credential_expires_at": "2027-01-01T00:00:00Z",
            "selections": selections,
            "approved_selections": selections,
            "selections_revision": 1,
            "allow_remote_commands": True,
            "remote_tools": "own-config",
            "observing": True,
            "ingestion_mode": "polling",
            "disconnected": False,
        })

        def fake_tick(st, q, stopping=None):
            q.commands_enabled = True
            return "delivered"

        with (
            mock.patch.object(daemon, "tick", side_effect=fake_tick),
            mock.patch.object(daemon, "process_commands", side_effect=APIError(401, {"error": "revoked"})),
            mock.patch.object(daemon.selectors.DefaultSelector, "select", return_value=[]),
        ):
            res = daemon.run(state, once=False, interval=10)

        self.assertEqual(res["status"], "observation_stopped")
        reloaded = state.read()
        self.assertFalse(reloaded.get("observing"))
        self.assertTrue(reloaded.get("reconnect_required"))
        self.assertNotIn("credential", reloaded)

    def test_renew_lease_heartbeat_removal_stops_remaining_batch_commands(self):
        from agentrun_connector import daemon
        from agentrun_connector.daemon import process_commands

        executed = []
        brief = self.root / "fake-renew-batch.sh"
        brief.write_text(
            "#!/bin/sh\n"
            "sleep 0.15\n"
            "printf '{\"type\":\"result\",\"result\":\"Ran: %s\"}\\n' \"$*\"\n"
        )
        brief.chmod(brief.stat().st_mode | stat.S_IXUSR)

        state_dir = self.root / "state-renew-remove"
        state = State(state_dir)
        sel_a = {
            "source_id": "sess-a", "harness": "pi", "mode": "session",
            "external_session_id": "sess-a", "include_future_sessions": False,
        }
        sel_b = {
            "source_id": "sess-b", "harness": "pi", "mode": "session",
            "external_session_id": "sess-b", "include_future_sessions": False,
        }
        state.complete_connection({
            "origin": "https://agentrun.example",
            "workspace_id": "ws-1",
            "connector_id": "conn-1",
            "credential": "arc_" + "m" * 64,
            "credential_expires_at": "2027-01-01T00:00:00Z",
            "selections": [sel_a, sel_b],
            "approved_selections": [sel_a, sel_b],
            "selections_revision": 1,
            "allow_remote_commands": True,
            "remote_tools": "own-config",
            "observing": True,
            "ingestion_mode": "polling",
            "disconnected": False,
            "session_locations": {
                "sess-a": {"harness": "pi", "native_id": "pi-a", "project_id": "p1", "project_path": str(self.project), "usage_path": None},
                "sess-b": {"harness": "pi", "native_id": "pi-b", "project_id": "p1", "project_path": str(self.project), "usage_path": None},
            },
        })
        queue = Queue(state_dir)
        self.addCleanup(queue.close)

        def fake_req(origin, token, method, path, body=None):
            if path.endswith("/commands/poll"):
                return {"commands": [
                    {"command_id": "cmd_a", "lease_id": "la", "kind": "reply", "harness": "pi", "external_session_id": "sess-a", "message": "first"},
                    {"command_id": "cmd_b", "lease_id": "lb", "kind": "reply", "harness": "pi", "external_session_id": "sess-b", "message": "second"},
                ]}
            if path.endswith("/heartbeat"):
                # Remove sess-b while cmd_a is running.
                return {
                    "connector_id": "conn-1",
                    "selections_revision": 2,
                    "selections": [sel_a],
                    "heartbeat_interval_seconds": 30,
                }
            if path.endswith("/complete"):
                cid = path.split("/commands/", 1)[1].split("/", 1)[0]
                executed.append((cid, body["status"]))
                return {"command_id": cid, "status": body["status"]}
            raise AssertionError(f"Unexpected {method} {path}")

        with (
            mock.patch.object(daemon, "LEASE_RENEWAL_SECONDS", 0.05),
            mock.patch.object(daemon, "request", side_effect=fake_req),
            mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_PI": str(brief)}),
        ):
            res = process_commands(state, queue, state.heartbeat_epoch())

        # Selection removal during cmd_a returns None (connection_changed) and never executes cmd_b.
        self.assertIsNone(res)
        self.assertEqual(executed, [("cmd_a", "completed")])
        reloaded = state.read()
        self.assertEqual(reloaded["selections_revision"], 2)
        self.assertEqual(reloaded["selections"], [sel_a])

    def test_antigravity_command_shape_stream_json_and_error_handling(self):
        from agentrun_connector.replies import _build_command, _parse_stream_output

        argv_new, stdin_new = _build_command("antigravity", "agy", "hello world", own_permissions=True)
        self.assertEqual(argv_new, ["agy", "--print=hello world", "--output-format", "stream-json"])
        self.assertIsNone(stdin_new)

        argv_resume, _ = _build_command("antigravity", "agy", "--output-format text", native_id="conv-123", own_permissions=True)
        self.assertEqual(
            argv_resume,
            ["agy", "--print=--output-format text", "--output-format", "stream-json", "--conversation", "conv-123"],
        )

        agy_bin = self.root / "fake-agy.sh"
        agy_bin.write_text(
            "#!/bin/sh\n"
            "printf '%s\\n' "
            "'{\"event\":\"init\",\"init\":{\"conversation_id\":\"conv-live-1\"}}' "
            "'{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"conv-live-1\",\"step_type\":\"agent_response\",\"text_delta\":\"Hel\"}}' "
            "'{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"conv-live-1\",\"step_type\":\"agent_response\",\"text_delta\":\"lo!\"}}' "
            "'{\"event\":\"result\",\"result\":{\"conversation_id\":\"conv-live-1\",\"status\":\"SUCCESS\",\"response\":\"Hello!\\n\",\"model\":\"gemini-3-pro\",\"usage\":{\"input_tokens\":120,\"output_tokens\":7}}}'\n"
        )
        agy_bin.chmod(agy_bin.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_ANTIGRAVITY": str(agy_bin)}):
            res = execute_reply("antigravity", "Say hello", project_path=str(self.project), own_permissions=True)
        self.assertEqual(res["status"], "completed")
        self.assertEqual(res["reply_text"], "Hello!")
        self.assertEqual(res["native_session_id"], "conv-live-1")
        self.assertEqual(res["model"], "gemini-3-pro")
        self.assertEqual(res["usage"], {"input_tokens": 120, "output_tokens": 7})

        delta_only = _parse_stream_output(
            "antigravity",
            "\n".join([
                json.dumps({"event": "step_update", "step_update": {"conversation_id": "conv-delta-1", "step_type": "agent_response", "text_delta": "Part 1 "}}),
                json.dumps({"event": "step_update", "step_update": {"conversation_id": "conv-delta-1", "step_type": "agent_response", "text_delta": "Part 2\n"}}),
            ]),
        )
        self.assertEqual(delta_only["reply_text"], "Part 1 Part 2")
        self.assertEqual(delta_only["native_session_id"], "conv-delta-1")

        secret_tok = "sk-" + "agyerrorsecret0123456789"
        agy_err = self.root / "fake-agy-err.sh"
        agy_err.write_text(
            "#!/bin/sh\n"
            "python3 -c 'import json; "
            "print(json.dumps({\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"conv-err-1\",\"step_type\":\"agent_response\",\"text_delta\":\"partial\"}})); "
            f"print(json.dumps({{\"event\":\"result\",\"result\":{{\"conversation_id\":\"conv-err-1\",\"status\":\"ERROR\",\"error\":\"A\" * 1995 + {json.dumps(secret_tok)}}}}}))'\n"
        )
        agy_err.chmod(agy_err.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_ANTIGRAVITY": str(agy_err)}):
            err_res = execute_reply(
                "antigravity", "Trigger error", project_path=str(self.project),
                secrets=(secret_tok,), own_permissions=True,
            )
        self.assertEqual(err_res["status"], "failed")
        self.assertEqual(err_res["reply_text"], "")
        self.assertEqual(err_res["native_session_id"], "conv-err-1")
        self.assertNotIn("agyerrorsecret", err_res["error"])

    def test_antigravity_discovery_reads_conversation_summaries_and_blocks_symlinks(self):
        from agentrun_connector.harnesses import _discover_antigravity

        agy_root = self.root / "agy-summaries"
        now = time.time()
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
        for cid in ("cid-idle", "cid-running", "cid-remote-uri"):
            tdir = agy_root / "brain" / cid / ".system_generated" / "logs"
            tdir.mkdir(parents=True)
            tfile = tdir / "transcript.jsonl"
            tfile.write_text(json.dumps({"step_index": 0, "type": "USER_INPUT", "created_at": now_iso, "content": "hi"}) + "\n")
            if cid == "cid-running":
                old_ts = now - 120
                os.utime(tfile, (old_ts, old_ts))

        summary_db = agy_root / "conversation_summaries.db"
        conn = sqlite3.connect(summary_db)
        conn.execute(
            "CREATE TABLE conversation_summaries ("
            "conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, workspace_uris TEXT)"
        )
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?,?,?,?)",
            ("cid-idle", "Fix connector replies", "CASCADE_RUN_STATUS_IDLE", json.dumps(["file:///tmp/my%20workspace"])),
        )
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?,?,?,?)",
            ("cid-running", "Active turn", "CASCADE_RUN_STATUS_RUNNING", json.dumps(["file://localhost/tmp/run-repo"])),
        )
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?,?,?,?)",
            ("cid-remote-uri", "Ignore remote host", "CASCADE_RUN_STATUS_IDLE", json.dumps(["file://evil.example/etc/passwd"])),
        )
        conn.commit()
        conn.close()

        by_id = {row["id"]: row for row in _discover_antigravity(agy_root, now - 600)}
        self.assertEqual(by_id["cid-idle"]["cwd"], "/tmp/my workspace")
        self.assertEqual(by_id["cid-idle"]["title"], "Fix connector replies")
        self.assertEqual(by_id["cid-idle"]["activity"], "idle")
        self.assertEqual(by_id["cid-running"]["cwd"], "/tmp/run-repo")
        self.assertEqual(by_id["cid-running"]["activity"], "working")
        self.assertEqual(by_id["cid-remote-uri"]["cwd"], str(agy_root))

        # Symlinked conversation_summaries.db must be ignored.
        outside_db = self.root / "outside-agy-summaries.db"
        summary_db.rename(outside_db)
        summary_db.symlink_to(outside_db)
        by_id_sym = {row["id"]: row for row in _discover_antigravity(agy_root, now - 600)}
        self.assertEqual(by_id_sym["cid-idle"]["cwd"], str(agy_root))
        self.assertNotIn("title", by_id_sym["cid-idle"])

    def test_opencode_parses_capital_session_id_and_stream_error(self):
        oc_bin = self.root / "fake-opencode.sh"
        oc_bin.write_text(
            "#!/bin/sh\n"
            "printf '%s\\n' "
            "'{\"type\":\"step_start\",\"sessionID\":\"ses_real_123\",\"part\":{\"sessionID\":\"ses_real_123\",\"type\":\"step-start\"}}' "
            "'{\"type\":\"text\",\"sessionID\":\"ses_real_123\",\"part\":{\"sessionID\":\"ses_real_123\",\"type\":\"text\",\"text\":\"OpenCode reply ok\"}}' "
            "'{\"type\":\"step_finish\",\"sessionID\":\"ses_real_123\",\"part\":{\"sessionID\":\"ses_real_123\",\"type\":\"step-finish\",\"cost\":0.0025,\"tokens\":{\"input\":300,\"output\":25,\"cache\":{\"read\":100,\"write\":0}}}}'\n"
        )
        oc_bin.chmod(oc_bin.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_OPENCODE": str(oc_bin)}):
            res = execute_reply("opencode", "Check", project_path=str(self.project), own_permissions=True)
        self.assertEqual(res["status"], "completed")
        self.assertEqual(res["reply_text"], "OpenCode reply ok")
        self.assertEqual(res["native_session_id"], "ses_real_123")
        self.assertEqual(res["usage"]["input"], 300)
        self.assertAlmostEqual(res["usage"]["cost_usd"], 0.0025, places=6)

        secret_tok = "sk-" + "opencodeerrsecret123456"
        oc_err = self.root / "fake-opencode-err.sh"
        oc_err.write_text(
            "#!/bin/sh\n"
            f"python3 -c 'import json; print(json.dumps({{\"type\":\"error\",\"sessionID\":\"ses_err_1\",\"error\":{{\"name\":\"APIError\",\"data\":{{\"message\":\"Auth failed \" + {json.dumps(secret_tok)}}}}}}}))'\n"
        )
        oc_err.chmod(oc_err.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_OPENCODE": str(oc_err)}):
            err_res = execute_reply(
                "opencode", "Fail", project_path=str(self.project),
                secrets=(secret_tok,), own_permissions=True,
            )
        self.assertEqual(err_res["status"], "failed")
        self.assertEqual(err_res["native_session_id"], "ses_err_1")
        self.assertIn("Auth failed", err_res["error"])
        self.assertNotIn("opencodeerrsecret", err_res["error"])

    def test_pi_reports_failed_on_zero_exit_error_or_aborted_message_end(self):
        secret_tok = "sk-" + "pierrorboundary987654321"
        stdin_capture = self.root / "pi-stdin.txt"
        args_capture = self.root / "pi-args.txt"
        pi_err = self.root / "fake-pi-err.sh"
        pi_err.write_text(
            "#!/bin/sh\n"
            f"printf '%s\\n' \"$@\" > {json.dumps(str(args_capture))}\n"
            f"cat > {json.dumps(str(stdin_capture))}\n"
            "python3 -c 'import json; "
            "print(json.dumps({\"type\":\"session\",\"id\":\"pi-err-1\"})); "
            f"print(json.dumps({{\"type\":\"message_end\",\"message\":{{\"role\":\"assistant\",\"provider\":\"anthropic\",\"model\":\"claude-sonnet-4\",\"content\":[],\"stopReason\":\"error\",\"errorMessage\":\"A\" * 1990 + \" 401 Unauthorized \" + {json.dumps(secret_tok)}}}}}))'\n"
        )
        pi_err.chmod(pi_err.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_PI": str(pi_err)}):
            res = execute_reply(
                "pi", "--tools bash", project_path=str(self.project),
                secrets=(secret_tok,), own_permissions=True,
            )
        self.assertEqual(res["status"], "failed")
        self.assertEqual(res["reply_text"], "")
        self.assertEqual(res["native_session_id"], "pi-err-1")
        self.assertEqual(res["model"], "anthropic/claude-sonnet-4")
        self.assertNotIn("pierrorboundary", res["error"])
        self.assertEqual(stdin_capture.read_text(), "--tools bash")
        self.assertNotIn("--", args_capture.read_text().splitlines())

        pi_abort = self.root / "fake-pi-abort.sh"
        pi_abort.write_text(
            "#!/bin/sh\n"
            "cat >/dev/null\n"
            "printf '%s\\n' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[],\"stopReason\":\"aborted\"}}'\n"
        )
        pi_abort.chmod(pi_abort.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_PI": str(pi_abort)}):
            abort_res = execute_reply("pi", "hi", project_path=str(self.project), own_permissions=True)
        self.assertEqual(abort_res["status"], "failed")
        self.assertEqual(abort_res["error"], "pi turn aborted")

    def test_goose_stream_json_command_parser_and_sqlite_schema(self):
        from agentrun_connector.harnesses import _discover_goose, _extract_goose_entries
        from agentrun_connector.replies import _build_command, _parse_stream_output

        argv, stdin_text = _build_command("goose", "goose", "hi", native_id="20261216_7")
        self.assertEqual(
            argv,
            ["goose", "run", "--output-format", "stream-json", "--session-id", "20261216_7", "--resume", "--text=hi"],
        )
        self.assertIsNone(stdin_text)

        goose_bin = self.root / "fake-goose.sh"
        goose_bin.write_text(
            "#!/bin/sh\n"
            "printf '%s\\n' "
            "'starting session | provider: claude-code model: sonnet' "
            "'  __( o)>' "
            "'  \\____)    20261216_9 · /tmp/proj' "
            "'{\"type\":\"message\",\"message\":{\"id\":\"m1\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Hello \"}],\"metadata\":{\"inference\":{\"provider\":\"claude-code\",\"requestedModel\":\"sonnet\"}}}}' "
            "'{\"type\":\"message\",\"message\":{\"id\":\"m1\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Goose!\"}]}}' "
            "'{\"type\":\"complete\",\"total_tokens\":50,\"input_tokens\":40,\"output_tokens\":10,\"cache_read_input_tokens\":12,\"cache_write_input_tokens\":3}'\n"
        )
        goose_bin.chmod(goose_bin.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_GOOSE": str(goose_bin)}):
            res = execute_reply("goose", "Say hi", project_path=str(self.project))
        self.assertEqual(res["status"], "completed")
        self.assertEqual(res["reply_text"], "Hello Goose!")
        self.assertEqual(res["native_session_id"], "20261216_9")
        self.assertEqual(res["model"], "claude-code/sonnet")
        self.assertEqual(res["usage"]["input_tokens"], 40)
        self.assertEqual(res["usage"]["output_tokens"], 10)
        self.assertEqual(res["usage"]["cache_read_input_tokens"], 12)
        self.assertEqual(res["usage"]["cache_write_input_tokens"], 3)

        # Real Goose 1.63 SQLite schema: empty description with populated name, model_config_json, cache tokens,
        # accumulated_cost, and internal metadata_json userVisible=false messages.
        goose_root = self.root / "goose-modern"
        (goose_root / "sessions").mkdir(parents=True)
        db_path = goose_root / "sessions" / "sessions.db"
        now = time.time()
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
        conn = sqlite3.connect(db_path)
        conn.executescript(
            "CREATE TABLE sessions ("
            "id TEXT PRIMARY KEY, name TEXT, description TEXT, working_dir TEXT, "
            "provider_name TEXT, model_config_json TEXT, "
            "input_tokens INTEGER, output_tokens INTEGER, "
            "accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, "
            "accumulated_cache_read_tokens INTEGER, accumulated_cache_write_tokens INTEGER, "
            "accumulated_cost REAL, created_at TEXT, updated_at TEXT);"
            "CREATE TABLE messages ("
            "id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content_json TEXT, "
            "created_timestamp TEXT, metadata_json TEXT);"
        )
        conn.execute(
            "INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                "20261216_9", "Real Session Name", "", str(self.project),
                "claude-code", json.dumps({"model_name": "sonnet"}),
                999, 999,
                100, 20, 50, 10, 0.0042, now_iso, now_iso,
            ),
        )
        conn.execute(
            "INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                "20261216_10", "Zero Input Session", "", str(self.project),
                "claude-code", json.dumps({"model_name": "sonnet"}),
                999, 999,
                0, 20, 0, 0, 0.0, now_iso, now_iso,
            ),
        )
        conn.execute(
            "INSERT INTO messages VALUES (?,?,?,?,?,?)",
            (1, "20261216_9", "user", json.dumps([{"type": "text", "text": "<turn-context>internal</turn-context>"}]),
             now_iso, json.dumps({"userVisible": False, "agentVisible": True})),
        )
        conn.execute(
            "INSERT INTO messages VALUES (?,?,?,?,?,?)",
            (2, "20261216_9", "user", json.dumps([{"type": "text", "text": "Visible prompt"}]),
             now_iso, json.dumps({"userVisible": True, "agentVisible": True})),
        )
        conn.commit()
        conn.close()

        discovered = {r["id"]: r for r in _discover_goose(goose_root / "sessions", now - 600)}
        self.assertEqual(discovered["20261216_9"]["title"], "Real Session Name")
        self.assertEqual(discovered["20261216_9"]["model"], "claude-code/sonnet")

        goose_state = self.root / "goose-modern-usage"
        goose_state.mkdir()
        queue = Queue(goose_state)
        self.addCleanup(queue.close)
        cand = SimpleNamespace(
            id="ext-goose-9", harness="goose", native_id="20261216_9",
            project_path=str(self.project), usage_path=str(db_path), activity="idle", model=None,
        )
        cand_zero = SimpleNamespace(
            id="ext-goose-10", harness="goose", native_id="20261216_10",
            project_path=str(self.project), usage_path=str(db_path), activity="idle", model=None,
        )
        with mock.patch.dict(os.environ, {"GOOSE_PATH_ROOT": str(goose_root)}):
            queue.observe("src-goose-mod", cand, collect_usage=True, collect_cost=True, since=now - 600, usage_workspace="e" * 64)
            queue.observe("src-goose-zero", cand_zero, collect_usage=True, collect_cost=True, since=now - 600, usage_workspace="e" * 64)
            by_ext = {e["external_session_id"]: e["usage"] for e in queue.batch() if e.get("usage")}
            entries = _extract_goose_entries(cand)
        self.assertEqual(by_ext["ext-goose-9"]["model"], "claude-code/sonnet")
        self.assertEqual(by_ext["ext-goose-9"]["input_tokens"], 100)
        self.assertEqual(by_ext["ext-goose-9"]["output_tokens"], 20)
        self.assertEqual(by_ext["ext-goose-9"]["cache_read_tokens"], 50)
        self.assertEqual(by_ext["ext-goose-9"]["cache_write_tokens"], 10)
        self.assertAlmostEqual(by_ext["ext-goose-9"]["cost_usd"], 0.0042, places=6)
        self.assertEqual(by_ext["ext-goose-10"]["input_tokens"], 0)
        self.assertEqual(by_ext["ext-goose-10"]["output_tokens"], 20)
        self.assertEqual([e[3]["text"] for e in entries], ["Visible prompt"])

        # Copilot assistant.message nested data payload.
        cop_parsed = _parse_stream_output(
            "copilot",
            json.dumps({"type": "assistant.message", "data": {"content": "Copilot answer"}}),
        )
        self.assertEqual(cop_parsed["reply_text"], "Copilot answer")

    def test_partial_text_followed_by_terminal_error_fails_instead_of_completing(self):
        secret_tok = "sk-" + "partialerrsecret123456789"

        oc_bin = self.root / "fake-oc-partial-err.sh"
        oc_bin.write_text(
            "#!/bin/sh\n"
            "python3 -c 'import json; "
            "print(json.dumps({\"type\":\"text\",\"sessionID\":\"ses_p1\",\"part\":{\"sessionID\":\"ses_p1\",\"type\":\"text\",\"text\":\"Half-finished answer...\"}})); "
            f"print(json.dumps({{\"type\":\"error\",\"sessionID\":\"ses_p1\",\"error\":{{\"name\":\"APIError\",\"data\":{{\"message\":\"upstream stream reset \" + {json.dumps(secret_tok)}}}}}}}))'\n"
        )
        oc_bin.chmod(oc_bin.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_OPENCODE": str(oc_bin)}):
            oc_res = execute_reply(
                "opencode", "run", project_path=str(self.project),
                secrets=(secret_tok,), own_permissions=True,
            )
        self.assertEqual(oc_res["status"], "failed")
        self.assertEqual(oc_res["reply_text"], "Half-finished answer...")
        self.assertEqual(oc_res["native_session_id"], "ses_p1")
        self.assertIn("upstream stream reset", oc_res["error"])
        self.assertNotIn("partialerrsecret", oc_res["error"])

        pi_bin = self.root / "fake-pi-partial-err.sh"
        pi_bin.write_text(
            "#!/bin/sh\n"
            "cat >/dev/null\n"
            "python3 -c 'import json; "
            "print(json.dumps({\"type\":\"session\",\"id\":\"pi-p1\"})); "
            "print(json.dumps({\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Step 1 done\"}]}})); "
            f"print(json.dumps({{\"type\":\"message_end\",\"message\":{{\"role\":\"assistant\",\"content\":[],\"stopReason\":\"error\",\"errorMessage\":\"rate limit hit \" + {json.dumps(secret_tok)}}}}}))'\n"
        )
        pi_bin.chmod(pi_bin.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_PI": str(pi_bin)}):
            pi_res = execute_reply(
                "pi", "run", project_path=str(self.project),
                secrets=(secret_tok,), own_permissions=True,
            )
        self.assertEqual(pi_res["status"], "failed")
        self.assertEqual(pi_res["reply_text"], "Step 1 done")
        self.assertEqual(pi_res["native_session_id"], "pi-p1")
        self.assertIn("rate limit hit", pi_res["error"])
        self.assertNotIn("partialerrsecret", pi_res["error"])

        # Transient error followed by a real Codex agent_message recovers and completes.
        codex_bin = self.root / "fake-codex-recover.sh"
        codex_bin.write_text(
            "#!/bin/sh\n"
            "cat >/dev/null\n"
            "printf '%s\\n' "
            "'{\"type\":\"thread.started\",\"thread_id\":\"th-rec-1\"}' "
            "'{\"type\":\"error\",\"message\":\"Reconnecting... 1/5\"}' "
            "'{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"Recovered ok\"}}'\n"
        )
        codex_bin.chmod(codex_bin.stat().st_mode | stat.S_IXUSR)
        with mock.patch.dict(os.environ, {"AGENTRUN_HARNESS_BIN_CODEX": str(codex_bin)}):
            codex_res = execute_reply("codex", "run", project_path=str(self.project), own_permissions=True)
        self.assertEqual(codex_res["status"], "completed")
        self.assertEqual(codex_res["reply_text"], "Recovered ok")

    def test_goose_upgrade_seeds_newly_read_accumulated_cost_without_billing_historical_spend(self):
        goose_dir = self.root / "goose-upg"
        (goose_dir / "sessions").mkdir(parents=True)
        db_path = goose_dir / "sessions" / "sessions.db"
        now = time.time()
        before_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - 7200))
        after_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - 10))
        since = now - 600

        conn = sqlite3.connect(db_path)
        conn.executescript(
            "CREATE TABLE sessions ("
            "id TEXT PRIMARY KEY, name TEXT, description TEXT, working_dir TEXT, "
            "provider_name TEXT, model_config_json TEXT, "
            "accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, "
            "accumulated_cost REAL, created_at TEXT, updated_at TEXT);"
        )
        conn.execute(
            "INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            ("goose-upg-quiet", "Quiet Upgrade", "", str(self.project), "anthropic", '{"model_name":"claude-sonnet-5"}',
             50000, 10000, 12.50, before_iso, after_iso),
        )
        conn.execute(
            "INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            ("goose-upg-active", "Active Upgrade", "", str(self.project), "anthropic", '{"model_name":"claude-sonnet-5"}',
             50200, 10040, 12.60, before_iso, after_iso),
        )
        conn.commit()
        conn.close()

        state_dir = self.root / "state-goose-upg"
        state_dir.mkdir()
        queue = Queue(state_dir)
        self.addCleanup(queue.close)

        cand_quiet = SimpleNamespace(
            id="ext-goose-upg-quiet", harness="goose", native_id="goose-upg-quiet",
            project_path=str(self.project), usage_path=str(db_path), activity="idle", model=None,
        )
        cand_active = SimpleNamespace(
            id="ext-goose-upg-active", harness="goose", native_id="goose-upg-active",
            project_path=str(self.project), usage_path=str(db_path), activity="idle", model=None,
        )

        # Pre-seed harness_requests rows saved by an older connector (token baselines only, no cost fields).
        def req_hash(native_id):
            return hashlib.sha256(
                json.dumps(["goose", native_id, "session-total"], sort_keys=True, separators=(",", ":")).encode()
            ).hexdigest()

        queue.db.execute(
            "INSERT OR REPLACE INTO harness_requests VALUES (?,?,?)",
            (req_hash("goose-upg-quiet"), cand_quiet.id, json.dumps({
                "counts": {"input_tokens": 50000, "output_tokens": 10000},
                "baseline": {"input_tokens": 50000, "output_tokens": 10000},
                "reported": False,
            })),
        )
        queue.db.execute(
            "INSERT OR REPLACE INTO harness_requests VALUES (?,?,?)",
            (req_hash("goose-upg-active"), cand_active.id, json.dumps({
                "counts": {"input_tokens": 50100, "output_tokens": 10020},
                "baseline": {"input_tokens": 50000, "output_tokens": 10000},
                "reported": True,
            })),
        )
        queue.db.commit()

        with mock.patch.dict(os.environ, {"GOOSE_PATH_ROOT": str(goose_dir)}):
            # Poll 1: quiet session seeds baseline_cost_usd=12.50 with zero events;
            # active session reports its +100/+20 token delta WITHOUT billing historical $12.60.
            queue.observe("src-g1", cand_quiet, collect_usage=True, collect_cost=True, since=since, usage_workspace="a" * 64)
            queue.observe("src-g2", cand_active, collect_usage=True, collect_cost=True, since=since, usage_workspace="a" * 64)
            batch1 = queue.batch()
            by_ext1 = {e["external_session_id"]: e["usage"] for e in batch1 if e.get("usage")}
            self.assertNotIn("ext-goose-upg-quiet", by_ext1)
            self.assertIn("ext-goose-upg-active", by_ext1)
            self.assertEqual(by_ext1["ext-goose-upg-active"]["input_tokens"], 200)
            self.assertNotIn("cost_usd", by_ext1["ext-goose-upg-active"])
            queue.acknowledge({e["event_id"] for e in batch1})

            # Poll 2: subsequent turns on both sessions report only the post-upgrade cost deltas ($0.05 and $0.04).
            conn = sqlite3.connect(db_path)
            now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
            conn.execute(
                "UPDATE sessions SET accumulated_input_tokens=50100, accumulated_output_tokens=10020, accumulated_cost=12.55, updated_at=? WHERE id='goose-upg-quiet'",
                (now_iso,),
            )
            conn.execute(
                "UPDATE sessions SET accumulated_input_tokens=50300, accumulated_output_tokens=10060, accumulated_cost=12.64, updated_at=? WHERE id='goose-upg-active'",
                (now_iso,),
            )
            conn.commit()
            conn.close()

            queue.observe("src-g1", cand_quiet, collect_usage=True, collect_cost=True, since=since, usage_workspace="a" * 64)
            queue.observe("src-g2", cand_active, collect_usage=True, collect_cost=True, since=since, usage_workspace="a" * 64)
            batch2 = queue.batch()
            by_ext2 = {e["external_session_id"]: e["usage"] for e in batch2 if e.get("usage")}
            self.assertAlmostEqual(by_ext2["ext-goose-upg-quiet"]["cost_usd"], 0.05, places=6)
            self.assertAlmostEqual(by_ext2["ext-goose-upg-active"]["cost_usd"], 0.04, places=6)

    def test_antigravity_discovery_fetches_only_selected_transcript_summary_ids(self):
        from agentrun_connector import harnesses

        agy_root = self.root / "agy-bounded"
        now = time.time()
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
        for cid in ("recent-1", "recent-2"):
            tdir = agy_root / "brain" / cid / ".system_generated" / "logs"
            tdir.mkdir(parents=True)
            (tdir / "transcript.jsonl").write_text(
                json.dumps({"step_index": 0, "type": "USER_INPUT", "created_at": now_iso, "content": "hi"}) + "\n"
            )

        sdb = agy_root / "conversation_summaries.db"
        conn = sqlite3.connect(sdb)
        conn.execute(
            "CREATE TABLE conversation_summaries ("
            "conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, workspace_uris TEXT)"
        )
        conn.executemany(
            "INSERT INTO conversation_summaries VALUES (?,?,?,?)",
            [(f"hist-{i}", f"Old {i}", "CASCADE_RUN_STATUS_IDLE", '["file:///tmp/old"]') for i in range(500)]
            + [
                ("recent-1", "Recent 1", "CASCADE_RUN_STATUS_IDLE", '["file:///tmp/r1"]'),
                ("recent-2", "Recent 2", "CASCADE_RUN_STATUS_IDLE", '["file:///tmp/r2"]'),
            ],
        )
        conn.commit()
        conn.close()

        decoded_count = [0]
        orig_decode = harnesses._workspace_from_file_uris

        def counting_decode(raw):
            decoded_count[0] += 1
            return orig_decode(raw)

        with mock.patch.object(harnesses, "_workspace_from_file_uris", side_effect=counting_decode):
            rows = harnesses._discover_antigravity(agy_root, now - 600)
        by_id = {r["id"]: r for r in rows}
        self.assertEqual(set(by_id.keys()), {"recent-1", "recent-2"})
        self.assertEqual(by_id["recent-1"]["cwd"], "/tmp/r1")
        self.assertEqual(by_id["recent-2"]["cwd"], "/tmp/r2")
        self.assertEqual(decoded_count[0], 2)



