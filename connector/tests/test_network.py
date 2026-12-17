"""HTTP framing is transport failure; known HTTP status remains authoritative."""
import ast
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError

from agentrun_connector import __version__
from agentrun_connector.cli import ERROR_MESSAGES, safe_error
from agentrun_connector.device_auth import provider_request
from agentrun_connector.hooks import emit as emit_hook
from agentrun_connector.network import APIError, InvalidResponse, USER_AGENT, http_request, request
from agentrun_connector.remote import request as remote_request, safe_message as remote_safe_message
from test_cli_process import Peer


def start_header_server(handler_fn):
    recorded = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _handle(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length else b""
            recorded.append((self.command, self.path, dict(self.headers), raw))
            status, content_type, body = handler_fn(self.command, self.path, dict(self.headers), raw)
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            self._handle()

        def do_POST(self):
            self._handle()

        def do_DELETE(self):
            self._handle()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_port}", recorded


class NetworkResponses(unittest.TestCase):
    def test_incomplete_success_body_uses_the_existing_retry_exception(self):
        peer = Peer()
        self.addCleanup(peer.close)
        peer.truncated_response = ("/identity", 200)
        with self.assertRaisesRegex(InvalidResponse, "invalid_response"):
            request(peer.origin, None, "GET", "/identity")

    def test_incomplete_error_body_retains_status_and_retry_after_without_partial_payload(self):
        peer = Peer()
        self.addCleanup(peer.close)
        peer.retry_after = "17"
        for status in [401, 403, 429]:
            with self.subTest(status=status):
                peer.truncated_response = ("/identity", status)
                with self.assertRaises(APIError) as caught:
                    request(peer.origin, None, "GET", "/identity")
                self.assertEqual((caught.exception.status, caught.exception.retry_after, caught.exception.payload),
                                 (status, 17, {}))

    def test_programming_error_from_success_read_is_not_swallowed(self):
        opener = MagicMock()
        opener.open.return_value.__enter__.return_value.read.side_effect = RuntimeError("test programming error")
        with patch("agentrun_connector.network.build_opener", return_value=opener):
            with self.assertRaisesRegex(RuntimeError, "test programming error"):
                request("http://127.0.0.1", None, "GET", "/identity")

    def test_programming_error_from_error_body_is_not_swallowed(self):
        body = MagicMock()
        body.read.side_effect = RuntimeError("test programming error")
        error = HTTPError("http://127.0.0.1", 401, "Unauthorized", {"Retry-After": "17"}, body)
        opener = MagicMock()
        opener.open.side_effect = error
        with patch("agentrun_connector.network.build_opener", return_value=opener):
            with self.assertRaisesRegex(RuntimeError, "test programming error"):
                request("http://127.0.0.1", None, "GET", "/identity")


class HookErrors(unittest.TestCase):
    def test_unexpected_hook_programming_errors_remain_visible(self):
        from io import BytesIO
        from types import SimpleNamespace
        from agentrun_connector.hooks import emit
        opener = MagicMock()
        opener.open.side_effect = RuntimeError("test programming error")
        with patch("agentrun_connector.hooks.sys.stdin", SimpleNamespace(buffer=BytesIO(
                b'{"hook_event_name":"Stop","session_id":"fixture-session"}'))), \
                patch("agentrun_connector.hooks.build_opener", return_value=opener):
            with self.assertRaisesRegex(RuntimeError, "test programming error"):
                emit("http://127.0.0.1:1/v1/logs")


class DeviceResponses(unittest.TestCase):
    def test_incomplete_success_body_is_a_retryable_transport_error(self):
        peer = Peer()
        self.addCleanup(peer.close)
        peer.truncated_response = ("/identity", 200)
        with self.assertRaises(OSError):
            provider_request(peer.origin + "/identity")

    def test_incomplete_error_body_keeps_status_and_retry_after(self):
        peer = Peer()
        self.addCleanup(peer.close)
        peer.retry_after = "17"
        for status in [401, 403, 429, 503]:
            with self.subTest(status=status):
                peer.truncated_response = ("/identity", status)
                with self.assertRaises(APIError) as caught:
                    provider_request(peer.origin + "/identity")
                self.assertEqual((caught.exception.status, caught.exception.retry_after, caught.exception.payload),
                                 (status, 17, {}))

    def test_programming_error_from_success_read_remains_visible(self):
        opener = MagicMock()
        opener.open.return_value.__enter__.return_value.read.side_effect = RuntimeError("test programming error")
        with patch("agentrun_connector.device_auth.build_opener", return_value=opener):
            with self.assertRaisesRegex(RuntimeError, "test programming error"):
                provider_request("http://127.0.0.1/fixture")

    def test_programming_error_from_error_read_remains_visible(self):
        body = MagicMock()
        body.read.side_effect = RuntimeError("test programming error")
        error = HTTPError("http://127.0.0.1/fixture", 401, "Unauthorized", {}, body)
        opener = MagicMock()
        opener.open.side_effect = error
        with patch("agentrun_connector.device_auth.build_opener", return_value=opener):
            with self.assertRaisesRegex(RuntimeError, "test programming error"):
                provider_request("http://127.0.0.1/fixture")


