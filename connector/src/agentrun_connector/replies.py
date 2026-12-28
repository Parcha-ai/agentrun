"""Execute interactive console replies and new turns on local CLI harnesses."""

import json
import math
import os
import re
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import threading
import time

from .harnesses import ALL_HARNESSES, normalize_harness
from .reply_environment import private_values, reply_environment, sign_in_hint
from .session_details import clean, clipped

DEFAULT_REPLY_TIMEOUT = 180
MAX_CAPTURE_CHARS = 2 * 1024 * 1024

HARNESS_BINARIES = {
    "claude": ("claude",),
    "codex": ("codex",),
    "pi": ("pi",),
    "opencode": ("opencode",),
    "goose": ("goose",),
    "cursor": ("cursor-agent", "cursor"),
    "antigravity": ("agy",),
    "copilot": ("copilot",),
}


def resolve_binary(harness):
    canonical = normalize_harness(harness)
    if canonical not in ALL_HARNESSES:
        return None
    env_override = os.environ.get(f"AGENTRUN_HARNESS_BIN_{canonical.upper()}")
    if env_override:
        p = Path(env_override)
        if p.is_file() and os.access(p, os.X_OK):
            return str(p)
        found = shutil.which(env_override)
        if found:
            return found
    for name in HARNESS_BINARIES.get(canonical, ()):
        found = shutil.which(name)
        if found:
            return found
    return None


def _validate_native_id(native_id):
    if native_id is None:
        return None
    if (
        not isinstance(native_id, str)
        or not native_id
        or native_id.startswith("-")
        or len(native_id) > 512
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in native_id)
    ):
        raise ValueError("invalid_native_id")
    return native_id


# What a remote turn may do when nobody is watching it, unless the user connected with --remote-tools own-config. Each
# pin names the tools the harness may offer at all and disables hooks and MCP servers, so a user's allow rule, saved
# approval, hook, plugin, or MCP server cannot widen a read-only turn:
# - Claude: restricted and safe mode with empty setting sources, plan mode with only Read, Glob, and Grep, and no MCP
#   server. No user, project, or local settings, hooks, or plugins load, file tools stay inside the session's project
#   directory, and web tools stay off. Verified against `claude --help`; turns fail closed if any flag is unsupported.
# - Codex: its read-only sandbox, with web search, every MCP server, and every ChatGPT app turned off. Codex runs MCP
#   servers outside its sandbox, and a user's per-tool approval would let one write; its sandbox keeps the shell off the
#   network but not its web search tool, which the user may have set to live.
# - pi: only its read, grep, find, and ls tools, with no extension loaded (an extension runs code when it loads).
# - Copilot: only its view, grep, and glob tools, with built-in MCP servers off, temp-dir access off, every listed
#   user/workspace/plugin MCP server disabled via --disable-mcp-server, automatic plugin discovery off, child process
#   spawning off, resume auto-cd off, and allow-all forced off. Verified against `copilot --help` and
#   `copilot mcp list --json`; turns fail closed if flags are missing, MCP listing fails, or any user or repository hook
#   is configured (or unreadable).
# - Goose: chat mode with no tools and --no-profile so default profile extensions do not load. Verified against
#   `goose run --help`; turns fail closed if --no-profile is unsupported.
# opencode, Cursor, and Antigravity have no read-only mode a user's own settings cannot widen, so their remote turns are
# refused unless the user chose own-config.
CLAUDE_UNATTENDED = (
    "--restricted",
    "--safe-mode",
    "--setting-sources", "",
    "--permission-mode", "plan",
    "--tools", "Read,Glob,Grep",
    "--disallowedTools", "Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch",
    "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
)
CLAUDE_REQUIRED_FLAGS = (
    "--restricted",
    "--safe-mode",
    "--setting-sources",
    "--permission-mode",
    "--tools",
    "--disallowedTools",
    "--strict-mcp-config",
    "--mcp-config",
)
CODEX_UNATTENDED = ("-c", 'sandbox_mode="read-only"', "-c", 'web_search="disabled"', "--disable", "apps")
PI_UNATTENDED = ("--tools", "read,grep,find,ls", "--no-extensions")
COPILOT_UNATTENDED = (
    "--available-tools=view,grep,glob",
    "--deny-tool=shell", "--deny-tool=write", "--deny-tool=memory", "--deny-tool=url",
    "--disable-builtin-mcps",
    "--disallow-temp-dir",
)
COPILOT_REQUIRED_FLAGS = (
    "--available-tools",
    "--deny-tool",
    "--disable-builtin-mcps",
    "--disable-mcp-server",
    "--disallow-temp-dir",
)
COPILOT_REQUIRED_ENV_VARS = (
    "COPILOT_ALLOW_PROCESS_SPAWN",
    "COPILOT_PLUGIN_DIR_ONLY",
    "COPILOT_DISABLE_RESUME_AUTO_CD",
)
GOOSE_UNATTENDED = ("--no-profile",)
GOOSE_REQUIRED_FLAGS = ("--no-profile",)
UNATTENDED_ENV = {
    "goose": {"GOOSE_MODE": "chat"},
    "copilot": {
        "COPILOT_ALLOW_ALL": "false",
        "COPILOT_ALLOW_PROCESS_SPAWN": "false",
        "COPILOT_PLUGIN_DIR_ONLY": "true",
        "COPILOT_DISABLE_RESUME_AUTO_CD": "true",
        "COPILOT_ASSISTED_APPROVAL": "false",
        "GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS": "false",
    },
}
UNATTENDED_PINNED = frozenset({"claude", "codex", "pi", "copilot", "goose"})
UNPINNED_REFUSAL = (
    "Remote turns on {harness} would run its tools with its own settings, unattended, and AgentRun has no read-only "
    "mode to pin for it. To allow that, reconnect with: agentrun connect --allow-remote-commands --remote-tools own-config"
)
CODEX_MCP_LIST_TIMEOUT = 15
CLI_PROBE_TIMEOUT = 15
_MAX_HOOK_FILE_BYTES = 2 * 1024 * 1024
CODEX_MCP_REFUSAL = (
    "Remote turns on codex run read-only with your MCP servers turned off, and AgentRun could not list them ({reason}), "
    "so the turn did not run. To run it with your own settings, reconnect with: agentrun connect "
    "--allow-remote-commands --remote-tools own-config"
)
CLAUDE_ISOLATION_REFUSAL = (
    "Remote turns on claude run read-only without settings, hooks, or MCP servers and stay inside the project "
    "directory, and AgentRun could not verify that support on the installed CLI ({reason}), so the turn did not run. "
    "Upgrade Claude Code, or reconnect with: agentrun connect --allow-remote-commands --remote-tools own-config"
)
COPILOT_ISOLATION_REFUSAL = (
    "Remote turns on copilot run read-only without hooks or MCP servers, and AgentRun could not isolate this "
    "environment ({reason}), so the turn did not run. Upgrade Copilot CLI or disable configured hooks, or reconnect "
    "with: agentrun connect --allow-remote-commands --remote-tools own-config"
)
GOOSE_ISOLATION_REFUSAL = (
    "Remote turns on goose run read-only without default profile extensions, and AgentRun could not verify "
    "--no-profile support on the installed CLI ({reason}), so the turn did not run. Upgrade Goose, or reconnect with: "
    "agentrun connect --allow-remote-commands --remote-tools own-config"
)
_CODEX_SERVER_NAME = re.compile(r"[A-Za-z0-9_-]+")


