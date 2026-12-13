"""What the connector uploads and runs for a workspace: no secret the shipped shapes know, no token in an MCP URL's
path, and remote turns that run their tools in the harness's safest unattended mode unless the user chose their own."""

import json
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


class UnattendedModeTest(TestCase):
    def test_claude_and_codex_run_in_their_safest_mode_by_default(self):
        claude, _ = _build_command("claude", "claude", "hi")
        resumed, _ = _build_command("claude", "claude", "hi", native_id="s1")
        codex, _ = _build_command("codex", "codex", "hi")
        codex_resumed, _ = _build_command("codex", "codex", "hi", native_id="s1")

        unattended = ["--permission-mode", "plan", "--disallowedTools", "Bash,Edit,Write,MultiEdit,NotebookEdit"]
        self.assertEqual(claude, ["claude", "--print", "--output-format", "stream-json", "--verbose", *unattended])
        self.assertEqual(resumed, ["claude", "--print", "--output-format", "stream-json", "--verbose", *unattended, "--resume", "s1"])
        for argv in (codex, codex_resumed):
            self.assertEqual(argv[argv.index("-c") + 1], 'sandbox_mode="read-only"')
        self.assertEqual(codex_resumed[:3], ["codex", "exec", "resume"])
        self.assertEqual(unattended_env("goose"), {"GOOSE_MODE": "chat"})

    def test_own_config_runs_with_the_users_settings(self):
        claude, _ = _build_command("claude", "claude", "hi", own_permissions=True)
        codex, _ = _build_command("codex", "codex", "hi", own_permissions=True)

        self.assertNotIn("--permission-mode", claude)
        self.assertNotIn("--disallowedTools", claude)
        self.assertNotIn("-c", codex)
        self.assertEqual(unattended_env("goose", own_permissions=True), {})
        self.assertEqual(unattended_env("claude"), {})


class UnpinnedHarnessTest(TestCase):
    def test_a_remote_turn_on_a_harness_with_no_read_only_pin_is_refused_and_names_the_flag(self):
        with tempfile.TemporaryDirectory() as project, patch.object(replies.subprocess, "Popen") as popen, \
                patch.object(replies, "resolve_binary", side_effect=lambda harness: harness):
            for harness in ("pi", "opencode", "cursor", "antigravity", "copilot"):
                result = replies.execute_reply(harness, "hi", project_path=project)
                self.assertEqual(result["status"], "failed", harness)
                self.assertIn("--remote-tools own-config", result["error"])
            popen.assert_not_called()

    def test_own_config_lets_an_unpinned_harness_run(self):
        with tempfile.TemporaryDirectory() as project, patch.object(replies, "resolve_binary", return_value=None):
            result = replies.execute_reply("pi", "hi", project_path=project, own_permissions=True)

        self.assertEqual(result, {"status": "failed", "error": "Harness CLI not installed on this machine: pi"})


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
