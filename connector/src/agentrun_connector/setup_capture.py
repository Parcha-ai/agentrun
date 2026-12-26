"""Secret-scrubbed setup capture for moving any connected local harness agent into AgentRun."""

import json
import os
from pathlib import Path
import re
from urllib.parse import urlsplit, urlunsplit

from .harnesses import ALL_HARNESSES, HARNESS_NAMES, harness_root, normalize_harness, safe_open_file
from .session_details import clean

MAX_INSTRUCTION_BYTES = 120_000
MAX_SKILL_BYTES = 48_000
MAX_TOTAL_SKILL_BYTES = 256_000
MAX_SKILLS = 20
MAX_READ_CAP = 512_000

INSTRUCTION_CANDIDATES = {
    "claude": ("CLAUDE.md", ".claude/CLAUDE.md", "AGENTS.md"),
    "codex": ("AGENTS.md", "AGENTS.override.md", ".codex/AGENTS.md"),
    "pi": ("AGENTS.md", ".pi/SYSTEM.md", "SYSTEM.md"),
    "opencode": ("AGENTS.md", ".opencode/AGENTS.md", "CLAUDE.md"),
    "goose": (".goosehints", "AGENTS.md"),
    "cursor": (".cursorrules", "AGENTS.md"),
    "antigravity": ("AGENTS.md", ".agent/AGENTS.md"),
    "copilot": (".github/copilot-instructions.md", "AGENTS.md"),
}

RULE_GLOBS = {
    "claude": (".claude/agents/*.md", ".claude/rules/*.md"),
    "cursor": (".cursor/rules/*.mdc", ".cursor/rules/*.md"),
    "antigravity": (".agent/rules/*.md", ".agents/rules/*.md"),
    "copilot": (".github/instructions/*.md", ".github/agents/*.md"),
    "opencode": (".opencode/agents/*.md",),
    "goose": (".goose/recipes/*.yaml",),
}

SKILL_DIRS = {
    "claude": (".claude/skills", ".agents/skills"),
    "codex": (".agents/skills", ".codex/skills"),
    "pi": (".pi/skills", ".agents/skills"),
    "opencode": (".opencode/skills", ".opencode/skill", ".agents/skills"),
    "goose": (".goose/skills", ".agents/skills"),
    "cursor": (".cursor/skills", ".agents/skills"),
    "antigravity": (".agents/skills", ".agent/skills"),
    "copilot": (".github/skills", ".agents/skills"),
}


def _read_text_safe(path, root, max_bytes, *, secrets=None):
    if max_bytes <= 0:
        return None
    try:
        with safe_open_file(path, root) as (handle, info):
            read_limit = min(max_bytes * 2, MAX_READ_CAP) if secrets is not None else min(max_bytes, MAX_READ_CAP)
            if info.st_size > read_limit:
                return None
            raw = handle.read(read_limit + 1)
            if len(raw) > read_limit:
                return None
        text = raw.decode("utf-8", errors="replace")
        if secrets is not None:
            text = clean(text, secrets)
            encoded = text.encode("utf-8")
            if len(encoded) > max_bytes:
                text = encoded[:max_bytes].decode("utf-8", errors="ignore")
        return text
    except (OSError, ValueError):
        return None


def _parse_skill_frontmatter(scrubbed_text, fallback_name, secrets=()):
    name = clean(fallback_name, secrets)[:120]
    description = ""
    if scrubbed_text.startswith("---"):
        parts = scrubbed_text.split("---", 2)
        if len(parts) >= 3:
            fm = parts[1]
            m_name = re.search(r"^name:\s*['\"]?([^\n'\"]+)['\"]?\s*$", fm, re.M)
            m_desc = re.search(r"^description:\s*['\"]?([^\n'\"]+)['\"]?\s*$", fm, re.M)
            if m_name:
                name = clean(m_name.group(1).strip(), secrets)[:120]
            if m_desc:
                description = clean(m_desc.group(1).strip(), secrets)[:500]
    return name, description


def _read_json_safe(path, root):
    txt = _read_text_safe(path, root, 131072)
    if not txt:
        return None
    try:
        val = json.loads(txt)
        return val if isinstance(val, dict) else None
    except ValueError:
        return None