def unattended_env(harness, *, own_permissions=False):
    """Environment additions that pin a harness's unattended mode, for those set by environment (Goose, Copilot)."""
    return {} if own_permissions else dict(UNATTENDED_ENV.get(harness, {}))


class ListingStopped(Exception):
    """The daemon asked the turn to stop while a pre-turn isolation check was running."""


def _run_probe(argv, cwd, env, *, label, timeout=None, halt=None):
    """Run a bounded read-only CLI probe (help or MCP listing) and return stdout. Stderr is discarded so credentials
    in CLI diagnostics never enter error messages. Raises ListingStopped if ``halt()`` becomes true, or ValueError on
    launch failure, timeout, or non-zero exit."""
    timeout = CLI_PROBE_TIMEOUT if timeout is None else timeout
    deadline = time.monotonic() + timeout
    try:
        process = subprocess.Popen(
            argv,
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="replace",
            start_new_session=True,
        )
    except OSError:
        raise ValueError(f"{label} could not start") from None
    try:
        while True:
            try:
                stdout, _ = process.communicate(timeout=0.05)
                break
            except subprocess.TimeoutExpired:
                if halt is not None and halt():
                    raise ListingStopped() from None
                if time.monotonic() >= deadline:
                    raise ValueError(f"{label} timed out after {int(timeout)}s") from None
    finally:
        _terminate_process(process)
        if process.stdout is not None:
            process.stdout.close()
    if process.returncode != 0:
        raise ValueError(f"{label} exited with status {process.returncode}")
    return stdout


def _verify_cli_flags(binary, probe_args, required_flags, cwd, env, *, label, timeout=None, halt=None):
    """Confirm that the installed CLI advertises every required isolation flag or variable in its help output."""
    stdout = _run_probe([binary, *probe_args], cwd, env, label=label, timeout=timeout, halt=halt)
    missing = [
        flag for flag in required_flags
        if not re.search(r"(?:^|[\s,`])" + re.escape(flag) + r"(?:[\s,=<`:]|$)", stdout, re.MULTILINE)
    ]
    if missing:
        raise ValueError(f"{label} does not support {', '.join(missing)}")


