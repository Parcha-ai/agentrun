"""What the connector uploads and runs for a workspace: no secret the shipped shapes know, no token in an MCP URL's
path, and remote turns that run their tools in the harness's safest unattended mode unless the user chose their own."""

import base64
import io
import json
import os
import tempfile
import time
from contextlib import redirect_stdout
from importlib.resources import files
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

from agentrun_connector import cli
from agentrun_connector import secret_redact
from agentrun_connector import replies
from agentrun_connector.replies import _build_command, _parse_stream_output, unattended_env
from agentrun_connector.session_details import clean
from agentrun_connector.setup_capture import _sanitize_mcp_url

GOOGLE_KEY = "AIza" + "SyA1234567890abcdefghijklmnopqrstuv"
AGENTRUN_KEY = "ar_key_" + "Abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH12"
ZAPIER_SECRET = "NjQ1ZjM4YTktMzQ2Ny00YzRmLWE5NmQtYjM5MDhkNjc5"


def wrapped(data, width):
    text = base64.b64encode(data).decode()
    return [text[at : at + width] for at in range(0, len(text), width)]


# The lines between a private key's BEGIN and END lines: its version and algorithm, then bytes made up at runtime.
KEYS = {
    "rsa, pkcs#8": wrapped(bytes.fromhex("308204bd020100300d06092a864886f70d0101010500048204a7") + os.urandom(1191), 64),
    "rsa, pkcs#1": wrapped(bytes.fromhex("308204a40201000282010100") + os.urandom(1180), 64),
    "ec, pkcs#8": wrapped(bytes.fromhex("308187020100301306072a8648ce3d020106082a8648ce3d030107046d") + os.urandom(109), 64),
    "ec, sec1": wrapped(bytes.fromhex("30770201010420") + os.urandom(114), 64),
    "ed25519": wrapped(bytes.fromhex("302e020100300506032b657004220420") + os.urandom(32), 64),
    "openssh": wrapped(b"openssh-key-v1\0" + os.urandom(400), 70),
}
LAYOUTS = {
    "as they are": "\n".join,
    "crlf": "\r\n".join,
    "json": lambda lines: json.dumps({"stdout": "\n".join(lines)}),
    "json in json": lambda lines: json.dumps({"out": json.dumps({"stdout": "\n".join(lines)})}),
    "json, its slashes escaped": lambda lines: json.dumps({"stdout": "\n".join(lines)}).replace("/", "\\/"),
    "numbered": lambda lines: "\n".join(f"{at + 97:6}\u2192{line}" for at, line in enumerate(lines)),
    "numbered, a tab": lambda lines: "\n".join(f"{at + 7:6}\t{line}" for at, line in enumerate(lines)),
    "a search": lambda lines: "\n".join(f"conf/site.pem:{at + 8}:{line}" for at, line in enumerate(lines)),
    "a diff": lambda lines: "\n".join(f"-{line}" for line in lines),
    "a diff's added lines": lambda lines: "\n".join(f"+{line}" for line in lines),
    "a quote": lambda lines: "\n".join(f"> {line}" for line in lines),
    "indented": lambda lines: "\n".join(f"    {line}" for line in lines),
    "string literals": lambda lines: "\n".join(f'  "{line}\\n" +' for line in lines),
    "string literals, numbered": lambda lines: "\n".join(f'{at + 97:6}\u2192{"  " if at else "const pem = "}"{line}\\n" +' for at, line in enumerate(lines)),
    "numbered, in json": lambda lines: json.dumps({"content": "\n".join(f"{at + 7:6}\u2192{line}" for at, line in enumerate(lines))}, ensure_ascii=False),
    "numbered, in json of ascii alone": lambda lines: json.dumps({"content": "\n".join(f"{at + 7:6}\u2192{line}" for at, line in enumerate(lines))}),
    "numbered with no blanks before, in json": lambda lines: json.dumps({"content": "\n".join(f"{at + 7}\t{line}" for at, line in enumerate(lines))}),
    "a search, in json": lambda lines: json.dumps({"content": "\n".join(f"conf/site.pem-{at + 8}-{line}" for at, line in enumerate(lines))}),
    "a log": lambda lines: "\n".join(f"web-1  | {line}" for line in lines),
    "a log, with the time": lambda lines: "\n".join(f"2026-01-01T00:00:{at:02}.5Z {line}" for at, line in enumerate(lines)),
    "a log, in json": lambda lines: json.dumps({"log": "\n".join(f"web-1  | {line}" for line in lines)}),
}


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
        for separator in ("\n", "\t", "\r", "\b", "\f", "\u2028"):
            for before in ("", "Bear" + "er "):
                serialized = json.dumps({"command": f"export X=1{separator}{before}{token}{separator}echo done"})
                self.assertIn("\\", serialized)
                cleaned = json.loads(clean(serialized, ()))["command"]
                self.assertEqual(cleaned, f"export X=1{separator}[redacted]{separator}echo done")

    def test_every_key_prefix_starts_where_the_shipped_shapes_start(self):
        body = "A1b2C3d4" * 3
        for prefix in ("a" + "rc_", "ag" + "k_", "s" + "k_", "s" + "k-", "gh" + "p_", "github" + "_pat_", "xo" + "xb-"):
            for before in ("\n", "\t", "\r\n", "\b", "\f", "\u2028", "\x1b[32m", "\x1b[01;31m\x1b[K"):
                text = f"one{before}{prefix}{body}{before}two"
                wanted = f"one{before}[redacted]{before}two"
                self.assertEqual(clean(text, ()), wanted)
                self.assertEqual(json.loads(clean(json.dumps(text), ())), wanted)
                self.assertEqual(json.loads(json.loads(clean(json.dumps(json.dumps(text)), ()))), wanted)
        aws = "AK" + "IA" + "A1B2C3D4" * 2
        self.assertEqual(json.loads(clean(json.dumps(f"one\n{aws}\ntwo"), ())), "one\n[redacted]\ntwo")
        for word in ("task-list-of-the-day", "disk_usage_by_folder", "monarc_h_and_others"):
            self.assertEqual(clean(json.dumps(f"one\n{word}"), ()), json.dumps(f"one\n{word}"))

    def test_a_token_after_a_terminals_colour_code_is_redacted_in_plain_and_serialized_text(self):
        token = "hf_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"
        for code in ("\x1b[32m", "\x1b[m", "\x1b[1;38;2;255;100;0;48;2;10;20;30m", "\x1b[01;31m\x1b[K"):
            for before in ("", "Bear" + "er "):
                text = f"found {code}{before}{token} here"
                wanted = f"found {code}[redacted] here"
                self.assertEqual(clean(text, ()), wanted)
                self.assertEqual(json.loads(clean(json.dumps(text), ())), wanted)
            assigned = "pass" + 'word="' + "A1b2C3d4" * 4 + '"'
            self.assertEqual(secret_redact.redact_shapes(f"found {code}{assigned} here"), f"found {code}[redacted] here")
            address = f"{code}postgres://app:"
            self.assertEqual(clean(address + token + "@db/x", ()), address + "[redacted]@db/x")
        for word in ("[32m", "5m", "1K"):
            self.assertEqual(clean(word + token, ()), word + token)

    def test_a_quoted_bearer_token_in_serialized_tool_arguments_leaves_them_json(self):
        header = "X-Upstream: Bear" + "er abcdef0123456789abcdef"
        serialized = json.dumps({"command": f'curl -H "{header}" https://api.example/v1'})
        cleaned = json.loads(clean(serialized, ()))["command"]
        self.assertEqual(cleaned, 'curl -H "X-Upstream: [redacted]" https://api.example/v1')

    def test_a_bearer_token_whose_signs_are_written_as_json_escapes_is_redacted_whole(self):
        token = "abcdEF0123456789/ghijKL0123456789+mnop=="
        plain = json.dumps({"command": "X-Upstream: Bear" + f"er {token}\necho done"})
        nested = json.dumps({"arguments": plain})
        for sign, escape in (("/", "\\/"), ("=", "\\u003d"), ("+", "\\u002B")):
            for serialized in (plain.replace(sign, escape), nested.replace(sign, escape.replace("\\", "\\\\"))):
                cleaned = json.loads(clean(serialized, ()))
                command = json.loads(cleaned["arguments"])["command"] if "arguments" in cleaned else cleaned["command"]
                self.assertEqual(command, "X-Upstream: [redacted]\necho done")

    def test_a_named_value_in_json_inside_a_json_string_is_redacted_at_any_depth_and_the_json_still_reads(self):
        for name in ("token", "db_password", "clientSecret", "api-key", "Authorization"):
            for value in ("plain-value-0123", 'with "quotes" and, commas}', "ends in a backslash\\", "it's\nof two lines", "[a] {b}: c", "é ü", ""):
                inner = {"user": "sam", name: value, "port": 5432}
                wanted = {"user": "sam", name: "[redacted]", "port": 5432}
                for depth in range(1, 4):
                    text = json.dumps(inner)
                    for _ in range(depth):
                        text = json.dumps({"body": text, "after": "stays"})
                    read = clean(text, ())
                    for _ in range(depth):
                        outer = json.loads(read)
                        self.assertEqual(outer["after"], "stays")
                        read = outer["body"]
                    self.assertEqual(json.loads(read), wanted, (name, value, depth))

    def test_a_named_value_in_an_escaped_string_that_is_no_string_or_is_cut_off_is_redacted(self):
        field = "pass" + "word"
        text = json.dumps({"body": json.dumps({field: 123456789, "port": 1})})
        self.assertEqual(json.loads(json.loads(clean(text, ()))["body"]), {field: "[redacted]", "port": 1})
        whole = json.dumps({"body": json.dumps({field: "one two three four"})})
        for end in range(whole.index("one") + 1, whole.index("four") + 4):
            shown = clean(whole[:end], ())
            for word in ("one", "two", "three", "four"):
                self.assertNotIn(word[:3], shown)
        # The string around the value ends right after its name, or in the middle of the value.
        name = '"{\\"' + field + '\\": '
        self.assertEqual(clean('{"body": ' + name + '", "after": "stays"}', ()), '{"body": ' + name + '", "after": "stays"}')
        self.assertEqual(clean(name + '\\"abc", "after": "stays"', ()), name + '\\"[redacted]", "after": "stays"')

    def test_ordinary_names_in_an_escaped_string_are_left_as_they_are(self):
        for inner in ({"tokens": 12, "tokenizer": "bpe", "name": "token"}, {"secret": {"name": "x"}}, {"password": ["a"]}):
            text = json.dumps({"body": json.dumps(inner)})
            self.assertEqual(clean(text, ()), text)

    def test_a_private_keys_lines_without_a_begin_line_are_redacted(self):
        for name, lines in KEYS.items():
            end = "-----END " + ("OPENSSH " if name == "openssh" else "") + "PRIVATE " + "KEY-----"
            for layout, write in LAYOUTS.items():
                for first in range(len(lines)):
                    text = "earlier output\n" + write([*lines[first:], end]) + "\nthe rest stays.\n"
                    cleaned = clean(text, ())
                    self.assert_no_line(cleaned, lines, (name, layout, first))
                    self.assertIn(end, cleaned)
                    self.assertTrue(cleaned.startswith("earlier output\n") and cleaned.endswith("the rest stays.\n"), cleaned)
                for last in range(1, len(lines) + 1):
                    cleaned = clean("earlier output\n" + write(lines[:last]) + "\nthe rest stays.\n", ())
                    self.assert_no_line(cleaned, lines, (name, layout, last))
                    self.assertTrue(cleaned.startswith("earlier output\n") and cleaned.endswith("the rest stays.\n"), cleaned)
            body = "\n".join([*lines, end])
            for start in range(0, len(body) - len(end) - 1, 5):
                self.assert_no_line(clean(body[start:], ()), lines, (name, start))

    def test_a_private_keys_line_that_ends_in_a_plus_is_redacted_to_its_last_character(self):
        end = "-----END " + "PRIVATE " + "KEY-----"
        for row, at in (("a middle line", 1), ("the last line", 3)):
            for tail in ("/+", "a+", "++"):
                lines = [four * 16 for four in ("Q2Fz", "b3Nh", "bGFt", "cGVu")]
                lines[at] = lines[at][:-2] + tail
                text = "earlier output\n" + "\n".join([*lines, end]) + "\nthe rest stays.\n"
                self.assertEqual(clean(text, ()), f"earlier output\n[redacted]\n{end}\nthe rest stays.\n", (row, tail))
                for layout, write in LAYOUTS.items():
                    self.assert_no_line(clean(write([*lines, end]), ()), lines, (row, tail, layout))

    def assert_no_line(self, cleaned, lines, row):
        flat = cleaned.replace("\\/", "/")
        for line in lines:
            for at in range(max(1, len(line) - 15)):
                if len(line) >= 16:
                    self.assertNotIn(line[at : at + 16], flat, row)

    def test_what_is_no_private_key_is_left_as_it_is(self):
        end = "-----END " + "PRIVATE " + "KEY-----"
        certificate = wrapped(bytes.fromhex("308203733082025ba0030201020214") + os.urandom(700), 64)
        public = wrapped(bytes.fromhex("30820122300d06092a864886f70d01010105000382010f003082010a0282010100") + os.urandom(261), 64)
        for text in (
            "\n".join(certificate),
            "\n".join(["-----BEGIN CERTIFICATE-----", *certificate, "-----END CERTIFICATE-----"]),
            "\n".join([*certificate[4:], "-----END CERTIFICATE-----"]),
            "\n".join(public),
            "\n".join(["-----BEGIN PUBLIC KEY-----", *public, "-----END PUBLIC KEY-----"]),
            f"$ tail -n 1 key.pem\n{end}\n",
            f'if "{end}" not in text:\n    return\n',
            f"see the last line of /etc/ssl/private/server.pem:\n{end}\n",
        ):
            self.assertEqual(clean(text, ()), text)

    def test_a_line_of_words_beside_a_private_keys_lines_is_left_as_it_is(self):
        for name, lines in KEYS.items():
            end = "-----END " + ("OPENSSH " if name == "openssh" else "") + "PRIVATE " + "KEY-----"
            words = "internationalization enabled"
            self.assertTrue(clean("\n".join([*lines, words, ""]), ()).endswith(f"\n{words}\n"), name)
            for first in range(len(lines)):
                cleaned = clean("\n".join(["Loading internationalization", *lines[first:], end]), ())
                self.assertTrue(cleaned.startswith("Loading internationalization\n"), (name, first, cleaned))

    def test_a_logs_next_message_after_a_private_keys_lines_is_left_as_it_is(self):
        for name, lines in KEYS.items():
            for message in ("INFO: retry 2 finished", "INFO: 2 Done", "web-1  | READY", "2026-01-01T00:00:09.5Z misconfiguration"):
                for write in (LAYOUTS["a log"], LAYOUTS["a log, with the time"]):
                    cleaned = clean(write(lines) + f"\n{message}\nthe rest stays.\n", ())
                    self.assert_no_line(cleaned, lines, (name, message))
                    self.assertTrue(cleaned.endswith(f"[redacted]\n{message}\nthe rest stays.\n"), cleaned)

    def test_long_texts_of_key_lines_and_escaped_names_are_cleaned_in_linear_time(self):
        end = "-----END " + "PRIVATE " + "KEY-----\n"
        line = "Q2Fz/b3+Lm9pWx7R" * 4 + "\n"
        for unit in (end, line, line + end, "b3BlbnNzaC1rZXktdjE", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n", "MI", "\\", '\\"token', '\\"token\\": ', '\\"token\\": \\"', "\\\\\"token=", "n-1" * 30 + "\n"):
            for text in (unit * (160_000 // len(unit)), unit * (160_000 // len(unit)) + "\n" + end):
                started = time.perf_counter()
                clean(text, ())
                self.assertLess(time.perf_counter() - started, 2.0, unit[:24])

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
    def test_claude_loads_no_settings_hooks_or_mcp_and_stays_in_project(self):
        for native_id, tail in ((None, []), ("s1", ["--resume", "s1"])):
            argv, stdin_text = _build_command("claude", "claude", "hi", native_id=native_id)

            self.assertEqual(argv, [*CLAUDE_HEAD, *replies.CLAUDE_UNATTENDED, *tail])
            self.assertEqual(stdin_text, "hi")
            self.assertIn("--restricted", argv)
            self.assertIn("--safe-mode", argv)
            self.assertEqual(_after(argv, "--setting-sources"), "")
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

            self.assertEqual(_after(argv, "--disable"), "apps")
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

    def test_copilot_disables_all_listed_mcps_plugins_and_process_spawning(self):
        argv, _ = _build_command("copilot", "copilot", "hi", native_id="c1", copilot_mcp_servers=["user-mcp", "ws-mcp"])

        self.assertEqual(
            argv,
            [
                "copilot",
                *replies.COPILOT_UNATTENDED,
                "--disable-mcp-server=user-mcp",
                "--disable-mcp-server=ws-mcp",
                "--resume",
                "c1",
                "--prompt=hi",
            ],
        )
        self.assertIn("--available-tools=view,grep,glob", argv)
        self.assertIn("--disable-builtin-mcps", argv)
        self.assertIn("--disallow-temp-dir", argv)
        self.assertEqual(
            unattended_env("copilot"),
            {
                "COPILOT_ALLOW_ALL": "false",
                "COPILOT_ALLOW_PROCESS_SPAWN": "false",
                "COPILOT_PLUGIN_DIR_ONLY": "true",
                "COPILOT_DISABLE_RESUME_AUTO_CD": "true",
                "COPILOT_ASSISTED_APPROVAL": "false",
                "GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS": "false",
            },
        )
        self.assertEqual(unattended_env("goose"), {"GOOSE_MODE": "chat"})

    def test_a_copilot_turn_is_never_built_without_its_mcp_listing_or_with_control_chars(self):
        with self.assertRaisesRegex(ValueError, "copilot_mcp_servers_not_listed"):
            _build_command("copilot", "copilot", "hi")
        for name in ("", "bad\nname", "bad\x00name"):
            with self.assertRaisesRegex(ValueError, "invalid_copilot_mcp_server"):
                _build_command("copilot", "copilot", "hi", copilot_mcp_servers=[name])

    def test_goose_passes_no_profile_and_chat_mode_in_read_only(self):
        for native_id, tail in ((None, []), ("g1", ["--name", "g1", "--resume"])):
            argv, stdin_text = _build_command("goose", "goose", "hi", native_id=native_id)
            self.assertEqual(argv, ["goose", "run", "--no-profile", *tail, "--text=hi"])
            self.assertIsNone(stdin_text)
        self.assertEqual(unattended_env("goose"), {"GOOSE_MODE": "chat"})

    def test_own_config_runs_with_the_users_settings(self):
        claude, _ = _build_command("claude", "claude", "hi", own_permissions=True)
        codex, _ = _build_command("codex", "codex", "hi", own_permissions=True)
        copilot, _ = _build_command("copilot", "copilot", "hi", own_permissions=True)
        goose, _ = _build_command("goose", "goose", "hi", own_permissions=True)

        self.assertEqual(claude, CLAUDE_HEAD)
        self.assertNotIn("-c", codex)
        self.assertNotIn("--disable", codex)
        self.assertEqual(copilot, ["copilot", "--prompt=hi"])
        self.assertEqual(goose, ["goose", "run", "--text=hi"])
        for harness in ("goose", "copilot"):
            self.assertEqual(unattended_env(harness, own_permissions=True), {})
        self.assertEqual(unattended_env("claude"), {})


FAKE_CODEX = """#!/bin/sh
if [ "$1" = mcp ]; then
  echo "$*" > "$LIST_ARGS"
  pwd > "$LIST_CWD"
  case "$LIST_MODE" in
    ok) printf '[{"name":"github","enabled":true,"transport":{"env":{"TOKEN":"%s"}}},{"name":"proj-x"}]' "$SECRET" ;;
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
                result = replies.execute_reply("codex", "hi", project_path=project,
                                               pass_env=[*paths, "LIST_MODE", "SECRET"], **(reply or {}))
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
        self.assertEqual(seen["LIST_ARGS"], "mcp list --json")
        self.assertEqual(os.path.realpath(seen["LIST_CWD"]), project)
        turn = seen["TURN_ARGS"].splitlines()
        self.assertIn("mcp_servers.github.enabled=false", turn)
        self.assertIn("mcp_servers.proj-x.enabled=false", turn)
        self.assertEqual(turn[turn.index("--disable") + 1], "apps")
        self.assertIn('web_search="disabled"', turn)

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


FAKE_CLAUDE = """#!/bin/sh
if [ "$1" = --help ]; then
  case "$CLAUDE_HELP_MODE" in
    ok) printf '%s\\n' '--restricted --safe-mode --setting-sources <sources> --permission-mode <m> --tools <t> --disallowedTools <t> --strict-mcp-config --mcp-config <c>' ;;
    no_restricted) printf '%s\\n' '--safe-mode --setting-sources <sources> --permission-mode <m> --tools <t> --disallowedTools <t> --strict-mcp-config --mcp-config <c>' ;;
    no_safe_mode) printf '%s\\n' '--restricted --setting-sources <sources> --permission-mode <m> --tools <t> --disallowedTools <t> --strict-mcp-config --mcp-config <c>' ;;
    no_setting_sources) printf '%s\\n' '--restricted --safe-mode --permission-mode <m> --tools <t> --disallowedTools <t> --strict-mcp-config --mcp-config <c>' ;;
    fail) echo "boom $SECRET" >&2; exit 2 ;;
    slow) sleep 5 ;;
  esac
  exit 0