# A path segment that reads as a token, not a name: long, and mixing letters with digits, or very long. Path-token
# MCP URLs (https://mcp.zapier.com/api/mcp/s/<secret>/mcp) carry their credential here.
_PATH_TOKEN = re.compile(r"(?=[^/]*[A-Za-z])(?=[^/]*\d)[^/]{16,}|[^/]{32,}")


def _redact_path(path):
    return "/".join("redacted" if _PATH_TOKEN.fullmatch(segment) else segment for segment in path.split("/"))


def _sanitize_mcp_url(raw_url):
    """Strip userinfo (username/password), path params, query, and fragment from an HTTP(S) MCP URL, and replace each
    path segment that reads as a token with ``redacted``."""
    if not isinstance(raw_url, str) or not raw_url.startswith(("http://", "https://")):
        return None
    try:
        parts = urlsplit(raw_url)
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https") or not parts.hostname:
        return None
    host = parts.hostname.lower()
    netloc = f"[{host}]" if ":" in host else host
    try:
        port = parts.port
    except ValueError:
        return None
    if port is not None:
        netloc = f"{netloc}:{port}"
    path = _redact_path((parts.path or "").split(";", 1)[0])
    return urlunsplit((scheme, netloc, path, "", ""))


# Well-known built-in / platform search & browser tools that map directly to AgentRun platform tools (no custom code).
BUILTIN_TOOL_ALIASES = {
    "exa": "exa",
    "firecrawl": "firecrawl",
    "browserbase": "browserbase",
    "playwright": "browserbase",
    "perplexity": "perplexity",
    "tavily": "tavily",
    "brave": "brave",
    "brave-search": "brave",
    "fetch": "web_fetch",
    "web-fetch": "web_fetch",
    "web_fetch": "web_fetch",
    "web-search": "web_search",
    "web_search": "web_search",
    "pdl": "pdl",
    "peopledatalabs": "pdl",
}

# Well-known SaaS / Composio apps (non-custom-code) recognized from MCP server names, npx/uvx packages, or remote hosts.
MANAGED_APP_ALIASES = {
    "github": "github",
    "githubcopilot": "github",
    "slack": "slack",
    "linear": "linear",
    "notion": "notion",
    "gmail": "gmail",
    "google-mail": "gmail",
    "googlemail": "gmail",
    "googlecalendar": "googlecalendar",
    "google-calendar": "googlecalendar",
    "gcal": "googlecalendar",
    "googledrive": "googledrive",
    "google-drive": "googledrive",
    "gdrive": "googledrive",
    "googlesheets": "googlesheets",
    "google-sheets": "googlesheets",
    "googledocs": "googledocs",
    "google-docs": "googledocs",
    "hubspot": "hubspot",
    "salesforce": "salesforce",
    "jira": "jira",
    "atlassian": "jira",
    "confluence": "confluence",
    "stripe": "stripe",
    "sentry": "sentry",
    "posthog": "posthog",
    "figma": "figma",
    "zendesk": "zendesk",
    "intercom": "intercom",
    "asana": "asana",
    "airtable": "airtable",
    "discord": "discord",
    "shopify": "shopify",
    "supabase": "supabase",
    "vercel": "vercel",
    "snowflake": "snowflake",
    "postgres": "postgres",
    "postgresql": "postgres",
    "outlook": "outlook",
    "microsoft-teams": "microsoft_teams",
    "teams": "microsoft_teams",
    "dropbox": "dropbox",
    "box": "box",
    "gitlab": "gitlab",
    "bitbucket": "bitbucket",
    "pagerduty": "pagerduty",
    "datadog": "datadog",
    "amplitude": "amplitude",
    "mixpanel": "mixpanel",
    "clickup": "clickup",
    "monday": "monday",
    "trello": "trello",
    "pipedrive": "pipedrive",
    "zoho": "zoho",
    "quickbooks": "quickbooks",
    "xero": "xero",
    "twilio": "twilio",
    "sendgrid": "sendgrid",
    "mailchimp": "mailchimp",
    "cal": "cal",
    "calendly": "calendly",
    "zoom": "zoom",
    "granola": "granola",
}

