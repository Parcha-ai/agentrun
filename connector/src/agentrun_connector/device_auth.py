"""Device authorization with an in-memory enrollment credential."""

import json
import sys
import time
from http.client import HTTPException
from typing import Annotated
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import build_opener

from pydantic import Field, field_validator

from .network import APIError, Envelope, NoRedirect, http_request


Visible = Annotated[str, Field(min_length=1, max_length=2048, pattern=r"^[\x21-\x7e]+$")]

# Each hosted API has one console where its device sign-in is approved. Other
# origins require an explicit self-hosted opt-in before device sign-in starts.
HOSTED = {
    "https://api.agentrun.ai": "https://console.agentrun.ai",
    "https://api.grep.ai": "https://console.agentrun.ai",
    "https://staging-api.agentrun.ai": "https://staging-console.agentrun.ai",
    "https://staging-api.grep.ai": "https://staging-console.agentrun.ai",
}


class Metadata(Envelope):
    issuer: Visible
    client_id: Visible
    device_authorization_endpoint: Visible
    token_endpoint: Visible
    scope: str = Field(min_length=1, max_length=1024, pattern=r"^[\x20-\x7e]+$")
    resource: Visible
    verification_uri: Visible | None = None


class DeviceGrant(Envelope):
    device_code: str = Field(min_length=1, max_length=8192, pattern=r"^[\x21-\x7e]+$")
    user_code: str = Field(min_length=1, max_length=256, pattern=r"^[\x20-\x7e]+$")
    verification_uri: Visible
    verification_uri_complete: Visible | None = None
    expires_in: int = Field(ge=1, le=3600)
    interval: int = Field(default=5, ge=1, le=300)


class AccessToken(Envelope):
    access_token: str = Field(min_length=1, max_length=8192, pattern=r"^[\x21-\x7e]+$")
    token_type: str
    expires_in: int | None = Field(default=None, ge=1)

    @field_validator("expires_in", mode="before")
    @classmethod
    def present_expiry(cls, value):
        if value is None:
            raise ValueError("device_invalid_response")
        return value


def validated(model, value):
    try:
        return model.model_validate(value).model_dump()
    except ValueError:
        raise ValueError("device_invalid_response") from None


def checked_url(value, api_origin, allow_query=False):
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError:
        raise ValueError("device_invalid_response") from None
    loopback = {"localhost", "127.0.0.1", "::1"}
    if (not parsed.hostname or port == 0 or parsed.username is not None or parsed.password is not None or parsed.fragment
            or (parsed.query and not allow_query) or "\\" in value
            or any(ord(char) <= 32 or ord(char) == 127 for char in value)
            or (parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in loopback
                                                  and urlsplit(api_origin).hostname in loopback))):
        raise ValueError("device_invalid_response")
    return parsed.scheme, parsed.hostname, port or (443 if parsed.scheme == "https" else 80)