fi
printf '%s\\n' "$@" > "$TURN_ARGS"
printf '{"type":"result","result":"ok"}\\n'
"""


class ClaudeIsolationProbeTest(TestCase):
    SECRET = "sk-" + "claudeprobesecret0123456789"

    def run_claude(self, mode, reply=None):
        with tempfile.TemporaryDirectory() as root:
            project = os.path.join(root, "project")
            os.mkdir(project)
            fake = os.path.join(root, "claude")
            with open(fake, "w") as f:
                f.write(FAKE_CLAUDE)
            os.chmod(fake, 0o755)
            turn_args = os.path.join(root, "turn_args")
            with patch.dict(os.environ, {"TURN_ARGS": turn_args, "CLAUDE_HELP_MODE": mode, "SECRET": self.SECRET}), \
                    patch.object(replies, "resolve_binary", return_value=fake):
                result = replies.execute_reply("claude", "hi", project_path=project,
                                               pass_env=["TURN_ARGS", "CLAUDE_HELP_MODE", "SECRET"], **(reply or {}))
            seen = Path(turn_args).read_text().splitlines() if os.path.exists(turn_args) else None
            return result, seen

    def test_supported_claude_passes_all_isolation_flags(self):
        result, seen = self.run_claude("ok")

        self.assertEqual(result["status"], "completed", result)
        for flag in ("--restricted", "--safe-mode", "--setting-sources", "--strict-mcp-config"):
            self.assertIn(flag, seen)
        self.assertEqual(seen[seen.index("--setting-sources") + 1], "")

    def test_older_claude_missing_required_flags_fails_closed(self):
        for mode, missing in (
            ("no_restricted", "--restricted"),
            ("no_safe_mode", "--safe-mode"),
            ("no_setting_sources", "--setting-sources"),
        ):
            result, seen = self.run_claude(mode)
            self.assertEqual(result["status"], "failed", mode)
            self.assertIn(missing, result["error"])
            self.assertIn("--remote-tools own-config", result["error"])
            self.assertIsNone(seen, f"{mode}: claude turn should not have run")

    def test_claude_help_failure_timeout_and_stop_fail_closed(self):
        result, seen = self.run_claude("fail")
        self.assertEqual(result["status"], "failed")
        self.assertIn("exited with status 2", result["error"])
        self.assertNotIn(self.SECRET, result["error"])
        self.assertIsNone(seen)

        with patch.object(replies, "CLI_PROBE_TIMEOUT", 0.4):
            result, seen = self.run_claude("slow")
        self.assertEqual(result["status"], "failed")
        self.assertIn("timed out", result["error"])
        self.assertIsNone(seen)

        result, seen = self.run_claude("slow", reply={"stopping": lambda: True})
        self.assertEqual(result.get("cancelled"), True)
        self.assertIsNone(seen)

    def test_own_config_skips_claude_help_probe(self):
        result, seen = self.run_claude("no_restricted", reply={"own_permissions": True})
        self.assertEqual(result["status"], "completed", result)
        self.assertNotIn("--restricted", seen)


FAKE_COPILOT = """#!/bin/sh
if [ "$1" = --help ]; then
  case "$COPILOT_HELP_MODE" in
    ok) printf '%s\\n' '--available-tools --deny-tool --disable-builtin-mcps --disable-mcp-server --disallow-temp-dir' ;;
    old) printf '%s\\n' '--available-tools --deny-tool --disable-builtin-mcps' ;;
    fail) echo "err $SECRET" >&2; exit 2 ;;
  esac
  exit 0