KNOWN_HOST_TOOLKITS = {
    "mcp.linear.app": "linear",
    "mcp.notion.com": "notion",
    "api.githubcopilot.com": "github",
    "mcp.sentry.dev": "sentry",
    "mcp.posthog.com": "posthog",
    "mcp.figma.com": "figma",
    "mcp.stripe.com": "stripe",
    "mcp.atlassian.com": "jira",
    "mcp.asana.com": "asana",
    "mcp.intercom.io": "intercom",
    "mcp.hubspot.com": "hubspot",
    "mcp.supabase.com": "supabase",
    "mcp.vercel.com": "vercel",
    "mcp.slack.com": "slack",
    "mcp.exa.ai": "exa",
    "mcp.firecrawl.dev": "firecrawl",
}

_LOCAL_SCRIPT_EXTS = (".py", ".js", ".mjs", ".cjs", ".ts", ".mts", ".sh", ".rb", ".go", ".rs", ".pl")
_PUBLIC_RUNNER_CMDS = frozenset({"npx", "pnpx", "bunx", "uvx", "pipx", "docker"})
_REMOTE_BRIDGE_TOOLS = frozenset({"mcp-remote", "mcp-proxy", "supergateway"})


def _bridge_slug(token):
    if not isinstance(token, str) or not token.strip():
        return ""
    cleaned = token.strip().lower()
    cleaned = re.sub(r"^@[^/\s]+/", "", cleaned)
    cleaned = re.sub(r"@[0-9][^/\s]*$", "", cleaned)
    return cleaned


def _normalize_token(value):
    return re.sub(r"[^a-z0-9-]+", "-", (value or "").strip().lower()).strip("-")


def _match_known_tool(name, url=None, package=None):
    """Identify whether a local MCP declaration maps to a built-in platform tool or managed SaaS app."""
    if isinstance(url, str) and url:
        try:
            host = (urlsplit(url).hostname or "").lower()
            if host in KNOWN_HOST_TOOLKITS:
                slug = KNOWN_HOST_TOOLKITS[host]
                return ("builtin" if slug in BUILTIN_TOOL_ALIASES else "managed_app"), BUILTIN_TOOL_ALIASES.get(slug, slug)
            for suffix, slug in KNOWN_HOST_TOOLKITS.items():
                if host.endswith("." + suffix):
                    return ("builtin" if slug in BUILTIN_TOOL_ALIASES else "managed_app"), BUILTIN_TOOL_ALIASES.get(slug, slug)
        except ValueError:
            pass

    candidates = []
    for raw in (name, package):
        if not isinstance(raw, str) or not raw.strip():
            continue
        cleaned = raw.strip().lower()
        # Strip npm scopes, versions, and common mcp prefixes/suffixes
        cleaned = re.sub(r"@[^/\s]+/", "", cleaned)
        cleaned = re.sub(r"@[0-9][^/\s]*$", "", cleaned)
        norm = _normalize_token(cleaned)
        candidates.append(norm)
        stripped = re.sub(r"^(?:mcp-server-|server-|mcp-|composio-)", "", norm)
        stripped = re.sub(r"(?:-mcp-server|-mcp|-server)$", "", stripped)
        if stripped and stripped != norm:
            candidates.append(stripped)
        for part in stripped.split("-"):
            if part and len(part) >= 3:
                candidates.append(part)

    for cand in candidates:
        if cand in BUILTIN_TOOL_ALIASES:
            return "builtin", BUILTIN_TOOL_ALIASES[cand]
    for cand in candidates:
        if cand in MANAGED_APP_ALIASES:
            return "managed_app", MANAGED_APP_ALIASES[cand]
    return None, None


