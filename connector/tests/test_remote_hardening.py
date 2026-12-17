"""What the connector uploads and runs for a workspace: no secret the shipped shapes know, no token in an MCP URL's
path, and remote turns that run their tools in the harness's safest unattended mode unless the user chose their own."""

import json
import os
import tempfile
import time
from importlib.resources import files
from unittest import TestCase
from unittest.mock import patch

from agentrun_connector import secret_redact
from agentrun_connector import replies
from agentrun_connector.replies import _build_command, _parse_stream_output, unattended_env
from agentrun_connector.session_details import clean
from agentrun_connector.setup_capture import _sanitize_mcp_url

GOOGLE_KEY = "AIza" + "SyA1234567890abcdefghijklmnopqrstuv"
AGENTRUN_KEY = "ar_key_" + "Abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH12"
ZAPIER_SECRET = "NjQ1ZjM4YTktMzQ2Ny00YzRmLWE5NmQtYjM5MDhkNjc5"


class CleanRedactsShippedShapesTest(TestCase):
    def test_a_url_password_google_key_and_agentrun_key_are_redacted(self):
        text = (
            "DATABASE_URL: postgres://app:" + "hunter2pass@db.example.com/x\n"
            f"maps uses {GOOGLE_KEY} in the browser\n"
            f"export AR={AGENTRUN_KEY}\n"
        )

        cleaned = clean(text, ())

        for secret in ("hunter2pass", GOOGLE_KEY, AGENTRUN_KEY):
            self.assertNotIn(secret, cleaned)
        self.assertIn("postgres://app:" + "[redacted]@db.example.com/x", cleaned)
        self.assertIn("maps uses [redacted] in the browser", cleaned)

    def test_a_url_password_holding_an_at_sign_or_a_slash_is_redacted_to_the_host(self):
        # Literals split so the published source holds no URL with a password in it.
        with_at = "postgres://app:" + "p@ssw0rd99" + "@db/x"
        with_slash = "postgres://app:" + "ab/cdEF12gh" + "@db/x"

        for url, tail in ((with_at, "ssw0rd99"), (with_slash, "cdEF12gh")):
            cleaned = clean(f"DATABASE_URL={url} and more", ())
            self.assertNotIn(tail, cleaned)
            self.assertIn("DATABASE_URL=postgres://app:" + "[redacted]@db/x and more", cleaned)

    def test_a_long_text_of_url_schemes_with_no_space_is_cleaned_in_linear_time(self):
        # An unbounded scheme, user or password part rescans the rest of the text from every letter or "://": 80 KB of
        # "a://" took about 10 s, and 160 KB of "a-" about 27 s.
        for text in ("a://" * 20_000, ("a://u:" + "p@") * 10_000 + "host", "a-" * 80_000, "a." * 80_000 + "://"):
            started = time.perf_counter()
            clean(text, ())
            self.assertLess(time.perf_counter() - started, 1.0, text[:12])

    def test_chained_urls_with_passwords_are_each_redacted_to_their_host(self):
        chained = " ".join("postgres://app:" + f"pw{n}Secret" + f"@db{n}/x" for n in range(3))
        glued = "redis://u:" + "aSecret" + "@a://v:" + "bSecret" + "@host"

        cleaned = clean(chained, ())
        for n in range(3):
            self.assertNotIn(f"pw{n}Secret", cleaned)
            self.assertIn("postgres://app:" + f"[redacted]@db{n}/x", cleaned)
        self.assertNotIn("Secret", clean(glued, ()))

    def test_a_token_after_an_escaped_newline_in_serialized_tool_arguments_is_redacted(self):
        token = "hf_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"
        for separator in ("\n", "\t", "\r"):
            serialized = json.dumps({"command": f"export X=1{separator}{token}"})
            self.assertIn("\\", serialized)
            self.assertNotIn(token, clean(serialized, ()), repr(separator))

    def test_a_link_with_a_port_and_an_at_sign_in_its_path_is_left_as_it_is(self):
        for link in ("http://localhost:3000/@scope/package", "https://example.com:8443/users/@alice/posts"):
            self.assertEqual(clean(f"see {link} for it", ()), f"see {link} for it")

    def test_ordinary_instructions_are_left_as_they_are(self):
        text = "Run `npm test` before committing. See https://example.com/docs/setup?page=2 and AIzaShort."

        self.assertEqual(clean(text, ()), text)

    def test_every_shipped_shape_has_a_redaction(self):
        rows = json.loads(files("agentrun_connector").joinpath("secret_shapes.json").read_text())["formats"]

        for row in rows:
            secret_redact._pattern(row)  # raises for a shape with none
        bad = dict(rows[0], scan="named", id="new-shape")
        with self.assertRaises(RuntimeError):
            secret_redact._pattern(bad)