class OutboundUserAgentAnd403Classification(unittest.TestCase):
    def test_every_connector_module_routes_http_requests_through_shared_helper(self):
        package_dir = Path(__file__).resolve().parents[1] / "src" / "agentrun_connector"
        forbidden = {"Request", "urlopen", "HTTPConnection", "HTTPSConnection"}
        for path in sorted(package_dir.glob("*.py")):
            if path.name == "network.py":
                continue
            tree = ast.parse(path.read_text(), filename=str(path))
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.module in {"urllib.request", "http.client"}:
                    imported = {alias.name for alias in node.names}
                    self.assertNotIn("*", imported, f"{path.name} uses wildcard import from {node.module}")
                    self.assertTrue(
                        imported.isdisjoint(forbidden),
                        f"{path.name} imports {sorted(imported & forbidden)} directly; use network.http_request",
                    )
                if isinstance(node, ast.Attribute) and node.attr in forbidden:
                    self.fail(f"{path.name} references .{node.attr} directly; use network.http_request")
        self.assertEqual(USER_AGENT, "agentrun-cli/" + __version__)
        self.assertEqual(http_request("https://example.test").get_header("User-agent"), USER_AGENT)
        self.assertEqual(http_request("https://example.test", headers={"user-agent": ""}).get_header("User-agent"), USER_AGENT)
        self.assertEqual(http_request("https://example.test", headers={"user-agent": "   "}).get_header("User-agent"), USER_AGENT)
        self.assertEqual(
            http_request("https://example.test", headers={"User-Agent": "custom/1", "user-agent": ""}).get_header("User-agent"),
            "custom/1",
        )

    def test_network_device_remote_and_hooks_send_cli_user_agent_on_the_wire(self):
        expected_ua = "agentrun-cli/" + __version__
        peer = Peer()
        self.addCleanup(peer.close)
        request(peer.origin, None, "GET", "/connectors/capabilities?usage_ids=true")
        request(peer.origin, "tok-fixture", "GET", "/identity")
        provider_request(peer.origin + "/api/v2/control/connectors/capabilities")
        self.assertEqual(len(peer.request_headers), 3)
        for headers in peer.request_headers:
            self.assertEqual(headers.get("User-Agent"), expected_ua)

        def ok_json(_method, _path, _headers, _raw):
            return 200, "application/json", b'{"ok":true}'

        server, origin, recorded = start_header_server(ok_json)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.assertEqual(remote_request(origin, "tok-fixture", "GET", "/v2/connectors"), {"ok": True})
        with patch("agentrun_connector.hooks.sys.stdin", SimpleNamespace(buffer=BytesIO(
                b'{"hook_event_name":"Stop","session_id":"fixture-session"}'))):
            emit_hook(origin + "/v1/logs")
        self.assertEqual(len(recorded), 2)
        self.assertEqual(recorded[0][1], "/v2/connectors")
        self.assertEqual(recorded[0][2].get("User-Agent"), expected_ua)
        self.assertEqual(recorded[1][1], "/v1/logs")
        self.assertEqual(recorded[1][2].get("User-Agent"), expected_ua)

    def test_403_without_credential_or_non_api_body_is_reported_as_request_blocked(self):
        cases = [
            ("cloudflare_unauthenticated", None, "text/plain", b"error code: 1010 SECRET-PROXY-BODY"),
            ("cloudflare_authenticated", "tok-fixture", "text/plain", b"error code: 1010 SECRET-PROXY-BODY"),
            ("html_block_authenticated", "tok-fixture", "text/html", b"<html><body>403 Forbidden SECRET</body></html>"),
            ("json_without_credential", None, "application/json", b'{"error":{"code":"forbidden","message":"SECRET"}}'),
            ("non_api_json_authenticated", "tok-fixture", "application/json", b'{"blocked":true,"reason":"SECRET"}'),
            ("empty_json_authenticated", "tok-fixture", "application/json", b"{}"),
        ]
        for label, credential, content_type, body in cases:
            with self.subTest(case=label):
                server, origin, recorded = start_header_server(lambda *_args, ct=content_type, b=body: (403, ct, b))
                self.addCleanup(server.server_close)
                self.addCleanup(server.shutdown)
                with self.assertRaises(APIError) as caught:
                    request(origin, credential, "GET", "/connectors/capabilities?usage_ids=true")
                error = caught.exception
                self.assertEqual(error.status, 403)
                self.assertEqual(error.authenticated, credential is not None)
                self.assertFalse(error.is_api_permission_denial())
                self.assertEqual(recorded[0][2].get("User-Agent"), USER_AGENT)
                rendered = safe_error(error)
                self.assertEqual(rendered["error"], "request_blocked")
                self.assertEqual(rendered["http_status"], 403)
                self.assertIn("403", rendered["message"])
                self.assertIn("blocked before it reached AgentRun", rendered["message"])
                self.assertNotIn("SECRET", json.dumps(rendered))
                remote_msg = remote_safe_message(error)
                self.assertIn("blocked before it reached AgentRun", remote_msg)
                self.assertIn("403", remote_msg)
                self.assertNotIn("SECRET", remote_msg)

    def test_403_from_api_with_credential_and_api_json_error_stays_permission_denied(self):
        cases = [
            ("v2_error_object", b'{"error":{"code":"forbidden","message":"SECRET workspace error"}}'),
            ("v2_error_string", b'{"error":"insufficient_scope"}'),
            ("oss_detail_object", b'{"detail":{"code":"workspace_not_authorized","message":"SECRET"}}'),
            ("fastapi_detail_string", b'{"detail":"SECRET Forbidden"}'),
        ]
        for label, body in cases:
            with self.subTest(case=label):
                server, origin, _recorded = start_header_server(lambda *_args, b=body: (403, "application/json", b))
                self.addCleanup(server.server_close)
                self.addCleanup(server.shutdown)
                with self.assertRaises(APIError) as caught:
                    request(origin, "tok-fixture", "GET", "/identity")
                error = caught.exception
                self.assertEqual(error.status, 403)
                self.assertTrue(error.authenticated)
                self.assertTrue(error.is_api_permission_denial())
                rendered = safe_error(error)
                self.assertEqual(rendered, {"error": "permission_denied", "message": ERROR_MESSAGES["permission_denied"]})
                self.assertNotIn("SECRET", json.dumps(rendered))
                self.assertEqual(
                    remote_safe_message(error),
                    "The enrollment or connector credential was rejected. Request a fresh enrollment token.",
                )

    def test_403_api_codes_surface_scope_workspace_and_role_denials_safely(self):
        cases = [
            (
                "v2_scope_denied_with_details_scope",
                b'{"error":{"code":"scope_denied","message":"SECRET","details":{"required_scope":"runs:write"}}}',
                "scope_denied",
                "runs:write",
                "runs:write",
            ),
            (
                "detail_scope_denied_with_flat_scope",
                b'{"detail":{"code":"scope_denied","message":"SECRET","required_scope":"runs:read"}}',
                "scope_denied",
                "runs:read",
                "runs:read",
            ),
            (
                "v2_forbidden_reason_scope_denied",
                b'{"error":{"code":"forbidden","message":"SECRET","details":{"reason":"scope_denied","required_scope":"runs:write"}}}',
                "scope_denied",
                "runs:write",
                "runs:write",
            ),
            (
                "v2_scope_denied_without_scope",
                b'{"error":{"code":"scope_denied","message":"SECRET"}}',
                "scope_denied",
                None,
                "required API scope",
            ),
            (
                "v2_scope_denied_rejects_unsafe_scope_value",
                b'{"error":{"code":"scope_denied","message":"SECRET","details":{"required_scope":"SECRET-TOKEN"}}}',
                "scope_denied",
                None,
                "required API scope",
            ),
            (
                "v2_scope_denied_rejects_lowercase_token_scope",
                b'{"error":{"code":"scope_denied","message":"SECRET","details":{"required_scope":"x:ar_key_0123456789abcdef"}}}',
                "scope_denied",
                None,
                "required API scope",
            ),
            (
                "v2_scope_denied_rejects_newline_scope",
                b'{"error":{"code":"scope_denied","message":"SECRET","details":{"required_scope":"runs:write\\n"}}}',
                "scope_denied",
                None,
                "required API scope",
            ),
            (
                "v2_scope_denied_rejects_non_string_scope",
                b'{"error":{"code":"scope_denied","message":"SECRET","details":{"required_scope":["runs:write"]}}}',
                "scope_denied",
                None,
                "required API scope",
            ),
            (
                "empty_error_falls_back_to_detail_workspace_denied",
                b'{"error":{},"detail":{"code":"workspace_denied","message":"SECRET"}}',
                "workspace_denied",
                None,
                "--workspace-id",
            ),
            (
                "v2_workspace_denied",
                b'{"error":{"code":"workspace_denied","message":"SECRET"}}',
                "workspace_denied",
                None,
                "--workspace-id",
            ),
            (
                "detail_workspace_denied",
                b'{"detail":{"code":"workspace_denied","message":"SECRET"}}',
                "workspace_denied",
                None,
                "--workspace-id",
            ),
            (
                "v2_role_denied",
                b'{"error":{"code":"role_denied","message":"SECRET"}}',
                "role_denied",
                None,
                "team role",
            ),
            (
                "detail_role_denied",
                b'{"detail":{"code":"role_denied","message":"SECRET"}}',
                "role_denied",
                None,
                "team role",
            ),
            (
                "unknown_api_code_never_echoed",
                b'{"error":{"code":"SECRET_CUSTOM_CODE","message":"SECRET"}}',
                "permission_denied",
                None,
                "cannot manage this workspace or connector",
            ),
        ]
        for label, body, expected_code, expected_scope, expected_phrase in cases:
            with self.subTest(case=label):
                server, origin, _recorded = start_header_server(lambda *_args, b=body: (403, "application/json", b))
                self.addCleanup(server.server_close)
                self.addCleanup(server.shutdown)
                with self.assertRaises(APIError) as caught:
                    request(origin, "tok-fixture", "GET", "/identity")
                rendered = safe_error(caught.exception)
                self.assertEqual(rendered["error"], expected_code)
                self.assertIn(expected_phrase, rendered["message"])
                if expected_scope is not None:
                    self.assertEqual(rendered.get("required_scope"), expected_scope)
                else:
                    self.assertNotIn("required_scope", rendered)
                self.assertNotIn("SECRET", json.dumps(rendered))
                with self.assertRaises(APIError) as remote_caught:
                    remote_request(origin, "tok-fixture", "GET", "/v2/connectors")
                remote_msg = remote_safe_message(remote_caught.exception)
                self.assertNotIn("SECRET", remote_msg)
                if expected_scope is not None:
                    self.assertIn(expected_scope, remote_msg)
                elif expected_code == "workspace_denied":
                    self.assertIn("workspace", remote_msg)
                elif expected_code == "role_denied":
                    self.assertIn("team role", remote_msg)

        # Unauthenticated 403s (including device_auth) are treated as blocked even when carrying a known API code.
        for label, content_type, body in [
            ("network_json", "application/json", b'{"error":{"code":"workspace_denied","message":"SECRET"}}'),
            ("device_text", "text/plain", b"error code: 1010 SECRET"),
            ("device_json", "application/json", b'{"error":{"code":"workspace_denied","message":"SECRET"}}'),
        ]:
            with self.subTest(unauthenticated=label):
                server, origin, _recorded = start_header_server(
                    lambda *_args, ct=content_type, b=body: (403, ct, b)
                )
                self.addCleanup(server.server_close)
                self.addCleanup(server.shutdown)
                with self.assertRaises(APIError) as caught:
                    if label.startswith("device_"):
                        provider_request(origin + "/api/v2/control/auth/device")
                    else:
                        request(origin, None, "GET", "/connectors/capabilities?usage_ids=true")
                self.assertFalse(caught.exception.authenticated)
                rendered = safe_error(caught.exception)
                self.assertEqual(rendered["error"], "request_blocked")
                self.assertEqual(rendered["http_status"], 403)
                self.assertNotIn("SECRET", json.dumps(rendered))

    def test_remote_request_non_json_403_maps_to_blocked_not_credential_rejected(self):
        server, origin, recorded = start_header_server(
            lambda *_args: (403, "text/plain", b"error code: 1010 SECRET-EDGE")
        )
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with self.assertRaises(APIError) as caught:
            remote_request(origin, "tok-fixture", "GET", "/v2/connectors")
        self.assertEqual(recorded[0][2].get("User-Agent"), USER_AGENT)
        self.assertFalse(caught.exception.is_api_permission_denial())
        message = remote_safe_message(caught.exception)
        self.assertIn("blocked before it reached AgentRun", message)
        self.assertIn("403", message)
        self.assertNotIn("SECRET", message)


if __name__ == "__main__":
    unittest.main()