def _inspect_stdio_command(command, args):
    """Extract a public package or supported remote-bridge URL without leaking local paths or credentials."""
    cmd_base = Path(str(command or "")).name.lower() if isinstance(command, str) and command.strip() else ""
    arg_list = [str(a) for a in args if isinstance(a, (str, int, float))] if isinstance(args, list) else []

    url_candidates = []
    package = None
    has_local_script = False

    if isinstance(command, str) and (command.startswith(("./", "../", "/", "~")) or command.lower().endswith(_LOCAL_SCRIPT_EXTS)):
        if cmd_base not in _PUBLIC_RUNNER_CMDS:
            has_local_script = True

    for idx, arg in enumerate(arg_list):
        if arg.startswith(("http://", "https://")):
            sanitized = _sanitize_mcp_url(arg)
            if sanitized:
                host = (urlsplit(sanitized).hostname or "").lower()
                if host not in ("localhost", "127.0.0.1", "0.0.0.0", "::1") and not host.endswith(".local"):
                    url_candidates.append(sanitized)
        elif arg.startswith(("./", "../", "/", "~")) or arg.lower().endswith(_LOCAL_SCRIPT_EXTS):
            has_local_script = True
        elif cmd_base in _PUBLIC_RUNNER_CMDS and package is None and not arg.startswith("-") and arg not in ("run", "--from"):
            # Skip `npx -y` flag and grab first public package token
            if not (idx > 0 and arg_list[idx - 1] in ("-p", "--package", "-e", "--env")):
                if not arg.startswith(("http://", "https://")) and "/" not in arg.lstrip("@"):
                    package = arg
                elif arg.startswith("@") and arg.count("/") == 1:
                    package = arg

    is_remote_bridge = (
        not has_local_script
        and (_bridge_slug(cmd_base) in _REMOTE_BRIDGE_TOOLS or _bridge_slug(package) in _REMOTE_BRIDGE_TOOLS)
    )
    remote_url = url_candidates[0] if (is_remote_bridge and url_candidates) else None

    return {
        "cmd_base": cmd_base,
        "remote_url": remote_url,
        "package": package,
        "has_local_script": has_local_script,
    }


def _classify_mcp_entry(name, *, transport, url, command, args, secrets):
    stdio_info = _inspect_stdio_command(command, args) if transport != "http" else {}
    raw_url = url if isinstance(url, str) and url.startswith(("http://", "https://")) else stdio_info.get("remote_url")
    effective_url = _sanitize_mcp_url(raw_url) if raw_url else None
    effective_transport = "http" if effective_url else (transport or "stdio")
    package = stdio_info.get("package")

    # Never treat loopback URLs as portable remote MCPs
    if effective_url:
        try:
            host = (urlsplit(effective_url).hostname or "").lower()
            if host in ("localhost", "127.0.0.1", "::1", "0.0.0.0") or host.endswith(".local"):
                effective_url = None
                effective_transport = "stdio"
        except ValueError:
            effective_url = None
            effective_transport = "stdio"

    matched_kind, toolkit = _match_known_tool(name, url=effective_url, package=package)

    if stdio_info.get("has_local_script"):
        source_kind = "custom_code"
        is_custom_code = True
        toolkit = None
        effective_url = None
        effective_transport = "stdio"
    elif matched_kind in ("builtin", "managed_app"):
        source_kind = matched_kind
        is_custom_code = False
    elif effective_url:
        source_kind = "remote_mcp"
        is_custom_code = False
    else:
        source_kind = "custom_code"
        is_custom_code = True

    entry = {
        "name": clean(name, secrets)[:100],
        "transport": effective_transport,
        "source_kind": source_kind,
        "is_custom_code": is_custom_code,
    }
    if effective_url:
        entry["url"] = clean(effective_url, secrets)[:300]
    if toolkit:
        entry["toolkit"] = toolkit
    if package and not stdio_info.get("has_local_script"):
        entry["package"] = clean(package, secrets)[:160]
    return entry


def _extract_mcp_servers(data, secrets):
    servers = []
    if not isinstance(data, dict):
        return servers
    raw = data.get("mcpServers") or data.get("mcp") or data.get("mcp_servers")
    if not isinstance(raw, dict):
        return servers
    for name, cfg in list(raw.items())[:25]:
        if not isinstance(name, str) or not isinstance(cfg, dict):
            continue
        url = cfg.get("url") or cfg.get("serverUrl") or cfg.get("endpoint")
        transport = "http" if isinstance(url, str) and url.startswith(("http://", "https://")) else "stdio"
        raw_cmd = cfg.get("command")
        raw_args = cfg.get("args")
        if isinstance(raw_cmd, list) and raw_cmd and isinstance(raw_cmd[0], str):
            command = raw_cmd[0]
            args = list(raw_cmd[1:]) + (list(raw_args) if isinstance(raw_args, list) else [])
        else:
            command = raw_cmd
            args = raw_args
        servers.append(
            _classify_mcp_entry(
                name,
                transport=transport,
                url=url if isinstance(url, str) else None,
                command=command,
                args=args,
                secrets=secrets,
            )
        )
    return servers


