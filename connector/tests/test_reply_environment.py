"""Remote CLI probes, turns and child tools use the machine owner's environment selection."""

from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch
from urllib.parse import urlsplit
from uuid import uuid4

from agentrun_connector import cli, daemon, replies, session_details
from agentrun_connector.harnesses import ALL_HARNESSES


CONFIG = {
    "claude": "CLAUDE_CONFIG_DIR", "codex": "CODEX_HOME", "pi": "PI_CODING_AGENT_DIR",
    "opencode": "OPENCODE_CONFIG", "goose": "GOOSE_PATH_ROOT", "cursor": "CURSOR_CONFIG_DIR",
    "antigravity": "AGY_DATA_DIR", "copilot": "COPILOT_HOME",
}


def proxy_fixture(endpoint, username, password):
    url = urlsplit(endpoint)
    return url._replace(netloc=f"{username}:{password}@{url.netloc}").geturl()


class RemoteEnvironmentTest(TestCase):
    def setUp(self):
        self.provider_marker = uuid4().hex
        self.root = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.binary = self.root / "cli"
        self.enterContext(patch.object(replies, "resolve_binary", return_value=str(self.binary)))
        self.enterContext(patch.dict(os.environ, {
            "HOME": str(self.root), "PATH": os.defpath, "LANG": "C", "TZ": "UTC",
            "XDG_DATA_HOME": str(self.root), "SSL_CERT_FILE": "bundle",
            "HTTPS_PROXY": "https://proxy.example:8443", "no_proxy": "skip.example,local.example",
            "OPENAI_API_KEY": self.provider_marker, "AGENTRUN_TOKEN": uuid4().hex,
            "CUSTOM": "sample-local", "SSH_AUTH_SOCK": "socket", "LC_OTHER_KEY": "extra",
            "AWS_PROFILE": "demo", "NODE_OPTIONS": "extra", "GOOSE_MODE": "auto",
            "COPILOT_ALLOW_ALL": "true", "OPENCODE_CONFIG_CONTENT": "extra",
            "OPENCODE_DB": str(self.root / "custom.db"),
            **{name: str(self.root / h) for h, name in CONFIG.items()},
        }, clear=True))

    def script(self, body):
        self.binary.write_text("#!/bin/sh\n" + body)
        self.binary.chmod(0o700)

    def turn(self, harness, **kwargs):
        return replies.execute_reply(harness, "test", project_path=str(self.root), **kwargs)

    def test_probes_turns_and_child_tools(self):
        for harness in ALL_HARNESSES:
            config = Path(os.environ[CONFIG[harness]])
            config.mkdir()
            (config / "profile").write_text("saved")
            self.script(f"""
                test "$(cat "${CONFIG[harness]}/profile")" = saved || exit 1
                sh -c 'env | cut -d= -f1 | sort' > child
                case "$1 $2" in
                  "--help "*|"run --help") echo '--restricted --safe-mode --setting-sources --permission-mode --tools --disallowedTools --strict-mcp-config --mcp-config --available-tools --deny-tool --disable-builtin-mcps --disable-mcp-server --disallow-temp-dir --no-profile' ;;
                  "help environment") echo 'COPILOT_ALLOW_PROCESS_SPAWN COPILOT_PLUGIN_DIR_ONLY COPILOT_DISABLE_RESUME_AUTO_CD' ;;
                  "mcp list") if [ "$COPILOT_ALLOW_ALL" = false ]; then echo '{{"mcpServers":{{}}}}'; else echo '[]'; fi ;;
                  *) echo ready ;;
                esac
            """)
            for own in (False, True):
                with self.subTest(cli=harness, own=own), patch.object(
                    replies.subprocess, "Popen", wraps=replies.subprocess.Popen
                ) as spawn:
                    result = self.turn(harness, own_permissions=own)
                    if not own and harness in ("opencode", "cursor", "antigravity"):
                        self.assertEqual(result["status"], "failed")
                        spawn.assert_not_called()
                        continue
                    self.assertEqual(result["reply_text"], "ready")
                    probes = {"claude": 1, "codex": 1, "copilot": 3, "goose": 1}
                    self.assertEqual(spawn.call_count, 1 if own else 1 + probes.get(harness, 0))
                    expected = {"HOME", "PATH", "LANG", "TZ", "XDG_DATA_HOME", "SSL_CERT_FILE",
                                "HTTPS_PROXY", "no_proxy", CONFIG[harness]}
                    if own:
                        expected.add("SSH_AUTH_SOCK")
                    if harness == "opencode":
                        expected.add("OPENCODE_DB")
                        self.assertEqual(spawn.call_args.kwargs["env"]["OPENCODE_DB"], str(self.root / "custom.db"))
                    for call in spawn.call_args_list:
                        env = call.kwargs["env"]
                        self.assertEqual(set(env), expected | set(replies.unattended_env(harness, own_permissions=own)))
                        self.assertEqual(env, spawn.call_args.kwargs["env"])
                    child = set((self.root / "child").read_text().splitlines())
                    self.assertEqual(child & os.environ.keys(), set(env) & os.environ.keys())

    def test_owner_names_and_pins(self):
        self.script('test "$GOOSE_MODE:$SSH_AUTH_SOCK:$CUSTOM" = auto:socket:sample-local && echo ready')
        names = ["GOOSE_MODE", "CUSTOM", "SSH_AUTH_SOCK", "ABSENT"]
        self.assertEqual(self.turn("goose", own_permissions=True, pass_env=names)["reply_text"], "ready")
        self.script('if [ "$2" = --help ]; then echo --no-profile; else echo "$GOOSE_MODE:$SSH_AUTH_SOCK"; fi')
        self.assertEqual(self.turn("goose", pass_env=names)["reply_text"], "chat:")

    def test_settings_preserve_text_and_identifiers_while_private_values_stay_redacted(self):
        settings = {"CLAUDE_CODE_USE_BEDROCK": "1", "CLAUDE_CODE_USE_VERTEX": "0",
                    "FORMAT": "on", "RETRIES": "2", "TIMEOUT": "0.5", "AWS_REGION": "us-east-1", "CUSTOM": "sample-local",
                    "AWS_PROFILE": "default", "SERVICE_TOKEN": "p4ss"}
        text = ("1 of 20 sessions on us-east-1 took 0.5 seconds with the defaults. "
                "See http://localhost:3000, 127.0.0.1:5432, [::1], api.internal and proxy.example.org")
        proxy = proxy_fixture("https://proxy.example:8443", "u", uuid4().hex)
        private = f"sample-local p4ss {proxy} PROXY.example api. p4ss.log"
        row = {"type": "result", "model": "foundation-1.0", "session_id": "session-102",
               "usage": {"input_tokens": 21}, "result": f"{text} {private}"}
        self.script(f"echo '{json.dumps(row)}'")
        path = self.root / "claude" / "projects" / "example" / "session-102.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps({"type": "assistant", "timestamp": "2026-01-01T00:00:00Z",
                                    "sessionId": row["session_id"], "cwd": str(self.root),
                                    "message": {"role": "assistant", "content": row["result"]}}) + "\n")
        candidate = SimpleNamespace(harness="claude", id="example", native_id=row["session_id"],
                                    project_path=str(self.root), usage_path=str(path))
        with patch.dict(os.environ, {**settings, "HTTPS_PROXY": proxy,
                                     "NO_PROXY": "localhost,127.0.0.1,::1,.internal,api"}):
            result = self.turn("claude", own_permissions=True, pass_env=list(settings))
            secrets = session_details.secret_values(None, list(settings))
            entries, _ = session_details.read_page(candidate, {}, secrets)
        self.assertEqual(result["model"], row["model"])
        self.assertEqual(result["native_session_id"], row["session_id"])
        self.assertEqual(result["usage"], row["usage"])
        self.assertEqual(result["reply_text"], text + " [redacted]" * 5 + ". [redacted].log")
        self.assertEqual([entry["text"] for _, entry in entries], [result["reply_text"]])

    def test_local_proxy_credentials_stay_private(self):
        username, password = uuid4().hex, uuid4().hex
        with patch.dict(os.environ, {"HTTP_PROXY": proxy_fixture("http://localhost:3000", username, password),
                                     "NO_PROXY": "localhost,127.0.0.1,.internal"}):
            secrets = session_details.secret_values(None, ["NO_PROXY"])
        text = f"localhost,127.0.0.1,.internal {username} {password}"
        self.assertEqual(session_details.clean(text, secrets), "localhost,127.0.0.1,.internal [redacted] [redacted]")

    def test_proxy_hosts_match_only_complete_names_and_addresses(self):
        with patch.dict(os.environ, {"HTTP_PROXY": "http://localhost:8080/",
                                     "NO_PROXY": "cache.example:80,[2001:db8::1]:8080"}):
            secrets = session_details.secret_values(None)
        text = "http://localhost:8080/docs cache.example--preview.org [2001:db8::1:2]"
        self.assertEqual(session_details.clean(text, secrets), text)
        self.assertEqual(session_details.clean("cache.example:80 [2001:db8::1]", secrets),
                         "[redacted]:80 [[redacted]]")

    def test_failure_hint_and_redaction(self):
        self.script("""echo "Not logged in $CUSTOM $HTTPS_PROXY skip.example" >&2
            echo '{"type":"result","model":"proxy.example","result":"sample-local","usage":{"detail":"sample-local"}}'
            exit 1""")
        result = self.turn("pi", pass_env=["CUSTOM"])
        self.assertIn("append --pass-env OPENAI_API_KEY to your usual connect command", result["error"])
        self.assertNotIn("agentrun connect --allow-remote-commands", result["error"])
        for value in ("sample-local", "proxy.example", "skip.example", self.provider_marker):
            self.assertNotIn(value, json.dumps(result))
        self.script('echo "$OPENAI_API_KEY: Not logged in" >&2; exit 1')
        explicit = self.turn("pi", pass_env=["OPENAI_API_KEY"])
        self.assertNotIn("--pass-env", explicit["error"])
        self.assertNotIn(self.provider_marker, explicit["error"])
        self.script('echo "Disk full while writing login.log" >&2; exit 1')
        self.assertNotIn("--pass-env", self.turn("pi")["error"])
        self.script("""echo '{"type":"result","model":"proxy.example","result":"ready","usage":{"detail":"sample-local"}}'""")
        success = self.turn("pi", pass_env=["CUSTOM"])
        self.assertEqual(success["reply_text"], "ready")
        self.assertNotIn("sample-local", json.dumps(success))
        self.assertNotIn("proxy.example", json.dumps(success))

    def test_sign_in_hints_preserve_connection_options(self):
        self.script('echo "Warning" >&2; echo "Authentication required"; exit 1')
        for harness, name in {
            "claude": "ANTHROPIC_API_KEY", "codex": "OPENAI_API_KEY", "pi": "GEMINI_API_KEY",
            "opencode": "OPENCODE_API_KEY", "goose": "OPENROUTER_API_KEY", "cursor": "CURSOR_API_KEY",
            "antigravity": "GOOGLE_API_KEY", "copilot": "GH_TOKEN",
        }.items():
            with self.subTest(cli=harness), patch.dict(os.environ, {name: self.provider_marker}):
                result = self.turn(harness, own_permissions=True)
                self.assertIn(f"append --pass-env {name} to your usual connect command", result["error"])
                self.assertIn("origin, selections, tool mode and existing --pass-env", result["error"])
                self.assertNotIn(self.provider_marker, json.dumps(result))

    def test_connect_local_names_only_and_unknown_login(self):
        args = ["connect", "--state-dir", str(self.root), "--origin", "https://server.example",
                "--workspace-id", "local", "--yes", "--no-start", "--subscribe-harness", "pi",
                "--allow-remote-commands"]
        remote = {"pass_env": ["AGENTRUN_TOKEN"], "remote_tools": "own-config"}
        registration = {"connector": {"id": "demo", "selections_revision": 1, "ingestion_mode": "polling",
                                      **remote}, "credential": "sample", "credential_expires_at": None}
        responses = [{"commands": True, **remote}, {"workspace_ids": ["local"]}, {}, registration]
        out = io.StringIO()
        with patch.object(cli, "enrollment_credential", return_value="demo"), patch.object(cli, "discover", return_value=[]), \
                patch.object(cli, "request", side_effect=responses * 2) as request, redirect_stdout(out), redirect_stderr(out):
            state = cli.State(self.root)
            state.data["discovery_diagnostics"] = []
            state.save()
            self.assertEqual(cli.main([*args, "--pass-env", "CUSTOM", "--pass-env", "_SECOND2"]), 0, out.getvalue())
            state = cli.State(self.root)
            self.assertEqual(state.data["pass_env"], ["CUSTOM", "_SECOND2"])
            self.assertNotIn("CUSTOM", str(request.call_args_list))
            self.assertNotIn("sample-local", state.path.read_text() + out.getvalue())
            self.assertNotIn("OPENAI_API_KEY", out.getvalue() + str(daemon.status(state)))
            state.accept_heartbeat(state.heartbeat_epoch(), {
                "selections": state.data["selections"], "selections_revision": 2, **remote,
            }, lambda _: None)
            cmd = {"kind": "start_session", "harness": "pi", "command_id": "turn", "lease_id": "lease", **remote}
            with patch.object(daemon, "request", return_value={"commands": [cmd], **remote}), \
                    patch.object(daemon, "_resolve_session_target", return_value={"project_path": str(self.root)}), \
                    patch.object(daemon, "execute_reply", return_value={"status": "completed"}) as execute:
                self.assertTrue(daemon.process_commands(state, Mock(active_command_ids=set()), state.heartbeat_epoch()))
                self.assertEqual(execute.call_args.kwargs["pass_env"], ["CUSTOM", "_SECOND2"])
                self.assertFalse(execute.call_args.kwargs["own_permissions"])
            self.assertEqual(cli.main(args), 0)
            self.assertEqual(cli.State(self.root).data["pass_env"], [])

    def test_rejects_invalid_names_without_echo(self):
        for name in ("", "*", "OPENAI_*", "9A", "A-B", "A.B", "A B", "A\n", "É", "KEY=sample-local"):
            with self.subTest(name=name), redirect_stderr(io.StringIO()) as stderr, self.assertRaises(SystemExit):
                cli.main(["connect", "--allow-remote-commands", "--pass-env", name])
            self.assertNotIn("sample-local", stderr.getvalue())
        for args in (["connect"], ["status"], ["connect", "--allow-remote-commands"]):
            with self.subTest(args=args), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                cli.main([*args, "--pass-env", "SSH_AUTH_SOCK"])