def _strip_jsonc(text):
    """Strip // and /* */ comments and trailing commas outside JSON strings so JSONC config files parse safely."""
    if text.startswith("\ufeff"):
        text = text[1:]
    out = []
    i = 0
    n = len(text)
    in_str = False
    while i < n:
        ch = text[i]
        if in_str:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
        elif ch == "/" and i + 1 < n and text[i + 1] == "/":
            i += 2
            while i < n and text[i] not in ("\n", "\r", "\u2028", "\u2029"):
                i += 1
            if i < n and text[i] in ("\u2028", "\u2029"):
                out.append("\n")
                i += 1
        elif ch == "/" and i + 1 < n and text[i + 1] == "*":
            end = text.find("*/", i + 2)
            if end == -1:
                raise ValueError("unterminated comment in JSONC config")
            i = end + 2
        else:
            out.append(ch)
            i += 1
    no_comments = "".join(out)
    cleaned = []
    i = 0
    n = len(no_comments)
    in_str = False
    while i < n:
        ch = no_comments[i]
        if in_str:
            cleaned.append(ch)
            if ch == "\\" and i + 1 < n:
                cleaned.append(no_comments[i + 1])
                i += 2
                continue
            if ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            cleaned.append(ch)
            i += 1
        elif ch == ",":
            j = i + 1
            while j < n and no_comments[j] in " \t\r\n":
                j += 1
            if j < n and no_comments[j] in "]}":
                i += 1
                continue
            cleaned.append(ch)
            i += 1
        else:
            cleaned.append(ch)
            i += 1
    return "".join(cleaned)


def _read_jsonc_file(path, *, label):
    """Read and parse a bounded JSON/JSONC file without blocking on non-regular files. Fails closed on read, size, or
    parse errors."""
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        raise ValueError(f"{label} could not be read") from None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > _MAX_HOOK_FILE_BYTES:
            raise ValueError(f"{label} is not a readable regular file")
        with os.fdopen(fd, "rb") as handle:
            fd = None
            raw_bytes = handle.read(_MAX_HOOK_FILE_BYTES + 1)
    except OSError:
        raise ValueError(f"{label} could not be read") from None
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
    if len(raw_bytes) > _MAX_HOOK_FILE_BYTES:
        raise ValueError(f"{label} is not a readable regular file")
    try:
        raw = raw_bytes.decode("utf-8")
    except UnicodeError:
        raise ValueError(f"{label} could not be read") from None
    try:
        parsed = json.loads(_strip_jsonc(raw))
    except (ValueError, RecursionError):
        raise ValueError(f"{label} could not be parsed") from None
    if not isinstance(parsed, dict):
        raise ValueError(f"{label} is not a JSON object")
    return parsed


def _has_hooks_config(data):
    """Return True if a parsed Copilot/Claude hook or settings object defines any hook."""
    if not isinstance(data, dict):
        return True
    hooks = data.get("hooks")
    if hooks is None:
        return False
    if isinstance(hooks, dict):
        return any(bool(v) for v in hooks.values())
    return bool(hooks)


def _copilot_repo_dirs(cwd):
    """Directories from ``cwd`` up to the enclosing Git root (inclusive), or ``[cwd]`` outside Git."""
    current = Path(cwd).resolve()
    dirs = [current]
    probe = current
    while True:
        if (probe / ".git").exists():
            return dirs
        parent = probe.parent
        if parent == probe:
            break
        probe = parent
        dirs.append(probe)
    return [current]


def _resolve_copilot_path(raw, cwd):
    path = Path(raw).expanduser()
    if not path.is_absolute():
        return Path(cwd).resolve() / path
    return path


def _copilot_user_homes(cwd, env):
    """User Copilot configuration directories checked by Copilot CLI."""
    copilot_home = (env.get("COPILOT_HOME") or "").strip()
    if copilot_home:
        return [_resolve_copilot_path(copilot_home, cwd)]
    home_env = (env.get("HOME") or "").strip()
    base_home = Path(home_env) if home_env else Path.home()
    roots = [base_home / ".copilot"]
    xdg_cfg = (env.get("XDG_CONFIG_HOME") or "").strip()
    legacy = (_resolve_copilot_path(xdg_cfg, cwd) if xdg_cfg else base_home / ".config") / ".copilot"
    if legacy != roots[0]:
        roots.append(legacy)
    return roots