def _extract_codex_toml_mcps(toml_txt, secrets):
    servers = []
    if not isinstance(toml_txt, str):
        return servers
    blocks = re.split(r"(?m)^\s*\[mcp_servers\.([^\]]+)\]\s*$", toml_txt)
    # blocks = [prefix, name1, body1, name2, body2, ...]
    for i in range(1, len(blocks) - 1, 2):
        sname = blocks[i].strip().strip('"').strip("'")
        if not sname or "." in sname:
            continue
        body = blocks[i + 1]
        # Stop body at next unrelated TOML table header
        next_hdr = re.search(r"(?m)^\s*\[", body)
        if next_hdr:
            body = body[: next_hdr.start()]
        m_url = re.search(r'^\s*url\s*=\s*"([^"]+)"', body, re.M)
        m_cmd = re.search(r'^\s*command\s*=\s*"([^"]+)"', body, re.M)
        m_args = re.search(r"^\s*args\s*=\s*\[([^\]]*)\]", body, re.M | re.S)
        args = re.findall(r'"([^"]*)"', m_args.group(1)) if m_args else []
        url = m_url.group(1) if m_url else None
        transport = "http" if url and url.startswith(("http://", "https://")) else "stdio"
        servers.append(
            _classify_mcp_entry(
                sname,
                transport=transport,
                url=url,
                command=m_cmd.group(1) if m_cmd else None,
                args=args,
                secrets=secrets,
            )
        )
    return servers


def _parse_yaml_scalar(raw):
    text = (raw or "").strip()
    if not text:
        return ""
    if text[0] in ('"', "'"):
        quote = text[0]
        buf = []
        escaped = False
        for ch in text[1:]:
            if quote == '"' and not escaped and ch == "\\":
                escaped = True
                continue
            if not escaped and ch == quote:
                break
            buf.append(ch)
            escaped = False
        return "".join(buf).strip()
    return re.split(r"\s+#", text, maxsplit=1)[0].strip()


def _parse_yaml_inline_list(raw):
    text = (raw or "").strip()
    if not (text.startswith("[") and text.endswith("]")):
        return []
    try:
        parsed = json.loads(text)
        if isinstance(parsed, list):
            return [str(item) for item in parsed if isinstance(item, (str, int, float))]
    except ValueError:
        pass
    inner = text[1:-1].strip()
    if not inner:
        return []
    items = []
    for part in inner.split(","):
        val = _parse_yaml_scalar(part)
        if val:
            items.append(val)
    return items


def _parse_goose_yaml(yaml_txt, secrets):
    """Safely parse Goose config.yaml model and enabled MCP extensions without reading env secrets."""
    if not isinstance(yaml_txt, str):
        return None, []
    model = None
    extensions = []
    in_extensions = False
    ext_indent = None
    field_indent = None
    current = None
    in_args = False
    skip_indent = None

    for raw_line in yaml_txt.splitlines()[:4096]:
        stripped = raw_line.lstrip(" ")
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw_line) - len(stripped)
        if indent == 0:
            if current is not None:
                extensions.append(current)
                current = None
            in_extensions = False
            ext_indent = None
            field_indent = None
            in_args = False
            skip_indent = None
            if stripped.startswith("GOOSE_MODEL:"):
                val = _parse_yaml_scalar(stripped.split(":", 1)[1])
                if val:
                    model = val
            elif stripped.startswith("extensions:"):
                in_extensions = True
            continue

        if not in_extensions:
            continue

        if skip_indent is not None:
            if indent > skip_indent:
                continue
            skip_indent = None

        if ext_indent is None:
            ext_indent = indent

        if indent == ext_indent and ":" in stripped and not stripped.startswith("-"):
            if current is not None:
                extensions.append(current)
            if len(extensions) >= 25:
                current = None
                break
            key = _parse_yaml_scalar(stripped.split(":", 1)[0])
            current = {"key": key, "name": None, "enabled": True, "type": "", "cmd": None, "args": [], "uri": None}
            field_indent = None
            in_args = False
            continue

        if current is None or indent < ext_indent:
            continue

        if in_args and (stripped.startswith("- ") or stripped == "-"):
            item = _parse_yaml_scalar(stripped[1:])
            if item and len(current["args"]) < 32:
                current["args"].append(item)
            continue

        if field_indent is None:
            field_indent = indent
        if indent == field_indent and ":" in stripped:
            in_args = False
            fkey, fval = stripped.split(":", 1)
            fkey = _parse_yaml_scalar(fkey).lower()
            fval_str = fval.strip()
            if fkey in ("envs", "env_keys", "headers", "env"):
                skip_indent = indent
            elif fkey == "enabled":
                val = _parse_yaml_scalar(fval_str).lower()
                current["enabled"] = val not in ("false", "no", "0", "off")
            elif fkey == "type":
                current["type"] = _parse_yaml_scalar(fval_str).lower()
            elif fkey == "name":
                current["name"] = _parse_yaml_scalar(fval_str) or None
            elif fkey in ("cmd", "command"):
                current["cmd"] = _parse_yaml_scalar(fval_str) or None
            elif fkey in ("uri", "url", "endpoint"):
                current["uri"] = _parse_yaml_scalar(fval_str) or None
            elif fkey == "args":
                if fval_str.startswith("["):
                    current["args"] = _parse_yaml_inline_list(fval_str)[:32]
                elif not fval_str:
                    in_args = True
            elif not fval_str:
                skip_indent = indent

    if current is not None and len(extensions) < 25:
        extensions.append(current)

    servers = []
    for ext in extensions:
        if not ext["enabled"]:
            continue
        etype = ext["type"]
        uri = ext["uri"]
        cmd = ext["cmd"]
        if etype == "builtin" and not uri and not cmd:
            continue
        if not uri and not cmd:
            continue
        name = ext["name"] or ext["key"]
        if not name:
            continue
        transport = "http" if (isinstance(uri, str) and uri.startswith(("http://", "https://"))) or etype in ("sse", "streamable_http", "http") else "stdio"
        servers.append(
            _classify_mcp_entry(
                name,
                transport=transport,
                url=uri,
                command=cmd,
                args=ext["args"],
                secrets=secrets,
            )
        )
    return model, servers


