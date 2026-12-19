"""Origin-bound HTTP and private enrollment credentials."""

import json
import os
import re
import stat
from http.client import HTTPException
from typing import Annotated, Literal
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from pydantic import BaseModel, ConfigDict, Field

from . import __version__

USER_AGENT = "agentrun-cli/" + __version__
API_SCOPE_PATTERN = re.compile(r"^[a-z][a-z_]{1,23}(?::[a-z][a-z_]{1,23}){1,2}\Z")
Identifier = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,128}$")]
MAX_SELECTIONS = 1000


class Envelope(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)


HarnessLiteral = Literal["claude", "codex", "pi", "opencode", "goose", "cursor", "antigravity", "copilot"]


class Selection(Envelope):
    source_id: Identifier
    harness: HarnessLiteral
    mode: Literal["session", "project", "harness"]
    external_session_id: Identifier | None
    include_future_sessions: bool
    share_session_details: bool = Field(default=False, exclude_if=lambda enabled: not enabled)


class Identity(Envelope):
    workspace_ids: list[Annotated[str, Field(min_length=1, max_length=256)]]
    # The workspace the credential acts in when its caller names none; a destination that names none leaves it None.
    default_workspace_id: Annotated[str, Field(min_length=1, max_length=256)] | None = None


class Capabilities(Envelope):
    version: Literal[1]
    ingestion_modes: list[str]
    supported_harnesses: list[str]
    logs_formats: list[str]
    logs_endpoint_template: str
    selections_revision_header: str
    max_log_records: int = Field(ge=100)
    max_payload_bytes: int = Field(ge=65536)
    privacy: dict
    token_usage: dict | None = None
    session_labels: bool = False
    project_identity: bool = False
    session_details: bool = False
    commands: bool = False
    session_replies: bool = False
    agent_deploy: bool = False
    cli_learning: dict | None = None


class Connector(Envelope):
    ingestion_mode: Literal["polling", "otlp"] | None = None
    id: Identifier
    workspace_id: str
    selections_revision: int = Field(ge=1)
    selections: list[Selection] = Field(max_length=MAX_SELECTIONS)


class Registration(Envelope):
    connector: Connector
    credential: str = Field(min_length=1, max_length=8192, pattern=r"^[^\r\n]+$")
    credential_expires_at: str


class Heartbeat(Envelope):
    usage_scope: Annotated[str, Field(min_length=1, max_length=256)] | None = None
    connector_id: Identifier
    selections_revision: int = Field(ge=1)
    selections: list[Selection] = Field(max_length=MAX_SELECTIONS)
    heartbeat_interval_seconds: int = Field(ge=1, le=3600)
    pending_commands: int = Field(default=0, ge=0)


class LeasedCommand(Envelope):
    command_id: Identifier
    lease_id: Identifier
    kind: Literal["reply", "start_session", "capture_setup"]
    harness: HarnessLiteral
    external_session_id: Identifier | None = None
    project_id: Identifier | None = None
    message: str | None = None


class CommandPollResponse(Envelope):
    commands: list[LeasedCommand] = Field(default_factory=list, max_length=16)


class CommandCompleteResponse(Envelope):
    command_id: Identifier
    status: str


class Acknowledgement(Envelope):
    accepted_event_ids: list[Identifier] = Field(max_length=100)


class InvalidResponse(OSError):
    """A transport response cannot safely change durable local state."""


def response_payload(data, method, route):
    path = urlsplit(route).path
    model = (Capabilities if path == "/connectors/capabilities" else Identity if path == "/identity" else
             Registration if method == "POST" and (path == "/connectors" or path.endswith("/rotate-credential")) else
             Heartbeat if path.endswith("/heartbeat") else
             CommandPollResponse if path.endswith("/commands/poll") else
             CommandCompleteResponse if "/commands/" in path and path.endswith("/complete") else
             Acknowledgement if path.endswith("/events") else Connector)
    try:
        return model.model_validate_json(data).model_dump()
    except ValueError:
        raise InvalidResponse("invalid_response") from None