def _path_exists_fail_closed(path, *, label):
    """Return True if ``path`` exists, False only when absent; fail closed on permission or loop errors."""
    try:
        os.lstat(path)
        return True
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError:
        raise ValueError(f"{label} could not be inspected") from None


def _check_hook_dir(hooks_dir, *, label):
    """Fail closed if ``hooks_dir`` exists and is unreadable or defines any hook."""
    if not _path_exists_fail_closed(hooks_dir, label=label):
        return
    if not hooks_dir.is_dir():
        raise ValueError(f"{label} is not a readable directory")
    try:
        entries = sorted(hooks_dir.iterdir(), key=lambda p: p.name)
    except OSError:
        raise ValueError(f"{label} could not be listed") from None
    for entry in entries:
        if entry.name.lower().endswith(".json"):
            data = _read_jsonc_file(entry, label=label)
            if _has_hooks_config(data):
                raise ValueError(f"{label} are configured")


def _check_settings_hooks(settings_path, *, label):
    """Fail closed if ``settings_path`` exists and is unreadable, unparseable, or defines hooks."""
    if not _path_exists_fail_closed(settings_path, label=label):
        return
    data = _read_jsonc_file(settings_path, label=label)
    if _has_hooks_config(data):
        raise ValueError(f"{label} configure hooks")


def check_copilot_no_hooks(cwd, env):
    """Verify no user or repository hooks can run under Copilot CLI in ``cwd``. Copilot has no CLI flag that
    disables HTTP hooks, so read-only turns refuse to start when any user or repository hook is configured or when a
    hook or settings file cannot be read or parsed."""
    for user_root in _copilot_user_homes(cwd, env):
        _check_hook_dir(user_root / "hooks", label="user Copilot hooks")
        _check_settings_hooks(user_root / "settings.json", label="user Copilot settings")
    for repo_dir in _copilot_repo_dirs(cwd):
        _check_hook_dir(repo_dir / ".github" / "hooks", label="repository Copilot hooks")
        for rel in (
            (".github", "copilot", "settings.json"),
            (".github", "copilot", "settings.local.json"),
            (".claude", "settings.json"),
            (".claude", "settings.local.json"),
        ):
            _check_settings_hooks(repo_dir.joinpath(*rel), label="repository settings")


def _validate_copilot_server_name(name):
    if (
        not isinstance(name, str)
        or not name
        or len(name) > 256
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in name)
    ):
        raise ValueError("invalid_copilot_mcp_server")
    return name


def _copilot_workspace_mcp_names(cwd):
    """Server names declared in workspace .mcp.json or .github/mcp.json files along ``cwd`` to the repo root."""
    names = set()
    for repo_dir in _copilot_repo_dirs(cwd):
        for rel in ((".mcp.json",), (".github", "mcp.json")):
            cfg_path = repo_dir.joinpath(*rel)
            if not _path_exists_fail_closed(cfg_path, label="workspace MCP configuration"):
                continue
            data = _read_jsonc_file(cfg_path, label="workspace MCP configuration")
            servers = data.get("mcpServers")
            if servers is None:
                continue
            if not isinstance(servers, dict):
                raise ValueError("workspace MCP configuration has an invalid mcpServers field")
            for name in servers:
                try:
                    names.add(_validate_copilot_server_name(name))
                except ValueError:
                    raise ValueError(
                        "workspace MCP configuration named a server AgentRun cannot pass back to Copilot"
                    ) from None
    return names


def copilot_mcp_servers(binary, cwd, env, *, timeout=None, halt=None):
    """Names of all MCP servers configured for Copilot (from `copilot mcp list --json` plus any workspace MCP config
    files along ``cwd``). Fails closed when listing fails, times out, does not parse, or contains an unusable server
    name so no user, workspace, or plugin MCP server can load during a read-only turn."""
    stdout = _run_probe(
        [binary, "mcp", "list", "--json"],
        cwd,
        env,
        label="copilot mcp list",
        timeout=timeout,
        halt=halt,
    )
    try:
        data = json.loads(stdout)
    except (ValueError, RecursionError):
        raise ValueError("copilot mcp list did not print JSON") from None
    if not isinstance(data, dict) or not isinstance(data.get("mcpServers"), dict):
        raise ValueError("copilot mcp list did not print an mcpServers object")
    names = set()
    for name in data["mcpServers"]:
        try:
            names.add(_validate_copilot_server_name(name))
        except ValueError:
            raise ValueError("copilot mcp list named a server AgentRun cannot pass back to Copilot") from None
    names.update(_copilot_workspace_mcp_names(cwd))
    return sorted(names)