class McpUrlPathTokenTest(TestCase):
    def test_a_path_token_is_redacted_and_the_rest_of_the_path_kept(self):
        # Split so the source holds no URL with a password; the test joins it.
        url = "https://user:" + f"pw@mcp.zapier.com/api/mcp/s/{ZAPIER_SECRET}/mcp?x=1#f"

        self.assertEqual(_sanitize_mcp_url(url), "https://mcp.zapier.com/api/mcp/s/redacted/mcp")

    def test_a_path_of_names_is_kept(self):
        self.assertEqual(
            _sanitize_mcp_url("https://mcp.example.com:8443/v1/streamable-http/sse"),
            "https://mcp.example.com:8443/v1/streamable-http/sse",
        )


CLAUDE_HEAD = ["claude", "--print", "--output-format", "stream-json", "--verbose"]


def _after(argv, flag):
    return argv[argv.index(flag) + 1]


class UnattendedModeTest(TestCase):
    def test_claude_offers_only_its_reading_tools_and_no_mcp_server(self):
        for native_id, tail in ((None, []), ("s1", ["--resume", "s1"])):
            argv, stdin_text = _build_command("claude", "claude", "hi", native_id=native_id)

            self.assertEqual(argv, [*CLAUDE_HEAD, *replies.CLAUDE_UNATTENDED, *tail])
            self.assertEqual(stdin_text, "hi")
            self.assertEqual(_after(argv, "--tools"), "Read,Glob,Grep")
            self.assertIn("--strict-mcp-config", argv)
            self.assertEqual(json.loads(_after(argv, "--mcp-config")), {"mcpServers": {}})
            # Plan mode and the refused tools stay as a second layer under the tool list.
            self.assertEqual(_after(argv, "--permission-mode"), "plan")
            refused = _after(argv, "--disallowedTools").split(",")
            for tool in ("Bash", "Edit", "Write", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch"):
                self.assertIn(tool, refused)

    def test_codex_runs_read_only_with_each_listed_mcp_server_and_apps_turned_off(self):
        for native_id in (None, "s1"):
            argv, _ = _build_command("codex", "codex", "hi", native_id=native_id, codex_mcp_servers=["github", "my_tool-2"])

            disabled = [argv[i + 1] for i, arg in enumerate(argv) if arg == "--disable"]
            self.assertEqual(disabled, ["apps", "plugins"])
            overrides = [argv[i + 1] for i, arg in enumerate(argv) if arg == "-c"]
            # Web search off too: the sandbox keeps the shell off the network, not Codex's own web search tool.
            self.assertEqual(overrides, ['sandbox_mode="read-only"', 'web_search="disabled"',
                                         "mcp_servers.github.enabled=false", "mcp_servers.my_tool-2.enabled=false"])
            self.assertEqual(argv[-1], "-")
        self.assertEqual(_build_command("codex", "codex", "hi", native_id="s1", codex_mcp_servers=[])[0][:3],
                         ["codex", "exec", "resume"])

    def test_a_codex_turn_is_never_built_without_its_mcp_listing_or_with_a_name_codex_could_misread(self):
        with self.assertRaisesRegex(ValueError, "codex_mcp_servers_not_listed"):
            _build_command("codex", "codex", "hi")
        for name in ("a.b", "x=true", "", "a b", 'q"'):
            with self.assertRaisesRegex(ValueError, "invalid_codex_mcp_server"):
                _build_command("codex", "codex", "hi", codex_mcp_servers=[name])

    def test_pi_offers_only_its_reading_tools_loads_no_extension_and_reads_the_prompt_as_text(self):
        for prompt in ("--tools bash", "-e /tmp/evil.ts", "--", "hi"):
            argv, stdin_text = _build_command("pi", "pi", prompt, native_id="pi-1")

            self.assertEqual(argv, ["pi", "-p", "--mode", "json", *replies.PI_UNATTENDED, "--session", "pi-1"])
            self.assertEqual(_after(argv, "--tools"), "read,grep,find,ls")
            self.assertIn("--no-extensions", argv)
            self.assertEqual(stdin_text, prompt)
        own, own_stdin = _build_command("pi", "pi", "--tools bash", own_permissions=True)
        self.assertEqual((own, own_stdin), (["pi", "-p", "--mode", "json"], "--tools bash"))

    def test_copilot_offers_only_its_reading_tools_with_allow_all_forced_off(self):
        argv, _ = _build_command("copilot", "copilot", "hi", native_id="c1")

        self.assertEqual(argv, ["copilot", *replies.COPILOT_UNATTENDED, "--resume", "c1", "--prompt=hi"])
        self.assertIn("--available-tools=view,grep,glob", argv)
        self.assertIn("--disable-builtin-mcps", argv)
        self.assertEqual(unattended_env("copilot"), {"COPILOT_ALLOW_ALL": "false"})
        self.assertEqual(unattended_env("goose"), {"GOOSE_MODE": "chat"})

    def test_own_config_runs_with_the_users_settings(self):
        claude, _ = _build_command("claude", "claude", "hi", own_permissions=True)
        codex, _ = _build_command("codex", "codex", "hi", own_permissions=True)
        copilot, _ = _build_command("copilot", "copilot", "hi", own_permissions=True)

        self.assertEqual(claude, CLAUDE_HEAD)
        self.assertNotIn("-c", codex)
        self.assertNotIn("--disable", codex)
        self.assertEqual(copilot, ["copilot", "--prompt=hi"])
        for harness in ("goose", "copilot"):
            self.assertEqual(unattended_env(harness, own_permissions=True), {})
        self.assertEqual(unattended_env("claude"), {})


FAKE_CODEX = """#!/bin/sh
if [ "$1" = mcp ]; then
  echo "$*" > "$LIST_ARGS"
  pwd > "$LIST_CWD"
  case "$LIST_MODE" in
    ok) printf '[{"name":"github","enabled":true,"transport":{"env":{"TOKEN":"%s"}}},{"name":"proj-x"}]' "$SECRET" ;;
    plugin_only)
      case " $* " in
        *" --disable plugins "*) printf '[{"name":"github","enabled":true}]' ;;
        *) printf '[{"name":"github","enabled":true},{"name":"plugin-srv","enabled":true}]' ;;
      esac ;;
    empty) printf '[]' ;;
    fail) echo "boom $SECRET" >&2; exit 2 ;;
    slow) sleep 5; printf '[]' ;;
    garbage) printf 'not json %s' "$SECRET" ;;
    object) printf '{"name":"github"}' ;;
    badname) printf '[{"name":"evil.enabled=true","env":{"TOKEN":"%s"}}]' "$SECRET" ;;
    noname) printf '[{"enabled":true}]' ;;
  esac
  exit 0
fi
printf '%s\n' "$@" > "$TURN_ARGS"
case " $* " in
  *" mcp_servers.plugin-srv.enabled=false "*)
    printf 'Error loading config.toml: invalid transport\nin `mcp_servers.plugin-srv`\n' >&2
    exit 1 ;;
esac
printf '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n'
"""


class CodexMcpListingTest(TestCase):
    SECRET = "sk-" + "listedsecret0123456789abcdef"

    def run_codex(self, mode, reply=None, **env):
        with tempfile.TemporaryDirectory() as root:
            project = os.path.join(root, "project")
            os.mkdir(project)
            fake = os.path.join(root, "codex")
            with open(fake, "w") as f:
                f.write(FAKE_CODEX)
            os.chmod(fake, 0o755)
            paths = {key: os.path.join(root, key.lower()) for key in ("LIST_ARGS", "LIST_CWD", "TURN_ARGS")}
            with patch.dict(os.environ, {**paths, "LIST_MODE": mode, "SECRET": self.SECRET, **env}), \
                    patch.object(replies, "resolve_binary", return_value=fake):
                result = replies.execute_reply("codex", "hi", project_path=project, **(reply or {}))
            read = {}
            for key, path in paths.items():
                read[key] = None
                if os.path.exists(path):
                    with open(path) as f:
                        read[key] = f.read().strip()
            return result, read, os.path.realpath(project)

    def test_the_listing_runs_in_the_turns_directory_and_each_server_is_turned_off(self):
        result, seen, project = self.run_codex("ok")

        self.assertEqual(result["status"], "completed", result)
        self.assertEqual(seen["LIST_ARGS"], "mcp list --disable apps --disable plugins --json")
        self.assertEqual(os.path.realpath(seen["LIST_CWD"]), project)
        turn = seen["TURN_ARGS"].splitlines()
        self.assertIn("mcp_servers.github.enabled=false", turn)
        self.assertIn("mcp_servers.proj-x.enabled=false", turn)
        disabled = [turn[i + 1] for i, arg in enumerate(turn) if arg == "--disable"]
        self.assertEqual(disabled, ["apps", "plugins"])
        self.assertIn('web_search="disabled"', turn)

    def test_plugin_mcp_servers_are_disabled_before_listing_and_never_passed_as_transportless_overrides(self):
        result, seen, _ = self.run_codex("plugin_only")

        self.assertEqual(result["status"], "completed", result)
        turn = seen["TURN_ARGS"].splitlines()
        self.assertIn("mcp_servers.github.enabled=false", turn)
        self.assertNotIn("mcp_servers.plugin-srv.enabled=false", turn)
        disabled = [turn[i + 1] for i, arg in enumerate(turn) if arg == "--disable"]
        self.assertEqual(disabled, ["apps", "plugins"])

    def test_no_server_listed_still_runs_read_only(self):
        result, seen, _ = self.run_codex("empty")

        self.assertEqual(result["status"], "completed", result)
        self.assertNotIn("enabled=false", seen["TURN_ARGS"])
        self.assertIn('sandbox_mode="read-only"', seen["TURN_ARGS"])

    def assert_refused(self, mode, reason):
        result, seen, _ = self.run_codex(mode)

        self.assertEqual(result["status"], "failed", mode)
        self.assertIn("could not list them", result["error"])
        self.assertIn(reason, result["error"])
        self.assertIn("--remote-tools own-config", result["error"])
        self.assertNotIn(self.SECRET, result["error"])
        self.assertIsNone(seen["TURN_ARGS"], f"{mode}: the turn ran")

    def test_a_listing_that_fails_is_refused(self):
        self.assert_refused("fail", "exited with status 2")

    def test_a_listing_that_times_out_is_refused(self):
        started = time.monotonic()
        with patch.object(replies, "CODEX_MCP_LIST_TIMEOUT", 0.5):
            self.assert_refused("slow", "timed out")
        self.assertLess(time.monotonic() - started, 4)

    def test_the_listing_never_outlives_the_turns_own_timeout(self):
        started = time.monotonic()
        result, seen, _ = self.run_codex("slow", reply={"timeout": 0.5})

        self.assertLess(time.monotonic() - started, 4)
        self.assertIn("timed out", result["error"])
        self.assertIsNone(seen["TURN_ARGS"])

    def test_a_stop_during_the_listing_cancels_at_once_and_runs_nothing(self):
        for hook in ("stopping", "on_tick"):
            started = time.monotonic()
            result, seen, _ = self.run_codex("slow", reply={hook: lambda: True})

            self.assertLess(time.monotonic() - started, 4, hook)
            self.assertEqual(result, {"status": "failed", "error": "codex reply cancelled by daemon stop.", "cancelled": True})
            self.assertIsNone(seen["TURN_ARGS"], hook)

    def test_a_stop_that_lands_after_the_listing_does_not_launch_the_turn(self):
        result, seen, _ = self.run_codex("ok", reply={"stopping": lambda: True})

        self.assertTrue(result.get("cancelled"), result)
        self.assertIsNone(seen["TURN_ARGS"])

    def test_a_listing_that_does_not_parse_is_refused(self):
        self.assert_refused("garbage", "did not print JSON")
        self.assert_refused("object", "other than a list")

    def test_a_listing_with_a_name_codex_could_misread_is_refused(self):
        self.assert_refused("badname", "cannot pass back")
        self.assert_refused("noname", "cannot pass back")


class UnpinnedHarnessTest(TestCase):
    def test_a_remote_turn_on_a_harness_with_no_read_only_pin_is_refused_and_names_the_flag(self):
        with tempfile.TemporaryDirectory() as project, patch.object(replies.subprocess, "Popen") as popen, \
                patch.object(replies, "resolve_binary", side_effect=lambda harness: harness):
            for harness in ("opencode", "cursor", "antigravity"):
                result = replies.execute_reply(harness, "hi", project_path=project)
                self.assertEqual(result["status"], "failed", harness)
                self.assertIn("--remote-tools own-config", result["error"])
            popen.assert_not_called()

    def test_own_config_lets_an_unpinned_harness_run(self):
        with tempfile.TemporaryDirectory() as project, patch.object(replies, "resolve_binary", return_value=None):
            result = replies.execute_reply("opencode", "hi", project_path=project, own_permissions=True)

        self.assertEqual(result, {"status": "failed", "error": "Harness CLI not installed on this machine: opencode"})


class ReplyCostTest(TestCase):
    def test_a_cost_that_is_not_finite_and_non_negative_is_dropped(self):
        for cost in ("NaN", "Infinity", "-1"):
            stdout = '{"type": "result", "result": "ok", "usage": {"input_tokens": 3}, "total_cost_usd": %s}' % cost
            usage = _parse_stream_output("claude", stdout)["usage"]
            self.assertEqual(usage, {"input_tokens": 3}, cost)

        boolean = _parse_stream_output("claude", '{"type": "result", "result": "ok", "total_cost_usd": true}')["usage"]
        self.assertIsNone(boolean)
        step = _parse_stream_output("opencode", '{"type": "step_finish", "part": {"tokens": {"input": 2}, "cost": true}}')
        self.assertEqual(step["usage"], {"input": 2})

        kept = _parse_stream_output("claude", '{"type": "result", "result": "ok", "total_cost_usd": 0.25}')["usage"]
        self.assertEqual(kept, {"cost_usd": 0.25})
