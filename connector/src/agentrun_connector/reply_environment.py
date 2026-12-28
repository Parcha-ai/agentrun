"""Local environment policy shared by remote CLI probes and turns."""

from ipaddress import ip_address
import os
import re
from urllib.parse import urlsplit


RUNTIME = {
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "USERPROFILE", "SYSTEMROOT", "SystemRoot",
    "WINDIR", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH",
    "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_COLLATE", "LC_MESSAGES", "LC_MONETARY",
    "LC_NUMERIC", "LC_TIME", "LC_ADDRESS", "LC_IDENTIFICATION", "LC_MEASUREMENT", "LC_NAME",
    "LC_PAPER", "LC_TELEPHONE", "TZ", "TERM", "COLORTERM", "NO_COLOR", "TMPDIR", "TMP", "TEMP",
    "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
    "XDG_CONFIG_DIRS", "XDG_DATA_DIRS", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
    "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
}
PROXIES = {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"}
CONFIG = {
    "claude": {"CLAUDE_CONFIG_DIR"},
    "codex": {"CODEX_HOME"},
    "pi": {"PI_CODING_AGENT_DIR"},
    "opencode": {"OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_DATA_DIR", "OPENCODE_DB"},
    "goose": {"GOOSE_PATH_ROOT"},
    "cursor": {"CURSOR_CONFIG_DIR"},
    "antigravity": {"AGY_DATA_DIR"},
    "copilot": {"COPILOT_HOME", "GH_CONFIG_DIR"},
}


def valid_name(name):
    return isinstance(name, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) is not None


def reply_environment(harness, pass_env, *, own_permissions):
    names = RUNTIME | PROXIES | CONFIG[harness] | {name for name in pass_env if valid_name(name)}
    if own_permissions:
        names.add("SSH_AUTH_SOCK")
    else:
        names.discard("SSH_AUTH_SOCK")
    return {name: os.environ[name] for name in names if name in os.environ}


SECRET_NAME = re.compile(r"token|password|passwd|secret|api.?key|access.?key|private.?key|authorization", re.I)
_CLOUD_SETTINGS = {
    "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "AWS_PROFILE", "AWS_DEFAULT_PROFILE",
    "AWS_REGION", "AWS_DEFAULT_REGION", "CLOUD_ML_REGION",
}
_SCALAR = re.compile(r"[+-]?(?:\d+|\d*\.\d+)|true|false|on|off|yes|no", re.I)


def _proxy_host(entry):
    host = entry.strip()
    if not host or host.startswith((".", "*")) or "/" in host:
        return None
    # NO_PROXY may include a port, a bracketed IPv6 address or a bare IPv6 literal.
    if host.startswith("[") or host.count(":") == 1:
        host = host.split("]", 1)[0][1:] if host.startswith("[") else host.split(":", 1)[0]
    host = host.rstrip(".")
    if not host or host.lower() == "localhost":
        return None
    try:
        if ip_address(host).is_loopback:
            return None
    except ValueError:
        pass  # DNS name
    if ":" in host:
        return re.compile(r"(?<![\w.:])" + re.escape(host) + r"(?![\w:]|\.\w)", re.I)
    return re.compile(r"(?<![\w.-])" + re.escape(host) + r"(?![\w-]|\.[\w-])", re.I)


def private_values(pass_env, secrets=()):
    """Redact complete values before matching individual proxy hosts."""
    values = set(secrets)
    hosts = set()
    for name in pass_env:
        if not valid_name(name) or name in _CLOUD_SETTINGS or name in PROXIES:
            continue
        value = os.environ.get(name)
        # Keep arbitrary opt-ins private, but a short switch like 1 or on is normal output too.
        if value and (SECRET_NAME.search(name) or len(value) >= 6 or not _SCALAR.fullmatch(value)):
            values.add(value)
    for name in PROXIES:
        value = os.environ.get(name)
        if not value or value == "*":
            continue
        if name.lower() == "no_proxy":
            hosts.update(value.split(","))
            continue
        try:
            proxy = urlsplit(value if "://" in value else "//" + value)
            if proxy.hostname:
                hosts.add(proxy.hostname)
            if proxy.username or proxy.password or proxy.path.strip("/") or proxy.query:
                values.add(value)
            if proxy.username:
                # A proxy login can be a single letter in an ordinary word.
                values.add(re.compile(r"(?<!\w)" + re.escape(proxy.username) + r"(?!\w)"))
            if proxy.password:
                values.add(proxy.password)
        except ValueError:
            values.add(value)
    values.update(pattern for host in hosts if (pattern := _proxy_host(host)))
    return tuple(sorted(values, key=lambda value: 0 if isinstance(value, re.Pattern) else len(value), reverse=True))


_MULTI_PROVIDER = ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
                   "OPENROUTER_API_KEY", "AZURE_OPENAI_API_KEY", "MISTRAL_API_KEY", "GROQ_API_KEY", "XAI_API_KEY")
_SIGN_IN_KEYS = {
    "claude": ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"),
    "codex": ("OPENAI_API_KEY", "CODEX_API_KEY"),
    "pi": _MULTI_PROVIDER + ("ANTHROPIC_OAUTH_TOKEN",),
    "opencode": _MULTI_PROVIDER + ("OPENCODE_API_KEY",),
    "goose": _MULTI_PROVIDER,
    "cursor": ("CURSOR_API_KEY",),
    "antigravity": ("GEMINI_API_KEY", "GOOGLE_API_KEY"),
    "copilot": ("COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"),
}
_SIGN_IN_ERROR = re.compile(
    r"\b(?:not (?:logged|signed) in|unauthenticated|unauthorized|auth(?:entication)? (?:failed|required)|"
    r"(?:please |must |need to )(?:log[ -]?in|sign[ -]?in)|(?:log[ -]?in|sign[ -]?in) (?:failed|required)|"
    r"(?:missing|invalid|no) api[ _-]?key|"
    r"api[ _-]?key (?:is )?(?:missing|required|not (?:set|found|provided))|"
    r"(?:missing|no) (?:auth )?credentials)\b", re.I,
)


def sign_in_hint(harness, diagnostic, env):
    # Discovery only knows about sessions. A saved login may live in an OS credential store.
    omitted = [name for name in _SIGN_IN_KEYS[harness] if name not in env and os.environ.get(name)]
    if not omitted or not _SIGN_IN_ERROR.search(diagnostic):
        return ""
    options = "".join(
        f"\n{name} is set locally. To share it, append --pass-env {name} to your usual connect command."
        for name in omitted
    )
    return options + " Keep your origin, selections, tool mode and existing --pass-env flags."