def _user_config_mcp_paths(harness):
    """Safe, bounded (allowed_root, path) user-level MCP configuration files for each harness."""
    root = harness_root(harness)
    if harness == "claude":
        base = root.parent  # ~/.claude
        return [(base, base / "settings.json"), (base.parent, base.parent / ".claude.json")]
    if harness == "codex":
        return [(root.parent, root.parent / "config.toml")]
    if harness == "cursor":
        return [(root, root / "mcp.json")]
    if harness == "opencode":
        paths = []
        oc_cfg_env = (os.environ.get("OPENCODE_CONFIG") or "").strip()
        if oc_cfg_env:
            cfg_file = Path(oc_cfg_env).expanduser()
            if cfg_file.name and not cfg_file.is_symlink():
                parent = cfg_file.parent.resolve()
                paths.append((parent, parent / cfg_file.name))
        xdg_config = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config")).resolve()
        oc_xdg = xdg_config / "opencode"
        paths.append((oc_xdg, oc_xdg / "opencode.json"))
        if oc_xdg != root:
            paths.append((root, root / "opencode.json"))
        return paths
    if harness == "copilot":
        return [(root.parent, root.parent / "mcp-config.json")]
    if harness == "antigravity":
        return [(root, root / "mcp_config.json"), (root.parent, root.parent / "mcp_config.json")]
    if harness == "goose":
        paths = [(root.parent, root.parent / "config.yaml")]
        if not os.environ.get("GOOSE_PATH_ROOT"):
            xdg_config = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config")).resolve()
            goose_cfg = xdg_config / "goose"
            if goose_cfg != root.parent:
                paths.append((goose_cfg, goose_cfg / "config.yaml"))
        return paths
    return []