def has_api_error_body(payload):
    if not isinstance(payload, dict):
        return False
    for key in ("error", "detail"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return True
        if isinstance(value, dict) and value:
            return True
    return False


def api_error_detail(payload):
    if not isinstance(payload, dict):
        return None, None
    error_obj = payload.get("error")
    detail_obj = payload.get("detail")
    refusal = error_obj if isinstance(error_obj, dict) and error_obj else (
        detail_obj if isinstance(detail_obj, dict) and detail_obj else None
    )
    if not isinstance(refusal, dict):
        return None, None
    details = refusal.get("details") if isinstance(refusal.get("details"), dict) else {}
    code = refusal.get("code") if isinstance(refusal.get("code"), str) else None
    if code in (None, "forbidden") and isinstance(details.get("reason"), str):
        code = details.get("reason")
    raw_scope = details.get("required_scope")
    if raw_scope is None:
        raw_scope = refusal.get("required_scope")
    scope = (raw_scope if isinstance(raw_scope, str) and len(raw_scope) <= 64
             and API_SCOPE_PATTERN.fullmatch(raw_scope) else None)
    return code, scope


class APIError(Exception):
    def __init__(self, status, payload, retry_after=None, *, authenticated=False):
        self.status = status
        self.payload = payload
        self.retry_after = retry_after
        self.authenticated = bool(authenticated)
        super().__init__("api_error")

    def is_api_permission_denial(self):
        return self.status == 403 and self.authenticated and has_api_error_body(self.payload)

    def permission_denial_detail(self):
        if not self.is_api_permission_denial():
            return None, None
        return api_error_detail(self.payload)


def origin(value):
    parsed = urlsplit(value or "")
    if (parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in {"", "/"}
            or not parsed.hostname or (parsed.scheme != "https" and not
                                      (parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}))):
        raise ValueError("invalid_origin")
    return f"{parsed.scheme}://{parsed.netloc}".rstrip("/")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def http_request(url, data=None, *, method=None, headers=None):
    sent = {}
    user_agent = None
    for key, value in (headers or {}).items():
        if key.lower() == "user-agent":
            if user_agent is None and isinstance(value, str) and value.strip():
                user_agent = value.strip()
            continue
        sent[key] = value
    sent["User-Agent"] = user_agent or USER_AGENT
    return Request(url, data=data, method=method, headers=sent)


def request(api_origin, credential, method, route, body=None):
    base = origin(api_origin)
    raw = None if body is None else json.dumps(body, separators=(",", ":")).encode()
    headers = {"Content-Type": "application/json"}
    if credential is not None:
        headers["Authorization"] = "Bearer " + credential
    req = http_request(base + "/api/v2/control" + route, data=raw, method=method, headers=headers)
    try:
        with build_opener(NoRedirect).open(req, timeout=10) as response:
            data = response.read(1_000_001)
            if len(data) > 1_000_000:
                raise InvalidResponse("response_limit")
            return response_payload(data, method, route)
    except HTTPError as error:
        try:
            payload = json.loads(error.read(65536))
        except (ValueError, HTTPException, OSError):
            # A broken error body does not erase its known status or retry header.
            payload = {}
        if not isinstance(payload, dict):
            payload = {}
        try:
            retry_after = max(0, min(300, int(error.headers.get("Retry-After", ""))))
        except ValueError:
            retry_after = None
        raise APIError(error.code, payload, retry_after, authenticated=bool(credential)) from None
    except HTTPException:
        # Partial success bodies cannot change consent or acknowledge durable events.
        raise InvalidResponse("invalid_response") from None


def read_credential(file, api_origin):
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd) as handle:
        info = os.fstat(handle.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 65536):
            raise ValueError("unsafe_credential")
        saved = json.load(handle)
    if not isinstance(saved, dict):
        raise ValueError("invalid_credential")
    if origin(saved.get("origin")) != api_origin:
        raise ValueError("credential_origin_mismatch")
    token = saved.get("api_key")
    if not isinstance(token, str) or not token or len(token) > 8192 or "\n" in token or "\r" in token:
        raise ValueError("invalid_credential")
    return token