def codex_mcp_servers(binary, cwd, env, *, timeout=None, halt=None):
    """Names of the MCP servers Codex would start in ``cwd`` (the user's and a trusted project's), from Codex's own
    listing. Raises ValueError with a short reason when the listing fails, times out, does not parse, or names a server
    that cannot be passed back to Codex as a config key; the turn is then refused rather than run with a server on.
    Raises ListingStopped as soon as ``halt()`` is true. The listing holds each server's environment, so none of it is
    kept or reported."""
    stdout = _run_probe(
        [binary, "mcp", "list", "--json"],
        cwd,
        env,
        label="codex mcp list",
        timeout=CODEX_MCP_LIST_TIMEOUT if timeout is None else timeout,
        halt=halt,
    )
    try:
        rows = json.loads(stdout)
    except (ValueError, RecursionError):
        raise ValueError("codex mcp list did not print JSON") from None
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise ValueError("codex mcp list printed something other than a list of servers")
    names = []
    for row in rows:
        name = row.get("name")
        if not isinstance(name, str) or not _CODEX_SERVER_NAME.fullmatch(name):
            raise ValueError("codex mcp list named a server with characters AgentRun cannot pass back to Codex")
        names.append(name)
    return names


def _build_command(
    harness,
    binary,
    prompt,
    *,
    native_id=None,
    usage_path=None,
    own_permissions=False,
    codex_mcp_servers=None,
    copilot_mcp_servers=None,
):
    """Build (argv, stdin_text) for resuming or starting a session in the given harness. A pinned harness runs in its
    read-only unattended mode unless ``own_permissions`` (the user's own CLI settings) was chosen at connect. Pinned
    Codex and Copilot turns require their listed MCP server names so each server is turned off."""
    if not isinstance(prompt, str) or "\x00" in prompt:
        raise ValueError("invalid_prompt")
    native_id = _validate_native_id(native_id)
    if harness == "claude":
        cmd = [binary, "--print", "--output-format", "stream-json", "--verbose"]
        if not own_permissions:
            cmd.extend(CLAUDE_UNATTENDED)
        if native_id:
            cmd.extend(["--resume", native_id])
        return cmd, prompt
    if harness == "codex":
        if own_permissions:
            sandbox = []
        elif codex_mcp_servers is None:
            raise ValueError("codex_mcp_servers_not_listed")
        else:
            sandbox = list(CODEX_UNATTENDED)
            for name in codex_mcp_servers:
                if not isinstance(name, str) or not _CODEX_SERVER_NAME.fullmatch(name):
                    raise ValueError("invalid_codex_mcp_server")
                sandbox.extend(["-c", f"mcp_servers.{name}.enabled=false"])
        if native_id:
            return [binary, "exec", "resume", *sandbox, "--json", "--skip-git-repo-check", native_id, "-"], prompt
        return [binary, "exec", *sandbox, "--json", "--skip-git-repo-check", "--color", "never", "-"], prompt
    if harness == "pi":
        # The prompt goes on stdin: pi before 1.x rejects "--", and text there is never read as a flag.
        cmd = [binary, "-p", "--mode", "json"]
        if not own_permissions:
            cmd.extend(PI_UNATTENDED)
        session_ref = None
        if isinstance(usage_path, str) and usage_path and "\x00" not in usage_path:
            candidate_path = Path(usage_path)
            if candidate_path.is_file() and not str(candidate_path).startswith("-"):
                session_ref = str(candidate_path)
        if session_ref is None:
            session_ref = native_id
        if session_ref:
            cmd.extend(["--session", session_ref])
        return cmd, prompt
    if harness == "opencode":
        cmd = [binary, "run", "--format", "json"]
        if native_id:
            cmd.extend(["--session", native_id])
        cmd.extend(["--", prompt])
        return cmd, None
    if harness == "goose":
        cmd = [binary, "run"]
        if not own_permissions:
            cmd.extend(GOOSE_UNATTENDED)
        if native_id:
            cmd.extend(["--name", native_id, "--resume"])
        cmd.append(f"--text={prompt}")
        return cmd, None
    if harness == "cursor":
        cmd = [binary, "-p", "--output-format", "stream-json"]
        if native_id:
            cmd.extend(["--resume", native_id])
        cmd.extend(["--", prompt])
        return cmd, None
    if harness == "antigravity":
        cmd = [binary, "-p", "--output-format", "stream-json"]
        if native_id:
            cmd.extend(["--conversation", native_id])
        cmd.extend(["--", prompt])
        return cmd, None
    if harness == "copilot":
        cmd = [binary]
        if not own_permissions:
            if copilot_mcp_servers is None:
                raise ValueError("copilot_mcp_servers_not_listed")
            cmd.extend(COPILOT_UNATTENDED)
            for name in copilot_mcp_servers:
                _validate_copilot_server_name(name)
                cmd.append(f"--disable-mcp-server={name}")
        if native_id:
            cmd.extend(["--resume", native_id])
        cmd.append(f"--prompt={prompt}")
        return cmd, None
    raise ValueError("unsupported_harness")