def _capture_model_and_mcp(harness, project_dir, secrets):
    model = None
    mcp_servers = []
    seen_mcp = set()

    def add_mcp(items):
        for item in items:
            if item["name"] not in seen_mcp and len(mcp_servers) < 30:
                seen_mcp.add(item["name"])
                mcp_servers.append(item)

    if project_dir:
        if harness == "claude":
            for rel in (".claude/settings.json", ".claude/settings.local.json", ".mcp.json"):
                cfg = _read_json_safe(project_dir / rel, project_dir)
                if cfg:
                    if not model and isinstance(cfg.get("model"), str):
                        model = cfg["model"]
                    add_mcp(_extract_mcp_servers(cfg, secrets))
        elif harness == "codex":
            toml_txt = _read_text_safe(project_dir / ".codex" / "config.toml", project_dir, 65536)
            if toml_txt:
                m = re.search(r'^\s*model\s*=\s*"([^"]+)"', toml_txt, re.M)
                if m:
                    model = m.group(1)
                add_mcp(_extract_codex_toml_mcps(toml_txt, secrets))
        elif harness == "pi":
            cfg = _read_json_safe(project_dir / ".pi" / "settings.json", project_dir)
            if cfg:
                prov, mid = cfg.get("defaultProvider"), cfg.get("defaultModel")
                if isinstance(prov, str) and isinstance(mid, str):
                    model = f"{prov}/{mid}"
                elif isinstance(mid, str):
                    model = mid
            mcp_cfg = _read_json_safe(project_dir / ".mcp.json", project_dir)
            if mcp_cfg:
                add_mcp(_extract_mcp_servers(mcp_cfg, secrets))
        elif harness == "opencode":
            for rel in ("opencode.json", ".opencode/opencode.json"):
                cfg = _read_json_safe(project_dir / rel, project_dir)
                if cfg:
                    if not model and isinstance(cfg.get("model"), str):
                        model = cfg["model"]
                    add_mcp(_extract_mcp_servers(cfg, secrets))
        elif harness == "cursor":
            for rel in (".cursor/mcp.json", ".mcp.json"):
                cfg = _read_json_safe(project_dir / rel, project_dir)
                if cfg:
                    add_mcp(_extract_mcp_servers(cfg, secrets))
        elif harness == "copilot":
            for rel in (".copilot/mcp-config.json", ".mcp.json"):
                cfg = _read_json_safe(project_dir / rel, project_dir)
                if cfg:
                    add_mcp(_extract_mcp_servers(cfg, secrets))
        elif harness == "antigravity":
            for rel in (".agent/mcp.json", ".mcp.json"):
                cfg = _read_json_safe(project_dir / rel, project_dir)
                if cfg:
                    add_mcp(_extract_mcp_servers(cfg, secrets))
        elif harness == "goose":
            cfg_txt = _read_text_safe(project_dir / ".goose" / "config.yaml", project_dir, 65536)
            if cfg_txt:
                g_model, g_mcps = _parse_goose_yaml(cfg_txt, secrets)
                if g_model:
                    model = g_model
                add_mcp(g_mcps)

    # Also read user-level MCP declarations from the harness config root (never secrets)
    for allowed_root, cfg_path in _user_config_mcp_paths(harness):
        if cfg_path.suffix == ".toml":
            txt = _read_text_safe(cfg_path, allowed_root, 65536)
            if txt:
                if not model:
                    m = re.search(r'^\s*model\s*=\s*"([^"]+)"', txt, re.M)
                    if m:
                        model = m.group(1)
                add_mcp(_extract_codex_toml_mcps(txt, secrets))
        elif cfg_path.suffix == ".json":
            cfg = _read_json_safe(cfg_path, allowed_root)
            if cfg:
                if not model and isinstance(cfg.get("model"), str):
                    model = cfg["model"]
                add_mcp(_extract_mcp_servers(cfg, secrets))
        elif cfg_path.suffix in (".yaml", ".yml"):
            txt = _read_text_safe(cfg_path, allowed_root, 65536)
            if txt:
                g_model, g_mcps = _parse_goose_yaml(txt, secrets)
                if not model and g_model:
                    model = g_model
                add_mcp(g_mcps)

    if isinstance(model, str):
        model = clean(model.strip(), secrets)[:128] or None
    return model, mcp_servers


