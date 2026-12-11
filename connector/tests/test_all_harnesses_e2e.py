"""End-to-end unit tests covering all 8 harnesses: discovery, usage/cost, and session details."""

import hashlib
import json
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import time
from unittest import TestCase, mock

from agentrun_connector.adapters import discover
from agentrun_connector.harnesses import ALL_HARNESSES
from agentrun_connector.queue import Queue
from agentrun_connector.session_details import read_page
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
        json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "created_at": now_iso, "model": "gemini-4-neon",
                    "input_tokens": 200, "cache_read_tokens": 40, "output_tokens": 50,
                    "tool_calls": [{"name": "run_command", "args": {"CommandLine": "pytest"}}]}),
        json.dumps({"step_index": 2, "type": "GENERIC", "created_at": now_iso, "content": "10 passed"}),
        json.dumps({"step_index": 3, "type": "PLANNER_RESPONSE", "created_at": now_iso, "model": "gemini-4-neon",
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
            queue.observe(f"src-{h}", cand, collect_usage=True, since=since, usage_workspace=workspace_scope)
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
            queue.observe(f"src-{h}", by_harness[h], collect_usage=True, since=since, usage_workspace=workspace_scope)
        replay_usage = [e for e in queue.batch() if e.get("usage")]
        self.assertEqual(replay_usage, [])