def _parse_stream_output(harness, stdout_text):
    """Extract reply text, session id, model, and usage from NDJSON or plain CLI stdout."""
    reply_parts = []
    final_result = None
    session_id = None
    model = None
    usage = None
    parsed_any_json = False

    for raw_line in stdout_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        parsed_any_json = True

        # Session ID detection across harness JSON streams
        for key in ("session_id", "sessionId", "thread_id", "conversation_id", "chatId"):
            if isinstance(obj.get(key), str) and obj[key]:
                session_id = obj[key]
        if isinstance(obj.get("model"), str) and obj["model"]:
            model = obj["model"]

        etype = obj.get("type")
        if etype == "session" and isinstance(obj.get("id"), str) and obj["id"]:
            session_id = obj["id"]
        if etype == "result":
            if isinstance(obj.get("result"), str) and obj["result"].strip():
                final_result = obj["result"]
            elif isinstance(obj.get("text"), str) and obj["text"].strip():
                final_result = obj["text"]
            if isinstance(obj.get("usage"), dict):
                usage = dict(obj["usage"])
            if isinstance(obj.get("total_cost_usd"), (int, float)) and not isinstance(obj["total_cost_usd"], bool):
                usage = dict(usage or {})
                usage["cost_usd"] = round(float(obj["total_cost_usd"]), 8)
        elif etype in ("assistant", "message_end") and isinstance(obj.get("message"), dict):
            msg = obj["message"]
            if etype == "message_end" and msg.get("role") != "assistant":
                continue
            prov, mid = msg.get("provider"), msg.get("model")
            if isinstance(prov, str) and isinstance(mid, str) and prov and mid and "/" not in mid:
                model = f"{prov}/{mid}"
            elif isinstance(mid, str) and mid:
                model = mid
            content = msg.get("content")
            if isinstance(content, str) and content.strip():
                reply_parts.append(content)
            elif isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str) and block["text"].strip():
                        reply_parts.append(block["text"])
            if isinstance(msg.get("usage"), dict):
                raw_usage = dict(msg["usage"])
                cost_obj = raw_usage.get("cost")
                if isinstance(cost_obj, dict) and isinstance(cost_obj.get("total"), (int, float)) and not isinstance(cost_obj.get("total"), bool):
                    raw_usage["cost_usd"] = round(float(cost_obj["total"]), 8)
                usage = raw_usage
        elif etype == "item.completed" and isinstance(obj.get("item"), dict):
            item = obj["item"]
            if item.get("type") in ("agent_message", "message") and isinstance(item.get("text"), str):
                reply_parts.append(item["text"])
        elif etype == "turn.completed" and isinstance(obj.get("usage"), dict):
            usage = dict(obj["usage"])
        elif etype in ("text", "message", "assistant_message", "PLANNER_RESPONSE"):
            part = obj.get("part") if isinstance(obj.get("part"), dict) else obj
            for tkey in ("text", "content", "response"):
                if isinstance(part.get(tkey), str) and part[tkey].strip():
                    reply_parts.append(part[tkey])
                    break
            if isinstance(obj.get("usage"), dict):
                usage = dict(obj["usage"])
        elif etype == "step_finish" and isinstance(obj.get("part"), dict):
            part = obj["part"]
            if isinstance(part.get("tokens"), dict):
                usage = dict(part["tokens"])
            if isinstance(part.get("cost"), (int, float)) and not isinstance(part["cost"], bool):
                usage = dict(usage or {})
                usage["cost_usd"] = round(float(part["cost"]), 8)

    if final_result is not None:
        reply_text = final_result
    elif reply_parts:
        reply_text = "\n\n".join(p for p in reply_parts if p.strip())
    elif not parsed_any_json:
        reply_text = stdout_text.strip()
    else:
        reply_text = ""

    return {
        "reply_text": reply_text,
        "native_session_id": session_id,
        "model": model,
        "usage": _with_valid_cost(usage),
    }


def _with_valid_cost(usage):
    """``usage`` without a ``cost_usd`` that is not a finite, non-negative number (NaN, infinity, a negative or a
    boolean the CLI printed), so only a real cost is forwarded."""
    if not isinstance(usage, dict) or "cost_usd" not in usage:
        return usage
    cost = usage["cost_usd"]
    if isinstance(cost, bool) or not isinstance(cost, (int, float)) or not math.isfinite(cost) or cost < 0:
        return {key: value for key, value in usage.items() if key != "cost_usd"}
    return usage


