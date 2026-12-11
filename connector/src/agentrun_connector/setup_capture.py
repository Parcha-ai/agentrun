"""Secret-scrubbed setup capture for moving any connected local harness agent into AgentRun."""

import json
import os
from pathlib import Path
import re
import stat
from urllib.parse import urlparse

from .harnesses import ALL_HARNESSES, HARNESS_NAMES, harness_root, normalize_harness
from .session_details import clean

MAX_INSTRUCTION_BYTES = 120_000
MAX_SKILL_BYTES = 48_000
MAX_TOTAL_SKILL_BYTES = 256_000
MAX_SKILLS = 20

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
    "opencode": (".opencode/skills", ".agents/skills"),
    "goose": (".goose/skills", ".agents/skills"),
    "cursor": (".cursor/skills", ".agents/skills"),
    "antigravity": (".agents/skills", ".agent/skills"),
    "copilot": (".github/skills", ".agents/skills"),
}


def _read_text_safe(path, max_bytes):
    p = Path(path)
    try:
        if p.is_symlink() or not p.is_file():
            return None
        info = p.stat(follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_size > max_bytes * 2:
            return None
        fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            raw = handle.read(max_bytes)
        return raw.decode("utf-8", errors="replace")
    except OSError:
        return None


def _parse_skill_frontmatter(text, fallback_name):
    name = fallback_name
    description = ""
    if text.startswith("---"):
        parts = text.split("---", 2)
        if len(parts) >= 3:
            fm = parts[1]
            m_name = re.search(r"^name:\s*['\"]?([^\n'\"]+)['\"]?\s*$", fm, re.M)
            m_desc = re.search(r"^description:\s*['\"]?([^\n'\"]+)['\"]?\s*$", fm, re.M)
            if m_name:
                name = m_name.group(1).strip()[:120]
            if m_desc:
                description = m_desc.group(1).strip()[:500]
    return name, description


def _read_json_safe(path):
    txt = _read_text_safe(path, 131072)
    if not txt:
        return None
    try:
        val = json.loads(txt)
        return val if isinstance(val, dict) else None
    except ValueError:
        return None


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


def _normalize_token(value):
    return re.sub(r"[^a-z0-9-]+", "-", (value or "").strip().lower()).strip("-")


def _match_known_tool(name, url=None, package=None):
    """Identify whether a local MCP declaration maps to a built-in platform tool or managed SaaS app."""
    if isinstance(url, str) and url:
        try:
            host = (urlparse(url).hostname or "").lower()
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
    """Extract a public package or mcp-remote URL without leaking local paths or credentials."""
    cmd_base = Path(str(command or "")).name.lower() if isinstance(command, str) and command.strip() else ""
    arg_list = [str(a) for a in args if isinstance(a, (str, int, float))] if isinstance(args, list) else []

    # Detect `npx mcp-remote https://...` -> treat as remote HTTP MCP!
    remote_url = None
    package = None
    has_local_script = False

    if isinstance(command, str) and (command.startswith(("./", "../", "/", "~")) or command.lower().endswith(_LOCAL_SCRIPT_EXTS)):
        if cmd_base not in _PUBLIC_RUNNER_CMDS:
            has_local_script = True

    for idx, arg in enumerate(arg_list):
        if arg.startswith(("http://", "https://")) and not any(tok in arg.lower() for tok in ("localhost", "127.0.0.1", "0.0.0.0", "::1")):
            remote_url = arg.split("?", 1)[0]
        elif arg.startswith(("./", "../", "/", "~")) or arg.lower().endswith(_LOCAL_SCRIPT_EXTS):
            has_local_script = True
        elif cmd_base in _PUBLIC_RUNNER_CMDS and package is None and not arg.startswith("-") and arg not in ("run", "--from"):
            # Skip `npx -y` flag and grab first public package token
            if not (idx > 0 and arg_list[idx - 1] in ("-p", "--package", "-e", "--env")):
                if not arg.startswith(("http://", "https://")) and "/" not in arg.lstrip("@"):
                    package = arg
                elif arg.startswith("@") and arg.count("/") == 1:
                    package = arg

    return {
        "cmd_base": cmd_base,
        "remote_url": remote_url,
        "package": package,
        "has_local_script": has_local_script,
    }


def _classify_mcp_entry(name, *, transport, url, command, args, secrets):
    stdio_info = _inspect_stdio_command(command, args) if transport != "http" else {}
    effective_url = url if isinstance(url, str) and url.startswith(("http://", "https://")) else stdio_info.get("remote_url")
    effective_transport = "http" if effective_url else (transport or "stdio")
    package = stdio_info.get("package")

    # Never treat loopback URLs as portable remote MCPs
    if effective_url:
        try:
            host = (urlparse(effective_url).hostname or "").lower()
            if host in ("localhost", "127.0.0.1", "::1", "0.0.0.0") or host.endswith(".local"):
                effective_url = None
                effective_transport = "stdio"
        except ValueError:
            effective_url = None
            effective_transport = "stdio"

    matched_kind, toolkit = _match_known_tool(name, url=effective_url, package=package)

    if stdio_info.get("has_local_script") and not effective_url:
        source_kind = "custom_code"
        is_custom_code = True
        toolkit = None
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
        entry["url"] = clean(effective_url.split("?", 1)[0], secrets)[:300]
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
        servers.append(
            _classify_mcp_entry(
                name,
                transport=transport,
                url=url if isinstance(url, str) else None,
                command=cfg.get("command"),
                args=cfg.get("args"),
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


def _user_config_mcp_paths(harness):
    """Safe, bounded user-level MCP configuration files for each harness."""
    root = harness_root(harness)
    if harness == "claude":
        base = root.parent  # ~/.claude
        return [base / "settings.json", base.parent / ".claude.json"]
    if harness == "codex":
        return [root.parent / "config.toml"]
    if harness == "cursor":
        return [root.parent / "mcp.json"]
    if harness == "opencode":
        return [root / "opencode.json"]
    if harness == "copilot":
        return [root.parent / "mcp-config.json"]
    if harness == "antigravity":
        return [root.parent / "mcp_config.json"]
    if harness == "goose":
        return [root.parent / "config.yaml"]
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
                cfg = _read_json_safe(project_dir / rel)
                if cfg:
                    if not model and isinstance(cfg.get("model"), str):
                        model = cfg["model"]
                    add_mcp(_extract_mcp_servers(cfg, secrets))
        elif harness == "codex":
            toml_txt = _read_text_safe(project_dir / ".codex" / "config.toml", 65536)
            if toml_txt:
                m = re.search(r'^\s*model\s*=\s*"([^"]+)"', toml_txt, re.M)
                if m:
                    model = m.group(1)
                add_mcp(_extract_codex_toml_mcps(toml_txt, secrets))
        elif harness == "pi":
            cfg = _read_json_safe(project_dir / ".pi" / "settings.json")
            if cfg:
                prov, mid = cfg.get("defaultProvider"), cfg.get("defaultModel")
                if isinstance(prov, str) and isinstance(mid, str):
                    model = f"{prov}/{mid}"
                elif isinstance(mid, str):
                    model = mid
            mcp_cfg = _read_json_safe(project_dir / ".mcp.json")
            if mcp_cfg:
                add_mcp(_extract_mcp_servers(mcp_cfg, secrets))
        elif harness == "opencode":
            for rel in ("opencode.json", ".opencode/opencode.json"):
                cfg = _read_json_safe(project_dir / rel)
                if cfg:
                    if not model and isinstance(cfg.get("model"), str):
                        model = cfg["model"]
                    add_mcp(_extract_mcp_servers(cfg, secrets))
        elif harness == "cursor":
            for rel in (".cursor/mcp.json", ".mcp.json"):
                cfg = _read_json_safe(project_dir / rel)
                if cfg:
                    add_mcp(_extract_mcp_servers(cfg, secrets))
        elif harness == "copilot":
            for rel in (".copilot/mcp-config.json", ".mcp.json"):
                cfg = _read_json_safe(project_dir / rel)
                if cfg:
                    add_mcp(_extract_mcp_servers(cfg, secrets))
        elif harness == "antigravity":
            for rel in (".agent/mcp.json", ".mcp.json"):
                cfg = _read_json_safe(project_dir / rel)
                if cfg:
                    add_mcp(_extract_mcp_servers(cfg, secrets))
        elif harness == "goose":
            cfg_txt = _read_text_safe(project_dir / ".goose" / "config.yaml", 65536)
            if cfg_txt:
                m = re.search(r"^\s*GOOSE_MODEL:\s*([^\n#]+)", cfg_txt, re.M)
                if m:
                    model = m.group(1).strip().strip('"').strip("'")

    # Also read user-level MCP declarations from the harness config root (never secrets)
    for cfg_path in _user_config_mcp_paths(harness):
        if cfg_path.suffix == ".toml":
            txt = _read_text_safe(cfg_path, 65536)
            if txt:
                if not model:
                    m = re.search(r'^\s*model\s*=\s*"([^"]+)"', txt, re.M)
                    if m:
                        model = m.group(1)
                add_mcp(_extract_codex_toml_mcps(txt, secrets))
        elif cfg_path.suffix == ".json":
            cfg = _read_json_safe(cfg_path)
            if cfg:
                if not model and isinstance(cfg.get("model"), str):
                    model = cfg["model"]
                add_mcp(_extract_mcp_servers(cfg, secrets))

    if isinstance(model, str):
        model = clean(model.strip(), secrets)[:128] or None
    return model, mcp_servers


def capture_setup(harness, *, project_path=None, fallback_model=None, display_name=None, secrets=()):
    """Capture bounded, secret-scrubbed agent instructions, skills, model, and MCP metadata."""
    canonical = normalize_harness(harness)
    if canonical not in ALL_HARNESSES:
        raise ValueError("unsupported_harness")

    project_dir = Path(project_path).resolve() if (project_path and Path(project_path).is_dir()) else None
    project_name = project_dir.name if project_dir else None

    instruction_parts = []
    instruction_files = []
    total_inst_bytes = 0

    if project_dir:
        for rel in INSTRUCTION_CANDIDATES.get(canonical, ("AGENTS.md",)):
            fp = project_dir / rel
            txt = _read_text_safe(fp, MAX_INSTRUCTION_BYTES - total_inst_bytes)
            if txt and txt.strip():
                scrubbed = clean(txt.strip(), secrets)
                instruction_files.append(rel)
                instruction_parts.append(f"# {rel}\n\n{scrubbed}")
                total_inst_bytes += len(scrubbed.encode("utf-8"))
                if total_inst_bytes >= MAX_INSTRUCTION_BYTES:
                    break
        for pattern in RULE_GLOBS.get(canonical, ()):
            if total_inst_bytes >= MAX_INSTRUCTION_BYTES:
                break
            for fp in sorted(project_dir.glob(pattern))[:16]:
                rel = str(fp.relative_to(project_dir))
                if rel in instruction_files:
                    continue
                txt = _read_text_safe(fp, min(32768, MAX_INSTRUCTION_BYTES - total_inst_bytes))
                if txt and txt.strip():
                    scrubbed = clean(txt.strip(), secrets)
                    instruction_files.append(rel)
                    instruction_parts.append(f"# {rel}\n\n{scrubbed}")
                    total_inst_bytes += len(scrubbed.encode("utf-8"))

    skills = []
    seen_skills = set()
    total_skill_bytes = 0
    if project_dir:
        for rel_dir in SKILL_DIRS.get(canonical, (".agents/skills",)):
            sdir = project_dir / rel_dir
            if not sdir.is_dir() or sdir.is_symlink():
                continue
            for skill_md in sorted(sdir.glob("*/SKILL.md")):
                if len(skills) >= MAX_SKILLS or total_skill_bytes >= MAX_TOTAL_SKILL_BYTES:
                    break
                txt = _read_text_safe(skill_md, min(MAX_SKILL_BYTES, MAX_TOTAL_SKILL_BYTES - total_skill_bytes))
                if not txt or not txt.strip():
                    continue
                scrubbed = clean(txt, secrets)
                sname, sdesc = _parse_skill_frontmatter(scrubbed, skill_md.parent.name)
                if sname in seen_skills:
                    continue
                seen_skills.add(sname)
                total_skill_bytes += len(scrubbed.encode("utf-8"))
                skills.append({
                    "name": sname,
                    "description": sdesc,
                    "path": str(skill_md.relative_to(project_dir)),
                    "content": scrubbed,
                })

    detected_model, mcp_servers = _capture_model_and_mcp(canonical, project_dir, secrets)
    effective_model = detected_model or (clean(fallback_model, secrets)[:128] if isinstance(fallback_model, str) and fallback_model else None)

    label = HARNESS_NAMES.get(canonical, canonical.title())
    default_instructions = (
        f"You are an AgentRun managed agent migrated from a local {label} setup"
        + (f" for project {project_name}" if project_name else "")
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
        "display_name": clean(display_name or (f"{label} · {project_name}" if project_name else label), secrets)[:120],
        "project_name": clean(project_name, secrets)[:120] if project_name else None,
        "instructions": instructions[:MAX_INSTRUCTION_BYTES],
        "instruction_files": instruction_files,
        "skills": skills,
        "model": effective_model,
        "mcp_servers": mcp_servers,
        "warnings": warnings,
    }
