"""Regression tests for early capture_setup commands before periodic polling ingests local sessions."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest import mock

from agentrun_connector import adapters, daemon
from agentrun_connector.daemon import process_commands, run, stop
from agentrun_connector.harnesses import ALL_HARNESSES
from agentrun_connector.network import response_payload
from agentrun_connector.queue import Queue
from agentrun_connector.state import State


def _write_project(root: Path, name: str, *, instruction_file: str = "CLAUDE.md", instruction_text: str, skill_name: str, secret: str | None = None) -> Path:
    project = root / name
    project.mkdir(parents=True, exist_ok=True)
    body = instruction_text + (f"\nToken: {secret}\n" if secret else "\n")
    (project / instruction_file).write_text(body)
    skill_dir = project / ".claude" / "skills" / skill_name
    if instruction_file == "AGENTS.md":
        skill_dir = project / ".agents" / "skills" / skill_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {skill_name}\ndescription: Skill for {name}\n---\nRun checks for {name}.\n"
    )
    return project


def _write_claude_session(claude_dir: Path, slug: str, session_id: str, cwd: Path, *, mtime: float | None = None) -> Path:
    sdir = claude_dir / "projects" / slug
    sdir.mkdir(parents=True, exist_ok=True)
    fp = sdir / f"{session_id}.jsonl"
    fp.write_text(
        json.dumps({"type": "user", "sessionId": session_id, "cwd": str(cwd), "message": {"role": "user", "content": "Hello"}})
        + "\n"
        + json.dumps({
            "type": "assistant",
            "sessionId": session_id,
            "cwd": str(cwd),
            "timestamp": "2026-12-10T10:00:00Z",
            "message": {
                "id": f"msg-{session_id}",
                "role": "assistant",
                "model": "claude-sonnet-4-6",
                "content": [{"type": "text", "text": "Ready."}],
                "usage": {"input_tokens": 10, "output_tokens": 5},
            },
        })
        + "\n"
    )
    if mtime is not None:
        os.utime(fp, (mtime, mtime))
    return fp


def _write_codex_session(codex_home: Path, session_id: str, cwd: Path, *, mtime: float | None = None) -> Path:
    sdir = codex_home / "sessions" / "2026" / "12" / "10"
    sdir.mkdir(parents=True, exist_ok=True)
    fp = sdir / f"rollout-2026-12-10T10-00-00-{session_id}.jsonl"
    fp.write_text(
        json.dumps({"type": "session_meta", "payload": {"id": session_id, "cwd": str(cwd)}})
        + "\n"
    )
    if mtime is not None:
        os.utime(fp, (mtime, mtime))
    return fp


def _write_pi_session(pi_dir: Path, session_id: str, cwd: Path, *, mtime: float | None = None) -> Path:
    sdir = pi_dir / "sessions" / f"--{cwd.name}--"
    sdir.mkdir(parents=True, exist_ok=True)
    fp = sdir / f"20261210_{session_id}.jsonl"
    fp.write_text(
        json.dumps({"type": "session", "id": session_id, "cwd": str(cwd)})
        + "\n"
        + json.dumps({"type": "model_change", "provider": "anthropic", "modelId": "claude-sonnet-4-6"})
        + "\n"
    )
    if mtime is not None:
        os.utime(fp, (mtime, mtime))
    return fp


class EarlyCaptureSetupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.claude_dir = self.root / "claude-cfg"
        self.codex_home = self.root / "codex-home"
        self.pi_dir = self.root / "pi-agent"
        self.env = {
            "HOME": str(self.home),
            "XDG_CONFIG_HOME": str(self.root / "xdg-cfg"),
            "XDG_DATA_HOME": str(self.root / "xdg-data"),
            "CLAUDE_CONFIG_DIR": str(self.claude_dir),
            "CODEX_HOME": str(self.codex_home),
            "PI_CODING_AGENT_DIR": str(self.pi_dir),
        }
        self._env_patch = mock.patch.dict(os.environ, self.env, clear=False)
        self._env_patch.start()
        self.addCleanup(self._env_patch.stop)

    def _connected_state(
        self,
        name: str,
        selections: list[dict],
        *,
        extra: dict | None = None,
        share_project_names: bool = True,
    ) -> tuple[State, Queue]:
        state_dir = self.root / name
        state = State(state_dir)
        wire_selections = [
            {**selection, **({"share_session_details": True} if share_project_names else {})}
            for selection in selections
        ]
        payload = {
            "origin": "http://127.0.0.1:1",
            "workspace_id": "ws-1",
            "connector_id": "conn-1",
            "credential": "arc_" + "a" * 64,
            "credential_expires_at": "2027-01-01T00:00:00Z",
            "selections": wire_selections,
            "approved_selections": wire_selections,
            "selections_revision": 1,
            "allow_remote_commands": True,
            "remote_tools": "read-only",
            "observing": True,
            "ingestion_mode": "polling",
            "disconnected": False,
        }
        if extra:
            payload.update(extra)
        state.complete_connection(payload)
        queue = Queue(state_dir)
        self.addCleanup(queue.close)
        return state, queue

    def _run_commands(self, state: State, queue: Queue, commands: list[dict], *, stopping=None):
        completions = {}

        def fake_request(_origin, _token, method, path, body=None):
            if path.endswith("/commands/poll"):
                return response_payload(json.dumps({"commands": list(commands)}), method, path)
            if path.endswith("/complete"):
                assert body is not None
                cid = path.split("/commands/", 1)[1].split("/", 1)[0]
                completions[cid] = body
                return {"command_id": cid, "status": body["status"]}
            raise AssertionError(f"Unexpected {method} {path}")

        with mock.patch.object(daemon, "request", side_effect=fake_request):
            result = process_commands(state, queue, state.heartbeat_epoch(), stopping=stopping)
        return result, completions

    def test_metadata_only_capture_hides_project_name_while_reading_setup(self):
        secret = "sk-ant-testsecretvalue1234567890"
        project = _write_project(
            self.root,
            "alpha-app",
            instruction_file="CLAUDE.md",
            instruction_text="Verify all API schemas before editing.",
            skill_name="schema-check",
            secret=secret,
        )
        # Active session exists on disk (even written 5 minutes before pairing), not ingested into session_locations yet.
        _write_claude_session(self.claude_dir, "alpha", "claude-sess-1", project, mtime=time.time() - 300)

        selections = [{
            "source_id": "src-claude",
            "harness": "claude",
            "mode": "harness",
            "external_session_id": None,
            "include_future_sessions": True,
        }]
        state, queue = self._connected_state("state-early-claude", selections, share_project_names=False)
        self.assertEqual(state.data.get("session_locations"), None)

        cmds = [{"command_id": "cmd-claude-1", "lease_id": "lease-1", "kind": "capture_setup", "harness": "claude", "external_session_id": None}]
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            res, completions = self._run_commands(state, queue, cmds)

        self.assertFalse(res)
        done = completions["cmd-claude-1"]
        self.assertEqual(done["status"], "completed")
        bundle = done["setup_bundle"]
        self.assertIsNone(bundle["project_name"])
        self.assertNotIn("alpha-app", bundle["display_name"])
        self.assertEqual(bundle["instruction_files"], ["CLAUDE.md"])
        self.assertIn("Verify all API schemas before editing.", bundle["instructions"])
        self.assertNotIn(secret, bundle["instructions"])
        self.assertNotIn(state.data["credential"], bundle["instructions"])
        self.assertEqual([s["name"] for s in bundle["skills"]], ["schema-check"])
        # On-demand discovery also cached session_locations without allocating enrollable projects.
        saved = State(state.directory).data
        self.assertTrue(saved.get("session_locations"))
        self.assertEqual(saved.get("projects"), {})

    def test_early_capture_setup_picks_most_recent_session_across_codex_and_pi(self):
        older_proj = _write_project(
            self.root,
            "older-repo",
            instruction_file="AGENTS.md",
            instruction_text="Older repo instructions.",
            skill_name="old-skill",
        )
        newer_proj = _write_project(
            self.root,
            "newer-repo",
            instruction_file="AGENTS.md",
            instruction_text="Newer repo instructions.",
            skill_name="new-skill",
        )
        now = time.time()
        _write_codex_session(self.codex_home, "codex-old", older_proj, mtime=now - 600)
        _write_codex_session(self.codex_home, "codex-new", newer_proj, mtime=now - 5)
        _write_pi_session(self.pi_dir, "pi-old", older_proj, mtime=now - 600)
        _write_pi_session(self.pi_dir, "pi-new", newer_proj, mtime=now - 5)

        selections = [
            {"source_id": "src-codex", "harness": "codex", "mode": "harness", "external_session_id": None, "include_future_sessions": True},
            {"source_id": "src-pi", "harness": "pi", "mode": "harness", "external_session_id": None, "include_future_sessions": True},
        ]
        state, queue = self._connected_state("state-codex-pi", selections)
        cmds = [
            {"command_id": "cmd-codex", "lease_id": "l-codex", "kind": "capture_setup", "harness": "codex", "external_session_id": None},
            {"command_id": "cmd-pi", "lease_id": "l-pi", "kind": "capture_setup", "harness": "pi", "external_session_id": None},
        ]
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            _, completions = self._run_commands(state, queue, cmds)

        for cid in ("cmd-codex", "cmd-pi"):
            done = completions[cid]
            self.assertEqual(done["status"], "completed", cid)
            bundle = done["setup_bundle"]
            self.assertEqual(bundle["project_name"], "newer-repo", cid)
            self.assertEqual(bundle["instruction_files"], ["AGENTS.md"], cid)
            self.assertIn("Newer repo instructions.", bundle["instructions"], cid)
            self.assertEqual([s["name"] for s in bundle["skills"]], ["new-skill"], cid)

        # A later poll can return only an older cached session. Merging that subset must
        # not move the older session after the newer one for harness-level setup capture.
        saved_locations = state.data["session_locations"]
        older_codex = next(
            (sid, loc) for sid, loc in saved_locations.items()
            if loc["harness"] == "codex" and loc["native_id"] == "codex-old"
        )
        self.assertTrue(state.apply_connection_epoch(
            state.heartbeat_epoch(),
            lambda latest: daemon._merge_session_locations(latest, {older_codex[0]: older_codex[1]}),
        ))
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            _, later_completions = self._run_commands(
                state,
                queue,
                [{
                    "command_id": "cmd-codex-after-partial-poll",
                    "lease_id": "l-codex-later",
                    "kind": "capture_setup",
                    "harness": "codex",
                    "external_session_id": None,
                }],
            )
        later_bundle = later_completions["cmd-codex-after-partial-poll"]["setup_bundle"]
        self.assertEqual(later_bundle["project_name"], "newer-repo")
        self.assertEqual([s["name"] for s in later_bundle["skills"]], ["new-skill"])

    def test_early_capture_setup_loaded_codex_sessions_prefer_newer_recency_over_sorted_id_order(self):
        older_proj = _write_project(
            self.root,
            "older-alpha",
            instruction_file="AGENTS.md",
            instruction_text="Older alpha instructions.",
            skill_name="alpha-skill",
        )
        newer_proj = _write_project(
            self.root,
            "newer-zeta",
            instruction_file="AGENTS.md",
            instruction_text="Newer zeta instructions.",
            skill_name="zeta-skill",
        )
        now = time.time()
        # Native ID order ("aaa-older" < "zzz-newer") disagrees with rollout file mtimes.
        _write_codex_session(self.codex_home, "aaa-older", older_proj, mtime=now - 600)
        _write_codex_session(self.codex_home, "zzz-newer", newer_proj, mtime=now - 5)

        selections = [{
            "source_id": "src-codex",
            "harness": "codex",
            "mode": "harness",
            "external_session_id": None,
            "include_future_sessions": True,
        }]
        state, queue = self._connected_state("state-codex-loaded-mtime", selections)
        loaded_in_sorted_id_order = [
            {"id": "aaa-older", "cwd": str(older_proj), "status": {"type": "idle"}},
            {"id": "zzz-newer", "cwd": str(newer_proj), "status": {"type": "idle"}},
        ]
        cmds = [{"command_id": "cmd-codex-mtime", "lease_id": "l-1", "kind": "capture_setup", "harness": "codex", "external_session_id": None}]
        with mock.patch("agentrun_connector.adapters.codex_rows", return_value=[dict(row) for row in loaded_in_sorted_id_order]):
            _, completions = self._run_commands(state, queue, cmds)

        done = completions["cmd-codex-mtime"]
        self.assertEqual(done["status"], "completed")
        self.assertEqual(done["setup_bundle"]["project_name"], "newer-zeta")
        self.assertIn("Newer zeta instructions.", done["setup_bundle"]["instructions"])
        self.assertEqual([s["name"] for s in done["setup_bundle"]["skills"]], ["zeta-skill"])

        # Same guarantee when loaded sessions carry updatedAt metadata without rollout files on disk.
        state2, queue2 = self._connected_state("state-codex-loaded-ts", selections)
        loaded_with_timestamps = [
            {"id": "aaa-mem-old", "cwd": str(older_proj), "updatedAt": int(now - 600), "status": {"type": "idle"}},
            {"id": "zzz-mem-new", "cwd": str(newer_proj), "updatedAt": int(now - 5), "status": {"type": "idle"}},
        ]
        cmds2 = [{"command_id": "cmd-codex-ts", "lease_id": "l-2", "kind": "capture_setup", "harness": "codex", "external_session_id": None}]
        with (
            mock.patch("agentrun_connector.adapters.codex_rows", return_value=[dict(row) for row in loaded_with_timestamps]),
            mock.patch("agentrun_connector.adapters.native_rows", side_effect=lambda _h, _s, live: list(live)),
        ):
            _, completions2 = self._run_commands(state2, queue2, cmds2)

        done2 = completions2["cmd-codex-ts"]
        self.assertEqual(done2["status"], "completed")
        self.assertEqual(done2["setup_bundle"]["project_name"], "newer-zeta")
        self.assertEqual([s["name"] for s in done2["setup_bundle"]["skills"]], ["zeta-skill"])

    def test_early_capture_setup_goose_and_opencode_db_sessions_beat_older_legacy_files(self):
        older_db_proj = _write_project(
            self.root,
            "older-db-proj",
            instruction_file="AGENTS.md",
            instruction_text="Older DB session rules.",
            skill_name="older-db-skill",
        )
        newer_db_proj = _write_project(
            self.root,
            "newer-db-proj",
            instruction_file="AGENTS.md",
            instruction_text="Newer DB session rules.",
            skill_name="newer-db-skill",
        )
        legacy_proj = _write_project(
            self.root,
            "legacy-file-proj",
            instruction_file="AGENTS.md",
            instruction_text="Legacy file session rules.",
            skill_name="legacy-skill",
        )
        now = time.time()

        # Goose: sessions.db has two sessions (newest first via updated_at DESC) + older legacy .jsonl file.
        goose_root = self.root / "goose-root"
        goose_sessions = goose_root / "sessions"
        goose_sessions.mkdir(parents=True)
        goose_db = goose_sessions / "sessions.db"
        conn = sqlite3.connect(str(goose_db))
        try:
            conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT, description TEXT, updated_at TEXT)")
            goose_old = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - 3600))
            goose_new = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - 60))
            conn.execute("INSERT INTO sessions VALUES (?, ?, ?, ?)", ("g-old", str(older_db_proj), "Old", goose_old))
            conn.execute("INSERT INTO sessions VALUES (?, ?, ?, ?)", ("g-new", str(newer_db_proj), "New", goose_new))
            conn.commit()
        finally:
            conn.close()
        os.utime(goose_db, (now - 60, now - 60))
        goose_legacy = goose_sessions / "legacy-goose.jsonl"
        goose_legacy.write_text(json.dumps({"id": "g-legacy", "working_dir": str(legacy_proj)}) + "\n")
        os.utime(goose_legacy, (now - 600, now - 600))

        # OpenCode: opencode.db has a recently resumed DB session + older legacy storage/session JSON file.
        oc_data = self.root / "xdg-data" / "opencode"
        oc_data.mkdir(parents=True)
        oc_db = oc_data / "opencode.db"
        oc_conn = sqlite3.connect(str(oc_db))
        try:
            oc_conn.execute("CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_updated INTEGER)")
            oc_conn.execute("INSERT INTO session VALUES (?, ?, ?, ?)", ("oc-old", str(older_db_proj), "Old", int((now - 3600) * 1000)))
            oc_conn.execute("INSERT INTO session VALUES (?, ?, ?, ?)", ("oc-new", str(newer_db_proj), "New", int((now - 60) * 1000)))
            oc_conn.commit()
        finally:
            oc_conn.close()
        os.utime(oc_db, (now - 60, now - 60))
        oc_legacy_dir = oc_data / "storage" / "session" / "proj1"
        oc_legacy_dir.mkdir(parents=True)
        oc_legacy = oc_legacy_dir / "oc-legacy.json"
        oc_legacy.write_text(json.dumps({"id": "oc-legacy", "directory": str(legacy_proj), "title": "Legacy"}))
        os.utime(oc_legacy, (now - 600, now - 600))

        selections = [
            {"source_id": "src-goose", "harness": "goose", "mode": "harness", "external_session_id": None, "include_future_sessions": True},
            {"source_id": "src-opencode", "harness": "opencode", "mode": "harness", "external_session_id": None, "include_future_sessions": True},
        ]
        state, queue = self._connected_state("state-mixed-db-legacy", selections)
        cmds = [
            {"command_id": "cmd-goose-db", "lease_id": "l-1", "kind": "capture_setup", "harness": "goose", "external_session_id": None},
            {"command_id": "cmd-oc-db", "lease_id": "l-2", "kind": "capture_setup", "harness": "opencode", "external_session_id": None},
        ]
        with mock.patch.dict(os.environ, {"GOOSE_PATH_ROOT": str(goose_root)}):
            _, completions = self._run_commands(state, queue, cmds)

            observed_goose, _ = daemon.observe_harness(
                state,
                "goose",
                selections=selections,
                since=now - 30 * 86400,
                persist_poll_state=False,
            )
            observed_opencode, _ = daemon.observe_harness(
                state,
                "opencode",
                selections=selections,
                since=now - 30 * 86400,
                persist_poll_state=False,
            )

        goose_recency = {candidate.native_id: candidate.updated_at for candidate in observed_goose}
        self.assertLess(goose_recency["g-old"], goose_recency["g-new"])
        self.assertAlmostEqual(goose_recency["g-new"], now - 60, delta=1)
        opencode_recency = {candidate.native_id: candidate.updated_at for candidate in observed_opencode}
        self.assertLess(opencode_recency["oc-old"], opencode_recency["oc-new"])
        self.assertAlmostEqual(opencode_recency["oc-new"], now - 60, delta=1)

        for cid in ("cmd-goose-db", "cmd-oc-db"):
            done = completions[cid]
            self.assertEqual(done["status"], "completed", cid)
            self.assertEqual(done["setup_bundle"]["project_name"], "newer-db-proj", cid)
            self.assertIn("Newer DB session rules.", done["setup_bundle"]["instructions"], cid)
            self.assertEqual([s["name"] for s in done["setup_bundle"]["skills"]], ["newer-db-skill"], cid)

        # When the legacy JSONL file is actually newer than the DB, the legacy file wins.
        os.utime(goose_legacy, (now - 5, now - 5))
        state2, queue2 = self._connected_state("state-mixed-legacy-newer", selections)
        with mock.patch.dict(os.environ, {"GOOSE_PATH_ROOT": str(goose_root)}):
            _, comp_legacy = self._run_commands(
                state2,
                queue2,
                [{"command_id": "cmd-goose-legacy", "lease_id": "l-3", "kind": "capture_setup", "harness": "goose", "external_session_id": None}],
            )
        self.assertEqual(comp_legacy["cmd-goose-legacy"]["status"], "completed")
        self.assertEqual(comp_legacy["cmd-goose-legacy"]["setup_bundle"]["project_name"], "legacy-file-proj")

    def test_early_capture_setup_subscribe_project_only_reads_subscribed_project(self):
        allowed_proj = _write_project(
            self.root,
            "allowed-proj",
            instruction_file="CLAUDE.md",
            instruction_text="Allowed project guidelines.",
            skill_name="allowed-skill",
        )
        other_proj = _write_project(
            self.root,
            "other-proj",
            instruction_file="CLAUDE.md",
            instruction_text="Secret other project instructions.",
            skill_name="other-skill",
        )
        now = time.time()
        _write_claude_session(self.claude_dir, "allowed", "sess-allowed", allowed_proj, mtime=now - 120)
        # Newer session in another project MUST NOT be captured or allocated.
        _write_claude_session(self.claude_dir, "other", "sess-other", other_proj, mtime=now - 2)

        state, queue = self._connected_state("state-sub-proj", [])
        project_id = state.project("claude", str(allowed_proj))
        selections = [{
            "source_id": project_id,
            "harness": "claude",
            "mode": "project",
            "external_session_id": None,
            "include_future_sessions": True,
            "share_session_details": True,
        }]
        state.complete_connection({**state.data, "selections": selections, "approved_selections": selections})

        cmds = [{"command_id": "cmd-proj-1", "lease_id": "l-1", "kind": "capture_setup", "harness": "claude", "external_session_id": None}]
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            _, completions = self._run_commands(state, queue, cmds)

        done = completions["cmd-proj-1"]
        self.assertEqual(done["status"], "completed")
        bundle = done["setup_bundle"]
        self.assertEqual(bundle["project_name"], "allowed-proj")
        self.assertEqual(bundle["instruction_files"], ["CLAUDE.md"])
        self.assertIn("Allowed project guidelines.", bundle["instructions"])
        self.assertNotIn("Secret other project instructions.", bundle["instructions"])
        self.assertEqual([s["name"] for s in bundle["skills"]], ["allowed-skill"])

        saved = State(state.directory).data
        self.assertNotIn(f"claude:{other_proj}", saved["projects"])
        self.assertNotIn("claude:sess-other", saved["identities"])

        # Explicit ext_session belonging to an unselected project is refused without capturing other_proj.
        other_sid = state.identity("claude", "sess-other")
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            _, comp_other = self._run_commands(
                state,
                queue,
                [{"command_id": "cmd-proj-other-sess", "lease_id": "l-2", "kind": "capture_setup", "harness": "claude", "external_session_id": other_sid}],
            )
        self.assertEqual(comp_other["cmd-proj-other-sess"]["status"], "failed")
        self.assertIn("not authorized", comp_other["cmd-proj-other-sess"]["error"])
        self.assertNotIn("setup_bundle", comp_other["cmd-proj-other-sess"])

    def test_capture_setup_project_id_selects_one_of_multiple_subscribed_projects(self):
        first = _write_project(
            self.root,
            "first-proj",
            instruction_file="CLAUDE.md",
            instruction_text="First project guidelines.",
            skill_name="first-skill",
        )
        second = _write_project(
            self.root,
            "second-proj",
            instruction_file="CLAUDE.md",
            instruction_text="Second project guidelines.",
            skill_name="second-skill",
        )
        now = time.time()
        _write_claude_session(self.claude_dir, "first", "sess-first", first, mtime=now - 120)
        _write_claude_session(self.claude_dir, "second", "sess-second", second, mtime=now - 2)
        state, queue = self._connected_state("state-two-projects", [])
        first_id = state.project("claude", str(first))
        second_id = state.project("claude", str(second))
        selections = [
            {
                "source_id": project_id,
                "harness": "claude",
                "mode": "project",
                "external_session_id": None,
                "include_future_sessions": True,
                "share_session_details": True,
            }
            for project_id in (first_id, second_id)
        ]
        state.complete_connection({**state.data, "selections": selections, "approved_selections": selections})

        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            _, completions = self._run_commands(
                state,
                queue,
                [{
                    "command_id": "cmd-first",
                    "lease_id": "l-1",
                    "kind": "capture_setup",
                    "harness": "claude",
                    "external_session_id": None,
                    "project_id": first_id,
                }],
            )

        bundle = completions["cmd-first"]["setup_bundle"]
        self.assertEqual(bundle["project_name"], "first-proj")
        self.assertIn("First project guidelines.", bundle["instructions"])
        self.assertNotIn("Second project guidelines.", bundle["instructions"])

    def test_early_capture_setup_subscribe_project_without_session_uses_project_dir_or_fails_if_missing(self):
        sub_proj = _write_project(
            self.root,
            "sub-only-proj",
            instruction_file="CLAUDE.md",
            instruction_text="Subscribed project without active session.",
            skill_name="sub-skill",
        )
        state, queue = self._connected_state("state-sub-proj-nosess", [])
        project_id = state.project("claude", str(sub_proj))
        selections = [{
            "source_id": project_id,
            "harness": "claude",
            "mode": "project",
            "external_session_id": None,
            "include_future_sessions": True,
            "share_session_details": True,
        }]
        state.complete_connection({**state.data, "selections": selections, "approved_selections": selections})

        cmds = [{"command_id": "cmd-proj-nosess", "lease_id": "l-1", "kind": "capture_setup", "harness": "claude", "external_session_id": None}]
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            _, completions = self._run_commands(state, queue, cmds)

        done = completions["cmd-proj-nosess"]
        self.assertEqual(done["status"], "completed")
        bundle = done["setup_bundle"]
        self.assertEqual(bundle["project_name"], "sub-only-proj")
        self.assertEqual(bundle["instruction_files"], ["CLAUDE.md"])
        self.assertEqual([s["name"] for s in bundle["skills"]], ["sub-skill"])

        # If the subscribed project directory itself is gone and no session exists, fail instead of empty bundle.
        missing_dir = self.root / "gone-proj"
        state2, queue2 = self._connected_state("state-sub-proj-gone", [])
        gone_id = state2.project("claude", str(missing_dir))
        sel2 = [{
            "source_id": gone_id,
            "harness": "claude",
            "mode": "project",
            "external_session_id": None,
            "include_future_sessions": True,
        }]
        state2.complete_connection({**state2.data, "selections": sel2, "approved_selections": sel2})
        cmds2 = [{"command_id": "cmd-proj-gone", "lease_id": "l-2", "kind": "capture_setup", "harness": "claude", "external_session_id": None}]
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            _, completions2 = self._run_commands(state2, queue2, cmds2)

        self.assertEqual(completions2["cmd-proj-gone"]["status"], "failed")
        self.assertNotIn("setup_bundle", completions2["cmd-proj-gone"])
        self.assertTrue(completions2["cmd-proj-gone"].get("error"))

    def test_early_capture_setup_session_selection_discovers_selected_only_and_refuses_other(self):
        proj_a = _write_project(
            self.root,
            "proj-a",
            instruction_file="CLAUDE.md",
            instruction_text="Project A rules.",
            skill_name="skill-a",
        )
        proj_b = _write_project(
            self.root,
            "proj-b",
            instruction_file="CLAUDE.md",
            instruction_text="Project B rules.",
            skill_name="skill-b",
        )
        _write_claude_session(self.claude_dir, "a", "native-a", proj_a)
        _write_claude_session(self.claude_dir, "b", "native-b", proj_b)

        state, queue = self._connected_state("state-session-sel", [])
        sid_a = state.identity("claude", "native-a")
        sid_b = state.identity("claude", "native-b")
        selections = [{
            "source_id": sid_a,
            "harness": "claude",
            "mode": "session",
            "external_session_id": sid_a,
            "include_future_sessions": False,
            "share_session_details": True,
        }]
        state.complete_connection({**state.data, "selections": selections, "approved_selections": selections})

        # Unselected session is refused without even running discovery.
        with (
            mock.patch.object(daemon, "observe_harness") as mocked_obs,
            mock.patch.object(daemon, "capture_setup") as mocked_cap,
        ):
            _, completions_denied = self._run_commands(
                state,
                queue,
                [{"command_id": "cmd-denied", "lease_id": "l-0", "kind": "capture_setup", "harness": "claude", "external_session_id": sid_b}],
            )
        self.assertEqual(completions_denied["cmd-denied"]["status"], "failed")
        self.assertIn("not authorized", completions_denied["cmd-denied"]["error"])
        mocked_obs.assert_not_called()
        mocked_cap.assert_not_called()

        # Selected session discovers on demand and captures Project A (not Project B).
        cmds = [{"command_id": "cmd-allowed", "lease_id": "l-1", "kind": "capture_setup", "harness": "claude", "external_session_id": sid_a}]
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            _, completions = self._run_commands(state, queue, cmds)

        done = completions["cmd-allowed"]
        self.assertEqual(done["status"], "completed")
        self.assertEqual(done["setup_bundle"]["project_name"], "proj-a")
        self.assertEqual(done["setup_bundle"]["instruction_files"], ["CLAUDE.md"])
        self.assertEqual([s["name"] for s in done["setup_bundle"]["skills"]], ["skill-a"])

    def test_capture_setup_fails_cleanly_when_no_session_exists_at_all(self):
        selections = [{
            "source_id": "src-claude",
            "harness": "claude",
            "mode": "harness",
            "external_session_id": None,
            "include_future_sessions": True,
            "share_session_details": True,
        }]
        state, queue = self._connected_state("state-empty-disk", selections)
        cmds = [{"command_id": "cmd-none", "lease_id": "l-1", "kind": "capture_setup", "harness": "claude", "external_session_id": None}]

        with (
            mock.patch("agentrun_connector.adapters.command_json", return_value=None),
            mock.patch.object(daemon, "capture_setup", wraps=daemon.capture_setup) as spied_cap,
        ):
            _, completions = self._run_commands(state, queue, cmds)

        done = completions["cmd-none"]
        self.assertEqual(done["status"], "failed")
        self.assertNotIn("setup_bundle", done)
        self.assertIn("retry", done["error"].lower())
        spied_cap.assert_not_called()

        # Cross-harness external_session_id under a harness subscription is refused as unauthorized.
        pi_sid = state.identity("pi", "native-pi-1")
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            _, comp_cross = self._run_commands(
                state,
                queue,
                [{"command_id": "cmd-cross", "lease_id": "l-2", "kind": "capture_setup", "harness": "claude", "external_session_id": pi_sid}],
            )
        self.assertEqual(comp_cross["cmd-cross"]["status"], "failed")
        self.assertIn("not authorized", comp_cross["cmd-cross"]["error"])
        self.assertNotIn("setup_bundle", comp_cross["cmd-cross"])

    def test_capture_setup_stale_deleted_project_dir_rediscovers_or_fails(self):
        valid_proj = _write_project(
            self.root,
            "live-proj",
            instruction_file="CLAUDE.md",
            instruction_text="Live project rules.",
            skill_name="live-skill",
        )
        deleted_dir = self.root / "deleted-proj"
        selections = [{
            "source_id": "src-claude",
            "harness": "claude",
            "mode": "harness",
            "external_session_id": None,
            "include_future_sessions": True,
        }]
        stale_locs = {
            "stale-sid": {
                "harness": "claude",
                "native_id": "stale-native",
                "project_id": "p-stale",
                "project_path": str(deleted_dir),
                "usage_path": None,
            }
        }
        state, queue = self._connected_state("state-stale-dir", selections, extra={"session_locations": stale_locs})

        # Without any live session on disk, stale deleted directory must fail (never return empty bundle).
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            _, comp_empty = self._run_commands(
                state,
                queue,
                [{"command_id": "cmd-stale-fail", "lease_id": "l-1", "kind": "capture_setup", "harness": "claude", "external_session_id": None}],
            )
        self.assertEqual(comp_empty["cmd-stale-fail"]["status"], "failed")

        # Once a valid session exists on disk, on-demand discovery resolves it and captures the real bundle.
        _write_claude_session(self.claude_dir, "live", "live-native", valid_proj)
        with mock.patch("agentrun_connector.adapters.command_json", return_value=None):
            _, comp_ok = self._run_commands(
                state,
                queue,
                [{"command_id": "cmd-stale-ok", "lease_id": "l-2", "kind": "capture_setup", "harness": "claude", "external_session_id": None}],
            )
        self.assertEqual(comp_ok["cmd-stale-ok"]["status"], "completed")
        self.assertEqual(comp_ok["cmd-stale-ok"]["setup_bundle"]["project_name"], "live-proj")
        self.assertEqual(comp_ok["cmd-stale-ok"]["setup_bundle"]["instruction_files"], ["CLAUDE.md"])

    def test_capture_setup_on_demand_discovery_respects_epoch_change_and_stopping(self):
        project = _write_project(
            self.root,
            "epoch-proj",
            instruction_file="CLAUDE.md",
            instruction_text="Epoch project rules.",
            skill_name="epoch-skill",
        )
        _write_claude_session(self.claude_dir, "epoch", "epoch-sess", project)
        selections = [{
            "source_id": "src-claude",
            "harness": "claude",
            "mode": "harness",
            "external_session_id": None,
            "include_future_sessions": True,
        }]
        state, queue = self._connected_state("state-epoch", selections)

        real_observe_harness = adapters.observe_harness

        def observe_with_concurrent_revoke(st, harness, **kwargs):
            found = real_observe_harness(st, harness, **kwargs)
            other = State(st.directory)
            other.complete_connection({**other.data, "selections": [], "approved_selections": [], "selections_revision": 2})
            return found

        with (
            mock.patch("agentrun_connector.adapters.command_json", return_value=None),
            mock.patch.object(daemon, "observe_harness", side_effect=observe_with_concurrent_revoke),
            mock.patch.object(daemon, "capture_setup") as mocked_cap,
        ):
            res, completions = self._run_commands(
                state,
                queue,
                [{"command_id": "cmd-epoch", "lease_id": "l-1", "kind": "capture_setup", "harness": "claude", "external_session_id": None}],
            )
        self.assertIsNone(res)
        self.assertEqual(completions, {})
        mocked_cap.assert_not_called()
        self.assertFalse(State(state.directory).data.get("session_locations"))

        # Stopping during on-demand discovery exits cleanly without posting a false failure.
        state2, queue2 = self._connected_state("state-stopping", selections)
        stop_flag = [False]

        def observe_while_stopping(_st, _harness, **_kwargs):
            stop_flag[0] = True
            return [], None

        with (
            mock.patch.object(daemon, "observe_harness", side_effect=observe_while_stopping),
            mock.patch.object(daemon, "capture_setup") as mocked_cap2,
        ):
            res2, completions2 = self._run_commands(
                state2,
                queue2,
                [{"command_id": "cmd-stop", "lease_id": "l-2", "kind": "capture_setup", "harness": "claude", "external_session_id": None}],
                stopping=lambda: stop_flag[0],
            )
        self.assertFalse(res2)
        self.assertEqual(completions2, {})
        mocked_cap2.assert_not_called()

    def test_live_daemon_handles_early_capture_before_30s_poll_interval(self):
        project = _write_project(
            self.root,
            "live-daemon-app",
            instruction_file="CLAUDE.md",
            instruction_text="Always verify live daemon capture.",
            skill_name="live-capture",
        )
        selections = [{
            "source_id": "src-claude",
            "harness": "claude",
            "mode": "harness",
            "external_session_id": None,
            "include_future_sessions": True,
            "share_session_details": True,
        }]
        state, _queue = self._connected_state("state-live-daemon", selections)

        first_poll_seen = threading.Event()
        completed_event = threading.Event()
        queued_cmds = []
        completed = {}
        lock = threading.Lock()

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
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
                        "usage_scope": "c" * 64,
                        "connector_id": "conn-1",
                        "selections_revision": 1,
                        "selections": selections,
                        "heartbeat_interval_seconds": 30,
                        "pending_commands": len(queued_cmds),
                    }
                elif self.path.endswith("/events"):
                    body = {"accepted_event_ids": [e["event_id"] for e in data.get("events", [])]}
                elif self.path.endswith("/commands/poll"):
                    first_poll_seen.set()
                    with lock:
                        batch = list(queued_cmds)
                        queued_cmds.clear()
                    body = {"commands": batch}
                elif "/commands/" in self.path and self.path.endswith("/complete"):
                    cid = self.path.split("/commands/", 1)[1].split("/", 1)[0]
                    with lock:
                        completed[cid] = data
                    completed_event.set()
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
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)

        state.complete_connection({**state.data, "origin": f"http://127.0.0.1:{port}"})

        # Launch a real daemon subprocess with interval=30 and isolated env/PATH (no host claude CLI).
        empty_bin = self.root / "empty-bin"
        empty_bin.mkdir()
        sub_env = {
            **os.environ,
            **self.env,
            "PATH": str(empty_bin),
            "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src"),
        }
        import subprocess
        import sys
        proc = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "agentrun_connector",
                "daemon",
                "start",
                "--foreground",
                "--state-dir",
                str(state.directory),
                "--interval",
                "30",
            ],
            env=sub_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            # Wait for the initial tick to finish and enter the 30-second interval sleep (with no sessions yet).
            self.assertTrue(first_poll_seen.wait(10), f"daemon did not complete initial tick (poll={proc.poll()})")
            self.assertFalse(State(state.directory).data.get("session_locations"))

            # Now a local session appears on disk and capture_setup is requested immediately (well before 30s).
            _write_claude_session(self.claude_dir, "live-daemon", "daemon-sess-1", project)
            started_at = time.monotonic()
            with lock:
                queued_cmds.append({
                    "command_id": "cmd-live-early",
                    "lease_id": "lease-live-1",
                    "kind": "capture_setup",
                    "harness": "claude",
                    "external_session_id": None,
                })

            self.assertTrue(completed_event.wait(10), "daemon did not process early capture_setup within 10s")
            elapsed = time.monotonic() - started_at
            self.assertLess(elapsed, 10.0)
        finally:
            try:
                stop(State(state.directory))
            finally:
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()

        done = completed["cmd-live-early"]
        self.assertEqual(done["status"], "completed")
        bundle = done["setup_bundle"]
        self.assertEqual(bundle["project_name"], "live-daemon-app")
        self.assertEqual(bundle["instruction_files"], ["CLAUDE.md"])
        self.assertIn("Always verify live daemon capture.", bundle["instructions"])
        self.assertEqual([s["name"] for s in bundle["skills"]], ["live-capture"])


if __name__ == "__main__":
    unittest.main()