def _drain_stream(stream, chunks):
    remaining = MAX_CAPTURE_CHARS
    try:
        while True:
            piece = stream.read(8192)
            if not piece:
                break
            if remaining > 0:
                chunks.append(piece[:remaining])
                remaining -= len(piece[:remaining])
    except (OSError, ValueError):
        pass
    finally:
        try:
            stream.close()
        except OSError:
            pass


def _write_stdin(stream, text):
    try:
        stream.write(text)
        stream.flush()
    except (OSError, ValueError):
        pass
    finally:
        try:
            stream.close()
        except OSError:
            pass


def _terminate_process(process):
    if process is None:
        return
    if process.poll() is None:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except OSError:
            try:
                process.terminate()
            except OSError:
                pass
        grace_deadline = time.monotonic() + 2.0
        while process.poll() is None and time.monotonic() < grace_deadline:
            time.sleep(0.05)
        if process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                try:
                    process.kill()
                except OSError:
                    pass
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def _clean_metadata(value, secrets):
    if isinstance(value, str):
        return clean(value, secrets)
    if isinstance(value, list):
        return [_clean_metadata(item, secrets) for item in value]
    if isinstance(value, dict):
        return {clean(key, secrets): _clean_metadata(item, secrets) for key, item in value.items()}
    return value