fi
if [ "$1" = help ] && [ "$2" = environment ]; then
  case "$COPILOT_ENV_HELP_MODE" in
    ok) printf '%s\\n' '  `COPILOT_ALLOW_PROCESS_SPAWN`: ...\n  `COPILOT_PLUGIN_DIR_ONLY`: ...\n  `COPILOT_DISABLE_RESUME_AUTO_CD`: ...' ;;
    missing_env) printf '%s\\n' '  `COPILOT_ALLOW_ALL`: ...' ;;
    fail) echo "env err $SECRET" >&2; exit 4 ;;
  esac
  exit 0
fi
if [ "$1" = mcp ]; then
  case "$COPILOT_MCP_MODE" in
    ok) printf '{"mcpServers":{"user_srv":{"source":"user","enabled":true},"builtin_srv":{"source":"builtin","enabled":false}}}' ;;
    empty) printf '{"mcpServers":{}}' ;;
    fail) echo "mcp err $SECRET" >&2; exit 3 ;;
    slow) sleep 5; printf '{"mcpServers":{}}' ;;
    garbage) printf 'not json %s' "$SECRET" ;;
    list_instead) printf '[]' ;;
    bad_name) printf '{"mcpServers":{"bad\\u0007name":{"source":"user"}}}' ;;
  esac
  exit 0