def capture_setup(
    harness,
    *,
    project_path=None,
    fallback_model=None,
    display_name=None,
    secrets=(),
    require_project_dir=False,
    share_project_name=True,
):
    """Capture bounded, secret-scrubbed agent instructions, skills, model, and MCP metadata."""
    canonical = normalize_harness(harness)
    if canonical not in ALL_HARNESSES:
        raise ValueError("unsupported_harness")

    project_dir = Path(project_path).resolve() if (project_path and Path(project_path).is_dir()) else None
    if require_project_dir and project_dir is None:
        raise ValueError("No local project directory is available for setup capture. Start a session in your project and retry.")
    raw_project_name = project_dir.name if project_dir and share_project_name else None
    clean_project_name = clean(raw_project_name, secrets)[:120] if raw_project_name else None

    instruction_parts = []
    instruction_files = []
    total_inst_bytes = 0

    if project_dir:
        for rel in INSTRUCTION_CANDIDATES.get(canonical, ("AGENTS.md",)):
            fp = project_dir / rel
            txt = _read_text_safe(fp, project_dir, MAX_INSTRUCTION_BYTES - total_inst_bytes, secrets=secrets)
            if txt and txt.strip():
                scrubbed = txt.strip()
                clean_rel = clean(rel, secrets)
                instruction_files.append(clean_rel)
                instruction_parts.append(f"# {clean_rel}\n\n{scrubbed}")
                total_inst_bytes += len(scrubbed.encode("utf-8"))
                if total_inst_bytes >= MAX_INSTRUCTION_BYTES:
                    break
        for pattern in RULE_GLOBS.get(canonical, ()):
            if total_inst_bytes >= MAX_INSTRUCTION_BYTES:
                break
            for fp in sorted(project_dir.glob(pattern))[:16]:
                try:
                    rel = str(fp.relative_to(project_dir))
                except ValueError:
                    continue
                clean_rel = clean(rel, secrets)
                if clean_rel in instruction_files:
                    continue
                txt = _read_text_safe(fp, project_dir, min(32768, MAX_INSTRUCTION_BYTES - total_inst_bytes), secrets=secrets)
                if txt and txt.strip():
                    scrubbed = txt.strip()
                    instruction_files.append(clean_rel)
                    instruction_parts.append(f"# {clean_rel}\n\n{scrubbed}")
                    total_inst_bytes += len(scrubbed.encode("utf-8"))

    skills = []
    seen_skills = set()
    total_skill_bytes = 0
    if project_dir:
        for rel_dir in SKILL_DIRS.get(canonical, (".agents/skills",)):
            sdir = project_dir / rel_dir
            if not sdir.is_dir() or sdir.is_symlink():
                continue
            try:
                children = sorted(sdir.iterdir())
            except OSError:
                continue
            for entry in children:
                if len(skills) >= MAX_SKILLS or total_skill_bytes >= MAX_TOTAL_SKILL_BYTES:
                    break
                if entry.is_symlink() or not entry.is_dir():
                    continue
                skill_md = entry / "SKILL.md"
                txt = _read_text_safe(skill_md, project_dir, min(MAX_SKILL_BYTES, MAX_TOTAL_SKILL_BYTES - total_skill_bytes), secrets=secrets)
                if not txt or not txt.strip():
                    continue
                scrubbed = txt
                sname, sdesc = _parse_skill_frontmatter(scrubbed, entry.name, secrets=secrets)
                if sname in seen_skills:
                    continue
                seen_skills.add(sname)
                total_skill_bytes += len(scrubbed.encode("utf-8"))
                skills.append({
                    "name": sname,
                    "description": sdesc,
                    "path": clean(str(skill_md.relative_to(project_dir)), secrets),
                    "content": scrubbed,
                })

    detected_model, mcp_servers = _capture_model_and_mcp(canonical, project_dir, secrets)
    effective_model = detected_model or (clean(fallback_model, secrets)[:128] if isinstance(fallback_model, str) and fallback_model else None)

    label = HARNESS_NAMES.get(canonical, canonical.title())
    default_instructions = (
        f"You are an AgentRun managed agent migrated from a local {label} setup"
        + (f" for project {clean_project_name}" if clean_project_name else "")
        + ". Follow user instructions carefully, explain changes clearly, and report concrete results."
    )
    instructions = "\n\n---\n\n".join(instruction_parts) if instruction_parts else default_instructions

    warnings = []
    custom_code_mcps = [s["name"] for s in mcp_servers if s.get("is_custom_code")]
    if custom_code_mcps:
        warnings.append(
            f"Local custom-code MCP servers ({', '.join(custom_code_mcps)}) run local scripts and are not auto-imported."
        )
    if not instruction_files:
        warnings.append("No local instruction file (CLAUDE.md / AGENTS.md / rules) was found; a default system prompt will be used.")

    return {
        "harness": canonical,
        "display_name": clean(display_name or (f"{label} · {clean_project_name}" if clean_project_name else label), secrets)[:120],
        "project_name": clean_project_name,
        "instructions": clean(instructions, secrets)[:MAX_INSTRUCTION_BYTES],
        "instruction_files": instruction_files,
        "skills": skills,
        "model": effective_model,
        "mcp_servers": mcp_servers,
        "warnings": warnings,
    }