def execute_reply(
    harness,
    prompt,
    *,
    native_id=None,
    project_path=None,
    usage_path=None,
    secrets=(),
    timeout=None,
    stopping=None,
    on_tick=None,
    own_permissions=False,
    pass_env=(),
):
    """Run one reply or new prompt on the local CLI harness and return a redacted result dict. Its tools run unattended,
    in the harness's safest mode unless ``own_permissions``."""
    canonical = normalize_harness(harness)
    if canonical not in ALL_HARNESSES:
        return {"status": "failed", "error": f"Unsupported harness: {harness}"}
    if not own_permissions and canonical not in UNATTENDED_PINNED:
        return {"status": "failed", "error": UNPINNED_REFUSAL.format(harness=canonical)}
    binary = resolve_binary(canonical)
    if not binary:
        return {"status": "failed", "error": f"Harness CLI not installed on this machine: {canonical}"}
    if not project_path or not isinstance(project_path, str) or not Path(project_path).is_dir():
        return {"status": "failed", "error": "Working directory is not available on this machine."}
    cwd = project_path
    env = reply_environment(canonical, pass_env, own_permissions=own_permissions)
    env.update(unattended_env(canonical, own_permissions=own_permissions))
    secrets = sorted(set(secrets) | private_values(pass_env), key=len, reverse=True)
    run_timeout = float(timeout or os.environ.get("AGENTRUN_REPLY_TIMEOUT_SECONDS", DEFAULT_REPLY_TIMEOUT))
    started = time.monotonic()
    deadline = started + run_timeout
    cancelled_result = {"status": "failed", "error": f"{canonical} reply cancelled by daemon stop.", "cancelled": True}
    mcp_servers = None
    copilot_servers = None

    def halt():
        return (stopping is not None and stopping()) or (on_tick is not None and on_tick() is True)

    if not own_permissions:
        # Pre-turn probes run inside the turn's own deadline and stop checks so a slow CLI neither outlives the turn
        # nor delays shutdown, and missing isolation support always fails closed before the harness runs.
        if canonical == "claude":
            try:
                _verify_cli_flags(
                    binary,
                    ["--help"],
                    CLAUDE_REQUIRED_FLAGS,
                    cwd,
                    env,
                    label="claude --help",
                    timeout=min(CLI_PROBE_TIMEOUT, max(0.0, deadline - time.monotonic())),
                    halt=halt,
                )
            except ListingStopped:
                return cancelled_result
            except ValueError as exc:
                return {"status": "failed", "error": CLAUDE_ISOLATION_REFUSAL.format(reason=exc)}
            if stopping is not None and stopping():
                return cancelled_result
        elif canonical == "codex":
            try:
                mcp_servers = codex_mcp_servers(
                    binary, cwd, env, timeout=min(CODEX_MCP_LIST_TIMEOUT, max(0.0, deadline - time.monotonic())), halt=halt
                )
            except ListingStopped:
                return cancelled_result
            except ValueError as exc:
                return {"status": "failed", "error": CODEX_MCP_REFUSAL.format(reason=exc)}
            if stopping is not None and stopping():
                return cancelled_result
        elif canonical == "copilot":
            try:
                check_copilot_no_hooks(cwd, env)
                _verify_cli_flags(
                    binary,
                    ["--help"],
                    COPILOT_REQUIRED_FLAGS,
                    cwd,
                    env,
                    label="copilot --help",
                    timeout=min(CLI_PROBE_TIMEOUT, max(0.0, deadline - time.monotonic())),
                    halt=halt,
                )
                if stopping is not None and stopping():
                    return cancelled_result
                _verify_cli_flags(
                    binary,
                    ["help", "environment"],
                    COPILOT_REQUIRED_ENV_VARS,
                    cwd,
                    env,
                    label="copilot help environment",
                    timeout=min(CLI_PROBE_TIMEOUT, max(0.0, deadline - time.monotonic())),
                    halt=halt,
                )
                if stopping is not None and stopping():
                    return cancelled_result
                copilot_servers = copilot_mcp_servers(
                    binary, cwd, env, timeout=min(CLI_PROBE_TIMEOUT, max(0.0, deadline - time.monotonic())), halt=halt
                )
            except ListingStopped:
                return cancelled_result
            except ValueError as exc:
                return {"status": "failed", "error": COPILOT_ISOLATION_REFUSAL.format(reason=exc)}
            if stopping is not None and stopping():
                return cancelled_result
        elif canonical == "goose":
            try:
                _verify_cli_flags(
                    binary,
                    ["run", "--help"],
                    GOOSE_REQUIRED_FLAGS,
                    cwd,
                    env,
                    label="goose run --help",
                    timeout=min(CLI_PROBE_TIMEOUT, max(0.0, deadline - time.monotonic())),
                    halt=halt,
                )
            except ListingStopped:
                return cancelled_result
            except ValueError as exc:
                return {"status": "failed", "error": GOOSE_ISOLATION_REFUSAL.format(reason=exc)}
            if stopping is not None and stopping():
                return cancelled_result
    try:
        argv, stdin_text = _build_command(
            canonical,
            binary,
            prompt,
            native_id=native_id,
            usage_path=usage_path,
            own_permissions=own_permissions,
            codex_mcp_servers=mcp_servers,
            copilot_mcp_servers=copilot_servers,
        )
    except ValueError as exc:
        return {"status": "failed", "error": str(exc)}

    process = None
    out_chunks = []
    err_chunks = []
    threads = []
    cancelled = False
    timed_out = False
    try:
        process = subprocess.Popen(
            argv,
            cwd=cwd,
            stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            start_new_session=True,
            env=env,
        )
        out_thread = threading.Thread(target=_drain_stream, args=(process.stdout, out_chunks), daemon=True)
        err_thread = threading.Thread(target=_drain_stream, args=(process.stderr, err_chunks), daemon=True)
        out_thread.start()
        err_thread.start()
        threads.extend([out_thread, err_thread])
        if stdin_text is not None and process.stdin is not None:
            in_thread = threading.Thread(target=_write_stdin, args=(process.stdin, stdin_text), daemon=True)
            in_thread.start()
            threads.append(in_thread)

        while process.poll() is None:
            if stopping is not None and stopping():
                cancelled = True
                break
            now = time.monotonic()
            if now >= deadline:
                timed_out = True
                break
            if on_tick is not None and on_tick() is True:
                cancelled = True
                break
            time.sleep(min(0.05, max(0.0, deadline - now)))
    except OSError as exc:
        return {"status": "failed", "error": clean(str(exc), secrets)[:500]}
    finally:
        _terminate_process(process)
        for thread in threads:
            thread.join(timeout=1.0)

    if cancelled:
        return cancelled_result
    if timed_out:
        return {"status": "failed", "error": f"{canonical} reply timed out after {int(run_timeout)}s"}

    elapsed_ms = int((time.monotonic() - started) * 1000)
    stdout = "".join(out_chunks)
    stderr = "".join(err_chunks)
    parsed = _parse_stream_output(canonical, stdout)
    reply_text, _ = clipped(clean(parsed["reply_text"] or "", secrets))
    session_id = _clean_metadata(parsed["native_session_id"] or native_id, secrets)
    model = _clean_metadata(parsed["model"], secrets)
    if process.returncode != 0:
        err_raw = (stderr or stdout or f"{canonical} exited with status {process.returncode}").strip()
        hint = sign_in_hint(canonical, stderr + "\n" + stdout, env, own_permissions=own_permissions)
        err_clean, _ = clipped(clean(err_raw, secrets)[:2000 - len(hint)])
        return {
            "status": "failed",
            "error": err_clean + hint,
            "reply_text": reply_text,
            "native_session_id": session_id,
            "model": model,
            "elapsed_ms": elapsed_ms,
        }
    return {
        "status": "completed",
        "reply_text": reply_text,
        "native_session_id": session_id,
        "model": model,
        "usage": _clean_metadata(parsed["usage"], secrets),
        "elapsed_ms": elapsed_ms,
    }