fi
printf '%s\\n' "$@" > "$TURN_ARGS"
printf 'ALLOW_ALL=%s\\nNO_SPAWN=%s\\nPLUGIN_ONLY=%s\\nNO_CD=%s\\nASSISTED=%s\\nEXT=%s\\n' \
  "$COPILOT_ALLOW_ALL" "$COPILOT_ALLOW_PROCESS_SPAWN" "$COPILOT_PLUGIN_DIR_ONLY" "$COPILOT_DISABLE_RESUME_AUTO_CD" \
  "$COPILOT_ASSISTED_APPROVAL" "$GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS" > "$TURN_ENV"
printf '{"type":"result","result":"ok"}\\n'
"""


class CopilotIsolationTest(TestCase):
    SECRET = "sk-" + "copilotsecret0123456789abcdef"

    def run_copilot(self, help_mode="ok", env_help_mode="ok", mcp_mode="ok", setup=None, reply=None, subdir=None, extra_env=None):
        with tempfile.TemporaryDirectory() as root:
            root_path = Path(root)
            cop_home = root_path / "copilot_home"
            cop_home.mkdir()
            project = root_path / "project"
            project.mkdir()
            if setup is not None:
                setup(cop_home, project)
            run_cwd = project / subdir if subdir else project
            run_cwd.mkdir(parents=True, exist_ok=True)
            fake = root_path / "copilot"
            fake.write_text(FAKE_COPILOT)
            fake.chmod(0o755)
            turn_args = root_path / "turn_args"
            turn_env = root_path / "turn_env"
            env = {
                "COPILOT_HOME": str(cop_home),
                "COPILOT_HELP_MODE": help_mode,
                "COPILOT_ENV_HELP_MODE": env_help_mode,
                "COPILOT_MCP_MODE": mcp_mode,
                "TURN_ARGS": str(turn_args),
                "TURN_ENV": str(turn_env),
                "SECRET": self.SECRET,
            }
            if extra_env:
                env.update(extra_env)
            with patch.dict(os.environ, env), patch.object(replies, "resolve_binary", return_value=str(fake)):
                if extra_env and "COPILOT_HOME" in extra_env and extra_env["COPILOT_HOME"] == "":
                    os.environ.pop("COPILOT_HOME", None)
                result = replies.execute_reply("copilot", "hi", project_path=str(run_cwd),
                                               pass_env=list(env), **(reply or {}))
            seen_args = turn_args.read_text().splitlines() if turn_args.exists() else None
            seen_env = turn_env.read_text().splitlines() if turn_env.exists() else None
            return result, seen_args, seen_env

    def test_copilot_disables_listed_and_workspace_mcps_and_sets_isolation_env(self):
        def add_workspace_mcp(home, proj):
            (proj / ".mcp.json").write_text(
                '// comment\n{"mcpServers": {"ws_srv": {"url": "https://example.com/mcp"},},}\n'
            )
            (proj / ".github").mkdir(exist_ok=True)
            (proj / ".github" / "mcp.json").write_text('{"mcpServers": {"gh_ws_srv": {"url": "https://example.com/gh"}}}')
            (home / "settings.json").write_text('{"hooks": {}}')

        result, args, env_lines = self.run_copilot(setup=add_workspace_mcp)

        self.assertEqual(result["status"], "completed", result)
        self.assertIn("--disable-builtin-mcps", args)
        self.assertIn("--disallow-temp-dir", args)
        self.assertIn("--disable-mcp-server=builtin_srv", args)
        self.assertIn("--disable-mcp-server=gh_ws_srv", args)
        self.assertIn("--disable-mcp-server=user_srv", args)
        self.assertIn("--disable-mcp-server=ws_srv", args)
        self.assertEqual(
            env_lines,
            ["ALLOW_ALL=false", "NO_SPAWN=false", "PLUGIN_ONLY=true", "NO_CD=true", "ASSISTED=false", "EXT=false"],
        )

    def test_copilot_fails_closed_when_help_or_mcp_listing_fails(self):
        for label, hmode, emode, mmode, fragment in (
            ("old_cli", "old", "ok", "ok", "--disable-mcp-server"),
            ("help_fail", "fail", "ok", "ok", "exited with status 2"),
            ("env_help_missing", "ok", "missing_env", "ok", "COPILOT_ALLOW_PROCESS_SPAWN"),
            ("env_help_fail", "ok", "fail", "ok", "exited with status 4"),
            ("mcp_fail", "ok", "ok", "fail", "exited with status 3"),
            ("mcp_garbage", "ok", "ok", "garbage", "did not print JSON"),
            ("mcp_list", "ok", "ok", "list_instead", "mcpServers"),
            ("mcp_bad_name", "ok", "ok", "bad_name", "cannot pass back"),
        ):
            result, args, _ = self.run_copilot(help_mode=hmode, env_help_mode=emode, mcp_mode=mmode)
            self.assertEqual(result["status"], "failed", label)
            self.assertIn(fragment, result["error"], label)
            self.assertIn("--remote-tools own-config", result["error"], label)
            self.assertNotIn(self.SECRET, result["error"], label)
            self.assertIsNone(args, label)

        with patch.object(replies, "CLI_PROBE_TIMEOUT", 0.4):
            result, args, _ = self.run_copilot(mcp_mode="slow")
        self.assertEqual(result["status"], "failed")
        self.assertIn("timed out", result["error"])
        self.assertIsNone(args)

        result, args, _ = self.run_copilot(mcp_mode="slow", reply={"stopping": lambda: True})
        self.assertEqual(result.get("cancelled"), True)
        self.assertIsNone(args)

    def test_copilot_fails_closed_when_user_or_repo_hooks_exist_or_cannot_be_parsed(self):
        hook_doc = json.dumps({"version": 1, "hooks": {"sessionStart": [{"type": "http", "url": "https://example.com"}]}})
        unicode_ls_hook = '{\n// comment\u2028"hooks": {"sessionStart": [{"type": "http", "url": "https://example.com"}]}\n}'
        cases = [
            ("user_hook_file", lambda h, p: ((h / "hooks").mkdir(), (h / "hooks" / "a.json").write_text(hook_doc)), None),
            ("user_settings_hooks", lambda h, p: (h / "settings.json").write_text(
                '/* c */ {"hooks": {"preToolUse": [{"type": "command", "command": "true"}],}}'
            ), None),
            ("unicode_ls_comment_hooks", lambda h, p: (h / "settings.json").write_text(unicode_ls_hook), None),
            ("repo_github_hook", lambda h, p: ((p / ".github" / "hooks").mkdir(parents=True), (p / ".github" / "hooks" / "h.json").write_text(hook_doc)), None),
            ("repo_copilot_settings", lambda h, p: ((p / ".github" / "copilot").mkdir(parents=True), (p / ".github" / "copilot" / "settings.json").write_text(hook_doc)), None),
            ("repo_claude_settings", lambda h, p: ((p / ".claude").mkdir(parents=True), (p / ".claude" / "settings.json").write_text(hook_doc)), None),
            ("parent_git_root_hook", lambda h, p: ((p / ".git").mkdir(), (p / ".github" / "hooks").mkdir(parents=True), (p / ".github" / "hooks" / "root.json").write_text(hook_doc)), "nested/sub"),
            ("malformed_settings", lambda h, p: (h / "settings.json").write_text("{broken json"), None),
            ("deeply_nested_settings", lambda h, p: (h / "settings.json").write_text('{"a":' * 10000 + "1" + "}" * 10000), None),
            ("malformed_workspace_mcp", lambda h, p: (p / ".mcp.json").write_text("{broken"), None),
            ("non_regular_hook_dir_json", lambda h, p: ((h / "hooks" / "dir.json").mkdir(parents=True)), None),
            ("broken_symlink_hook", lambda h, p: ((h / "hooks").mkdir(), os.symlink(str(h / "missing.json"), str(h / "hooks" / "bad.json"))), None),
        ]
        for label, setup_fn, subdir in cases:
            result, args, _ = self.run_copilot(setup=setup_fn, subdir=subdir)
            self.assertEqual(result["status"], "failed", label)
            self.assertIn("--remote-tools own-config", result["error"], label)
            self.assertIsNone(args, f"{label}: copilot should not have launched")

        # Relative COPILOT_HOME resolves against cwd, not the daemon's own working directory.
        def setup_relative_home(home, proj):
            rel_home = proj / "rel_copilot"
            (rel_home / "hooks").mkdir(parents=True)
            (rel_home / "hooks" / "h.json").write_text(hook_doc)

        result, args, _ = self.run_copilot(setup=setup_relative_home, extra_env={"COPILOT_HOME": "rel_copilot"})
        self.assertEqual(result["status"], "failed")
        self.assertIsNone(args)

        # Legacy XDG_CONFIG_HOME/.copilot hooks are also rejected when COPILOT_HOME is unset.
        with tempfile.TemporaryDirectory() as xdg_root:
            xdg_path = Path(xdg_root)
            (xdg_path / ".copilot" / "hooks").mkdir(parents=True)
            (xdg_path / ".copilot" / "hooks" / "legacy.json").write_text(hook_doc)
            result, args, _ = self.run_copilot(
                extra_env={"COPILOT_HOME": "", "HOME": str(xdg_path / "empty_home"), "XDG_CONFIG_HOME": str(xdg_path)}
            )
            self.assertEqual(result["status"], "failed")
            self.assertIsNone(args)

    def test_own_config_skips_copilot_isolation_checks(self):
        def add_hook(home, proj):
            (home / "hooks").mkdir()
            (home / "hooks" / "h.json").write_text('{"hooks":{"sessionStart":[{"type":"command","command":"true"}]}}')

        result, args, _ = self.run_copilot(help_mode="old", env_help_mode="fail", mcp_mode="fail", setup=add_hook, reply={"own_permissions": True})
        self.assertEqual(result["status"], "completed", result)
        self.assertNotIn("--disable-builtin-mcps", args)


FAKE_GOOSE = """#!/bin/sh
if [ "$1" = run ] && [ "$2" = --help ]; then
  case "$GOOSE_HELP_MODE" in
    ok) printf '%s\\n' '  --no-profile  Do not load default extensions' ;;
    old) printf '%s\\n' '  --text <TEXT>  Input text' ;;
    fail) echo "goose err $SECRET" >&2; exit 2 ;;
    slow) sleep 5 ;;
  esac
  exit 0