def provider_request(url, body=None, timeout=10):
    request = http_request(url, data=None if body is None else urlencode(body).encode(),
                           headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"})
    try:
        with build_opener(NoRedirect).open(request, timeout=timeout) as response:
            try:
                data = response.read(65537)
            except HTTPException:
                # A broken body frame is transient, not invalid token data.
                raise OSError("device_transport_failed") from None
            if len(data) > 65536:
                raise ValueError("device_invalid_response")
            try:
                payload = json.loads(data)
            except ValueError:
                raise ValueError("device_invalid_response") from None
            if isinstance(payload, dict) and payload.get("error"):
                raise APIError(400, payload, authenticated=False)
            return payload
    except HTTPError as error:
        try:
            payload = json.loads(error.read(65536))
        except (ValueError, HTTPException, OSError):
            payload = {}
        try:
            retry_after = max(0, min(300, int(error.headers.get("Retry-After", ""))))
        except ValueError:
            retry_after = None
        raise APIError(error.code, payload if isinstance(payload, dict) else {}, retry_after, authenticated=False) from None
    except OSError:
        raise
    except HTTPException:
        raise ValueError("device_invalid_response") from None


# The scope sets a device login takes: AgentRun's own, or the one servers before the runs:* rename grant.
DEVICE_SCOPES = (
    frozenset({"runs:read", "runs:write"}),
    frozenset({"research:read", "research:write"}),
)


def authorization_error(error):
    code = error.payload.get("error")
    if code == "access_denied":
        raise ValueError("device_authorization_denied") from None
    if code == "expired_token":
        raise ValueError("device_authorization_expired") from None
    if isinstance(code, str) and code in {"unauthorized_client", "invalid_client", "unsupported_grant_type"}:
        raise ValueError("device_authorization_unavailable") from None
    raise error


def authenticate(api_origin, *, if_advertised=False, self_hosted=False):
    try:
        return authorize(api_origin, if_advertised=if_advertised, self_hosted=self_hosted)
    except KeyboardInterrupt:
        raise ValueError("device_authorization_cancelled") from None


def hosted(api_origin):
    """Return the canonical hosted API and its approval console."""
    own = checked_url(api_origin, api_origin)
    return next(((origin, console) for origin, console in HOSTED.items() if checked_url(origin, origin) == own),
                (None, None))


def approval_page(value, api_origin, console, allow_query=False):
    """Validate a device approval page for hosted or self-hosted sign-in."""
    page = checked_url(value, api_origin, allow_query)
    if console is not None and page != checked_url(console, console):
        raise ValueError("device_invalid_response")


def authorize(api_origin, *, if_advertised=False, self_hosted=False):
    canonical, console = hosted(api_origin)
    if console is None and not self_hosted:
        if if_advertised:
            return None
        raise ValueError("device_origin_untrusted")
    try:
        metadata = validated(Metadata, provider_request(api_origin + "/api/v2/control/auth/device"))
        if frozenset(metadata["scope"].split()) not in DEVICE_SCOPES:
            raise ValueError("device_invalid_response")
        own = checked_url(api_origin, api_origin)
        if any(checked_url(metadata[key], api_origin) != own
               for key in ["issuer", "device_authorization_endpoint", "token_endpoint"]):
            raise ValueError("device_invalid_response")
        expected_resource = (canonical or api_origin) + "/api/v2"
        if metadata["resource"] != expected_resource:
            raise ValueError("device_invalid_response")
        if metadata["verification_uri"] is not None:
            approval_page(metadata["verification_uri"], api_origin, console)
    except ValueError:
        raise ValueError("device_invalid_response") from None
    except APIError as error:
        # Only discovery can select the legacy prompt. After a grant starts, its
        # denial, expiry or cancellation must end this attempt.
        refusal = error.payload.get("error", error.payload.get("detail"))
        disabled = error.status == 503 and isinstance(refusal, dict) and refusal.get("code") == "device_authorization_unavailable"
        if if_advertised and (error.status in {404, 405, 501} or disabled):
            return None
        if error.status in {404, 503}:
            raise ValueError("device_authorization_unavailable") from None
        raise
    requested_at = time.monotonic()
    try:
        device = validated(DeviceGrant, provider_request(metadata["device_authorization_endpoint"], {
            "client_id": metadata["client_id"], "scope": metadata["scope"], "audience": metadata["resource"],
        }))
    except APIError as error:
        authorization_error(error)
    approval_page(device["verification_uri"], api_origin, console, allow_query=True)
    if device["verification_uri_complete"] is not None:
        approval_page(device["verification_uri_complete"], api_origin, console, allow_query=True)
    if console is None:
        print("Self-hosted device sign-in: approving sends an API key to " + api_origin
              + ". Approve only if you started this sign-in and trust that origin.", file=sys.stderr, flush=True)
    print(json.dumps({"status": "device_authorization_pending", "verification_uri": metadata["verification_uri"] or device["verification_uri"],
                      "user_code": device["user_code"], "destination": canonical or api_origin,
                      "self_hosted": console is None}), flush=True)
    interval = device.get("interval", 5)
    delay = interval
    deadline = requested_at + device["expires_in"]
    while time.monotonic() < deadline:
        time.sleep(min(delay, max(0, deadline - time.monotonic())))
        if time.monotonic() >= deadline:
            break
        try:
            token = validated(AccessToken, provider_request(metadata["token_endpoint"], {
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code", "device_code": device["device_code"],
                "client_id": metadata["client_id"], "audience": metadata["resource"],
            }, timeout=max(0.001, min(10, deadline - time.monotonic()))))
            if time.monotonic() >= deadline:
                break
            if token["token_type"].lower() != "bearer":
                raise ValueError("device_invalid_response")
            return token["access_token"]
        except APIError as error:
            if error.status == 400 and error.payload.get("error") == "authorization_pending":
                delay = interval
                continue
            if error.status == 400 and error.payload.get("error") == "slow_down":
                interval += 5
                delay = interval
                continue
            if error.status == 429 or error.status >= 500:
                delay = max(interval, min(60, delay * 2), error.retry_after or 0)
                continue
            authorization_error(error)
        except OSError:
            delay = max(interval, min(60, delay * 2))
    raise ValueError("device_authorization_expired")