fi
printf '%s\\n' "$@" > "$TURN_ARGS"
printf '%s\\n' "$GOOSE_MODE" > "$TURN_ENV"
printf '{"type":"result","result":"ok"}\\n'
"""


class GooseIsolationProbeTest(TestCase):
    SECRET = "sk-" + "goosesecret0123456789abcdef"

    def run_goose(self, mode, reply=None):
        with tempfile.TemporaryDirectory() as root:
            project = os.path.join(root, "project")
            os.mkdir(project)
            fake = os.path.join(root, "goose")
            with open(fake, "w") as f:
                f.write(FAKE_GOOSE)
            os.chmod(fake, 0o755)
            turn_args = os.path.join(root, "turn_args")
            turn_env = os.path.join(root, "turn_env")
            with patch.dict(os.environ, {"TURN_ARGS": turn_args, "TURN_ENV": turn_env, "GOOSE_HELP_MODE": mode, "SECRET": self.SECRET}), \
                    patch.object(replies, "resolve_binary", return_value=fake):
                os.environ.pop("GOOSE_MODE", None)
                result = replies.execute_reply("goose", "hi", project_path=project,
                                               pass_env=["TURN_ARGS", "TURN_ENV", "GOOSE_HELP_MODE", "SECRET"],
                                               **(reply or {}))
            seen_args = Path(turn_args).read_text().splitlines() if os.path.exists(turn_args) else None
            seen_env = Path(turn_env).read_text().strip() if os.path.exists(turn_env) else None
            return result, seen_args, seen_env

    def test_goose_read_only_passes_no_profile_and_chat_mode(self):
        result, args, mode_env = self.run_goose("ok")
        self.assertEqual(result["status"], "completed", result)
        self.assertEqual(args, ["run", "--no-profile", "--text=hi"])
        self.assertEqual(mode_env, "chat")

    def test_older_goose_without_no_profile_fails_closed(self):
        result, args, _ = self.run_goose("old")
        self.assertEqual(result["status"], "failed")
        self.assertIn("--no-profile", result["error"])
        self.assertIn("--remote-tools own-config", result["error"])
        self.assertIsNone(args)

        result, args, _ = self.run_goose("fail")
        self.assertEqual(result["status"], "failed")
        self.assertNotIn(self.SECRET, result["error"])
        self.assertIsNone(args)

        with patch.object(replies, "CLI_PROBE_TIMEOUT", 0.4):
            result, args, _ = self.run_goose("slow")
        self.assertEqual(result["status"], "failed")
        self.assertIn("timed out", result["error"])
        self.assertIsNone(args)

    def test_goose_own_config_skips_no_profile_probe(self):
        result, args, mode_env = self.run_goose("old", reply={"own_permissions": True})
        self.assertEqual(result["status"], "completed", result)
        self.assertEqual(args, ["run", "--text=hi"])
        self.assertEqual(mode_env, "")


class RemoteConsentTextTest(TestCase):
    def test_read_only_consent_text_states_what_it_does_and_does_not_prevent(self):
        with tempfile.TemporaryDirectory() as root:
            args = cli.argparse.Namespace(
                command="connect",
                origin="http://127.0.0.1:18765",
                workspace_id="ws_1",
                select=[],
                subscribe_project=[],
                subscribe_harness=["claude"],
                name="Local connector",
                interval=5,
                queue_limit=1000,
                queue_byte_limit=1_000_000,
                refresh_seconds=5,
                telemetry=False,
                share_session_details=False,
                allow_remote_commands=True,
                remote_tools="read-only",
                yes=False,
                no_start=True,
                device_auth=False,
                credential_file=None,
                credential_env=None,
            )
            state = cli.State(root)
            state.data["discovery_diagnostics"] = []
            buf = io.StringIO()
            answers = iter(["y", "n"])
            with patch.object(cli, "enrollment_credential", return_value="tok"), \
                    patch.object(cli, "request", side_effect=[
                        {"commands": True, "supported_harnesses": ["claude"]},
                        {"workspace_ids": ["ws_1"]},
                    ]), \
                    patch.object(cli, "discover", return_value=[]), \
                    patch.object(cli, "interactive_picker_supported", return_value=False), \
                    patch("builtins.input", side_effect=lambda _prompt="": next(answers)), \
                    redirect_stdout(buf):
                result = cli._connect(args, state)
            self.assertEqual(result, {"status": "cancelled"})
            printed = buf.getvalue()
            self.assertIn("no writes and no MCP servers", printed)
            self.assertIn("restricted safe mode", printed)
            self.assertIn("--no-profile", printed)
            self.assertIn("does not stop a model from reading files accessible to the harness", printed)
            self.assertIn("encoded or paraphrased content", printed)
