"""Execute interactive console replies and new turns on local CLI harnesses."""

import json
import math
import os
import re
from pathlib import Path
import shutil
import signal
import subprocess
import threading
import time

from .harnesses import ALL_HARNESSES, normalize_harness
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
# pin names the tools the harness may offer at all, so a user's allow rule, saved approval or MCP server cannot add one:
# - Claude: plan mode with only Read, Glob and Grep, and no MCP server. Web tools stay out too: a turn that can read
#   files and reach the network can send what it read anywhere.
# - Codex: its read-only sandbox, with web search, every MCP server, every ChatGPT app and every plugin turned off.
#   Codex runs MCP servers outside its sandbox, and a user's per-tool approval would let one write; its sandbox keeps
#   the shell off the network but not its web search tool, which the user may have set to live; disabling plugins also
#   keeps plugin-provided MCP servers out of `codex mcp list` so `-c mcp_servers.<name>.enabled=false` only targets
#   config-defined servers instead of failing config.toml validation with "invalid transport".
# - pi: only its read, grep, find and ls tools, with no extension loaded (an extension runs code when it loads).
# - Copilot: only its view, grep and glob tools, with its built-in MCP servers off and allow-all forced off.
# - Goose: chat mode, with no tools.
# opencode, Cursor and Antigravity have no read-only mode a user's own settings cannot widen, so their remote turns are
# refused unless the user chose own-config.
CLAUDE_UNATTENDED = (
    "--permission-mode", "plan",
    "--tools", "Read,Glob,Grep",
    "--disallowedTools", "Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch",
    "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
)
CODEX_DISABLED_FEATURES = ("--disable", "apps", "--disable", "plugins")
CODEX_UNATTENDED = ("-c", 'sandbox_mode="read-only"', "-c", 'web_search="disabled"', *CODEX_DISABLED_FEATURES)
PI_UNATTENDED = ("--tools", "read,grep,find,ls", "--no-extensions")
COPILOT_UNATTENDED = (
    "--available-tools=view,grep,glob",
    "--deny-tool=shell", "--deny-tool=write", "--deny-tool=memory", "--deny-tool=url",
    "--disable-builtin-mcps",
)
UNATTENDED_ENV = {"goose": {"GOOSE_MODE": "chat"}, "copilot": {"COPILOT_ALLOW_ALL": "false"}}
UNATTENDED_PINNED = frozenset({"claude", "codex", "pi", "copilot", "goose"})
UNPINNED_REFUSAL = (
    "Remote turns on {harness} would run its tools with its own settings, unattended, and AgentRun has no read-only "
    "mode to pin for it. To allow that, reconnect with: agentrun connect --allow-remote-commands --remote-tools own-config"
)
CODEX_MCP_LIST_TIMEOUT = 15
CODEX_MCP_REFUSAL = (
    "Remote turns on codex run read-only with your MCP servers turned off, and AgentRun could not list them ({reason}), "
    "so the turn did not run. To run it with your own settings, reconnect with: agentrun connect "
    "--allow-remote-commands --remote-tools own-config"
)
_CODEX_SERVER_NAME = re.compile(r"[A-Za-z0-9_-]+")


def unattended_env(harness, *, own_permissions=False):
    """Environment additions that pin a harness's unattended mode, for those set by environment (Goose, Copilot)."""
    return {} if own_permissions else dict(UNATTENDED_ENV.get(harness, {}))


class ListingStopped(Exception):
    """The daemon asked the turn to stop while Codex's MCP servers were being listed."""


def codex_mcp_servers(binary, cwd, env, *, timeout=None, halt=None):
    """Names of the MCP servers Codex would start in ``cwd`` (the user's and a trusted project's), from Codex's own
    listing. Raises ValueError with a short reason when the listing fails, times out, does not parse, or names a server
    that cannot be passed back to Codex as a config key; the turn is then refused rather than run with a server on.
    Raises ListingStopped as soon as ``halt()`` is true. The listing holds each server's environment, so none of it is
    kept or reported."""
    timeout = CODEX_MCP_LIST_TIMEOUT if timeout is None else timeout
    deadline = time.monotonic() + timeout
    try:
        process = subprocess.Popen(
            [binary, "mcp", "list", *CODEX_DISABLED_FEATURES, "--json"],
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
        raise ValueError("codex mcp list could not start") from None
    try:
        while True:
            try:
                stdout, _ = process.communicate(timeout=0.05)
                break
            except subprocess.TimeoutExpired:
                if halt is not None and halt():
                    raise ListingStopped() from None
                if time.monotonic() >= deadline:
                    raise ValueError(f"codex mcp list timed out after {int(timeout)}s") from None
    finally:
        _terminate_process(process)
        if process.stdout is not None:
            process.stdout.close()
    if process.returncode != 0:
        raise ValueError(f"codex mcp list exited with status {process.returncode}")
    try:
        rows = json.loads(stdout)
    except ValueError:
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
    harness, binary, prompt, *, native_id=None, usage_path=None, own_permissions=False, codex_mcp_servers=None
):
    """Build (argv, stdin_text) for resuming or starting a session in the given harness. A pinned harness runs in its
    read-only unattended mode unless ``own_permissions`` (the user's own CLI settings) was chosen at connect. A pinned
    Codex turn needs ``codex_mcp_servers``, the names its listing gave, so each of those servers is turned off."""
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
        cmd = [binary, "run", "--output-format", "stream-json"]
        if native_id:
            cmd.extend(["--session-id", native_id, "--resume"])
        cmd.append(f"--text={prompt}")
        return cmd, None
    if harness == "cursor":
        cmd = [binary, "-p", "--output-format", "stream-json"]
        if native_id:
            cmd.extend(["--resume", native_id])
        cmd.extend(["--", prompt])
        return cmd, None
    if harness == "antigravity":
        cmd = [binary, f"--print={prompt}", "--output-format", "stream-json"]
        if native_id:
            cmd.extend(["--conversation", native_id])
        return cmd, None
    if harness == "copilot":
        cmd = [binary]
        if not own_permissions:
            cmd.extend(COPILOT_UNATTENDED)
        if native_id:
            cmd.extend(["--resume", native_id])
        cmd.append(f"--prompt={prompt}")
        return cmd, None
    raise ValueError("unsupported_harness")


_GOOSE_BANNER_SESSION_RE = re.compile(r"\\____\)\s+([A-Za-z0-9_-]+)\s+·")


def _model_from_pair(provider, model_id):
    if isinstance(provider, str) and isinstance(model_id, str) and provider and model_id and "/" not in model_id:
        return f"{provider}/{model_id}"
    if isinstance(model_id, str) and model_id:
        return model_id
    return None


def _parse_stream_output(harness, stdout_text):
    """Extract reply text, session id, model, usage, and any stream error from NDJSON or plain CLI stdout."""
    reply_parts = []
    streamed_idx_by_id = {}
    agy_deltas = []
    final_result = None
    session_id = None
    model = None
    usage = None
    stream_error = None
    parsed_any_json = False

    for raw_line in stdout_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            if harness == "goose" and session_id is None:
                m_sess = _GOOSE_BANNER_SESSION_RE.search(line)
                if m_sess:
                    session_id = m_sess.group(1)
            continue
        if not isinstance(obj, dict):
            continue
        parsed_any_json = True

        # Session ID detection across harness JSON streams (including OpenCode's capital sessionID).
        for key in ("session_id", "sessionId", "sessionID", "thread_id", "conversation_id", "chatId"):
            if isinstance(obj.get(key), str) and obj[key]:
                session_id = obj[key]
        if isinstance(obj.get("part"), dict):
            for key in ("session_id", "sessionId", "sessionID"):
                if isinstance(obj["part"].get(key), str) and obj["part"][key]:
                    session_id = obj["part"][key]
        if isinstance(obj.get("model"), str) and obj["model"]:
            model = obj["model"]
        else:
            paired = _model_from_pair(obj.get("providerID") or obj.get("provider"), obj.get("modelID"))
            if paired:
                model = paired

        # Antigravity stream-json emits NDJSON keyed by "event" (init, step_update, result).
        event_name = obj.get("event")
        if event_name == "result" and isinstance(obj.get("result"), dict):
            res_obj = obj["result"]
            if isinstance(res_obj.get("conversation_id"), str) and res_obj["conversation_id"]:
                session_id = res_obj["conversation_id"]
            if isinstance(res_obj.get("model"), str) and res_obj["model"]:
                model = res_obj["model"]
            if isinstance(res_obj.get("usage"), dict):
                usage = dict(res_obj["usage"])
            res_status = res_obj.get("status")
            if isinstance(res_status, str) and res_status.upper() in ("ERROR", "FAILED", "CANCELLED", "CANCELED"):
                err_val = res_obj.get("error") or res_obj.get("message")
                stream_error = str(err_val).strip() if err_val else f"{harness} turn {res_status.lower()}"
                final_result = None
                agy_deltas.clear()
            else:
                for rkey in ("response", "result", "text"):
                    if isinstance(res_obj.get(rkey), str) and res_obj[rkey].strip():
                        final_result = res_obj[rkey].rstrip("\r\n")
                        stream_error = None
                        break
            continue
        if event_name == "step_update" and isinstance(obj.get("step_update"), dict):
            su = obj["step_update"]
            if isinstance(su.get("conversation_id"), str) and su["conversation_id"]:
                session_id = su["conversation_id"]
            if su.get("step_type") == "agent_response" and isinstance(su.get("text_delta"), str):
                agy_deltas.append(su["text_delta"])
            if isinstance(su.get("usage"), dict):
                usage = dict(su["usage"])
            continue

        etype = obj.get("type")
        if etype == "session" and isinstance(obj.get("id"), str) and obj["id"]:
            session_id = obj["id"]
        if etype == "result":
            if isinstance(obj.get("result"), str) and obj["result"].strip():
                final_result = obj["result"]
                stream_error = None
            elif isinstance(obj.get("text"), str) and obj["text"].strip():
                final_result = obj["text"]
                stream_error = None
            if isinstance(obj.get("usage"), dict):
                usage = dict(obj["usage"])
            if isinstance(obj.get("total_cost_usd"), (int, float)) and not isinstance(obj["total_cost_usd"], bool):
                usage = dict(usage or {})
                usage["cost_usd"] = round(float(obj["total_cost_usd"]), 8)
        elif etype in ("assistant", "message_end") and isinstance(obj.get("message"), dict):
            msg = obj["message"]
            if etype == "message_end" and msg.get("role") != "assistant":
                continue
            paired = _model_from_pair(msg.get("provider"), msg.get("model"))
            if paired:
                model = paired
            if etype == "message_end" and msg.get("stopReason") in ("error", "aborted"):
                err_msg = msg.get("errorMessage")
                stream_error = err_msg.strip() if isinstance(err_msg, str) and err_msg.strip() else f"{harness} turn {msg.get('stopReason')}"
                continue
            added_text = False
            content = msg.get("content")
            if isinstance(content, str) and content.strip():
                reply_parts.append(content)
                added_text = True
            elif isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str) and block["text"].strip():
                        reply_parts.append(block["text"])
                        added_text = True
            if added_text:
                stream_error = None
            if isinstance(msg.get("usage"), dict):
                raw_usage = dict(msg["usage"])
                cost_obj = raw_usage.get("cost")
                if isinstance(cost_obj, dict) and isinstance(cost_obj.get("total"), (int, float)) and not isinstance(cost_obj.get("total"), bool):
                    raw_usage["cost_usd"] = round(float(cost_obj["total"]), 8)
                usage = raw_usage
        elif etype == "message" and isinstance(obj.get("message"), dict):
            # Goose stream-json emits chunked {"type":"message","message":{"id":...,"role":"assistant","content":[{"type":"text","text":...}]}}.
            msg = obj["message"]
            if msg.get("role") not in (None, "assistant"):
                continue
            meta = msg.get("metadata") if isinstance(msg.get("metadata"), dict) else {}
            inf = meta.get("inference") if isinstance(meta.get("inference"), dict) else {}
            paired = _model_from_pair(
                inf.get("provider") or msg.get("provider"),
                inf.get("requestedModel") or inf.get("model") or msg.get("model"),
            )
            if paired:
                model = paired
            chunks = []
            content = msg.get("content")
            if isinstance(content, str):
                chunks.append(content)
            elif isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                        chunks.append(block["text"])
            chunk_text = "".join(chunks)
            if chunk_text:
                mid = msg.get("id")
                if isinstance(mid, str) and mid:
                    if mid in streamed_idx_by_id:
                        reply_parts[streamed_idx_by_id[mid]] += chunk_text
                    else:
                        streamed_idx_by_id[mid] = len(reply_parts)
                        reply_parts.append(chunk_text)
                else:
                    reply_parts.append(chunk_text)
                if chunk_text.strip():
                    stream_error = None
        elif etype == "complete":
            comp_usage = {}
            for ukey in (
                "input_tokens", "output_tokens", "total_tokens",
                "cache_read_input_tokens", "cache_write_input_tokens",
                "cache_read_tokens", "cache_write_tokens",
            ):
                val = obj.get(ukey)
                if isinstance(val, (int, float)) and not isinstance(val, bool):
                    comp_usage[ukey] = int(val) if isinstance(val, int) or float(val).is_integer() else val
            if comp_usage:
                usage = comp_usage
        elif etype == "item.completed" and isinstance(obj.get("item"), dict):
            item = obj["item"]
            if item.get("type") in ("agent_message", "message") and isinstance(item.get("text"), str):
                reply_parts.append(item["text"])
                if item["text"].strip():
                    stream_error = None
        elif etype == "turn.completed" and isinstance(obj.get("usage"), dict):
            usage = dict(obj["usage"])
        elif etype in ("text", "message", "assistant_message", "assistant.message", "PLANNER_RESPONSE"):
            part = (
                obj["part"] if isinstance(obj.get("part"), dict)
                else obj["data"] if isinstance(obj.get("data"), dict)
                else obj
            )
            for tkey in ("text", "content", "response"):
                if isinstance(part.get(tkey), str) and part[tkey].strip():
                    reply_parts.append(part[tkey])
                    stream_error = None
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
        elif etype == "error":
            err_obj = obj.get("error")
            if isinstance(err_obj, str) and err_obj.strip():
                stream_error = err_obj.strip()
            elif isinstance(err_obj, dict):
                err_data = err_obj.get("data") if isinstance(err_obj.get("data"), dict) else {}
                msg_text = err_data.get("message") or err_obj.get("message") or err_obj.get("name")
                if isinstance(msg_text, str) and msg_text.strip():
                    stream_error = msg_text.strip()
            elif isinstance(obj.get("message"), str) and obj["message"].strip():
                stream_error = obj["message"].strip()

    if final_result is not None:
        reply_text = final_result
    elif any(p.strip() for p in reply_parts):
        reply_text = "\n\n".join(p.rstrip("\r\n") for p in reply_parts if p.strip())
    elif "".join(agy_deltas).strip():
        reply_text = "".join(agy_deltas).rstrip("\r\n")
    elif not parsed_any_json:
        reply_text = stdout_text.strip()
    else:
        reply_text = ""

    parsed_result = {
        "reply_text": reply_text,
        "native_session_id": session_id,
        "model": model,
        "usage": _with_valid_cost(usage),
    }
    if stream_error:
        parsed_result["error"] = stream_error
    return parsed_result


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
    env = {**os.environ, **unattended_env(canonical, own_permissions=own_permissions)}
    run_timeout = float(timeout or os.environ.get("AGENTRUN_REPLY_TIMEOUT_SECONDS", DEFAULT_REPLY_TIMEOUT))
    started = time.monotonic()
    deadline = started + run_timeout
    cancelled_result = {"status": "failed", "error": f"{canonical} reply cancelled by daemon stop.", "cancelled": True}
    mcp_servers = None
    if canonical == "codex" and not own_permissions:
        # Listed inside the turn's own time and stop checks: a slow listing neither outlives the turn nor holds up a stop.
        def halt():
            return (stopping is not None and stopping()) or (on_tick is not None and on_tick() is True)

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
    try:
        argv, stdin_text = _build_command(
            canonical, binary, prompt, native_id=native_id, usage_path=usage_path, own_permissions=own_permissions,
            codex_mcp_servers=mcp_servers,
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
    if process.returncode != 0:
        err_raw = (stderr or parsed.get("error") or stdout or f"{canonical} exited with status {process.returncode}").strip()
        err_clean, _ = clipped(clean(err_raw, secrets)[:2000])
        return {
            "status": "failed",
            "error": err_clean,
            "reply_text": reply_text,
            "native_session_id": parsed["native_session_id"] or native_id,
            "model": parsed["model"],
            "elapsed_ms": elapsed_ms,
        }
    if parsed.get("error"):
        err_clean, _ = clipped(clean(parsed["error"], secrets)[:2000])
        return {
            "status": "failed",
            "error": err_clean,
            "reply_text": reply_text,
            "native_session_id": parsed["native_session_id"] or native_id,
            "model": parsed["model"],
            "elapsed_ms": elapsed_ms,
        }
    return {
        "status": "completed",
        "reply_text": reply_text,
        "native_session_id": parsed["native_session_id"] or native_id,
        "model": parsed["model"],
        "usage": parsed["usage"],
        "elapsed_ms": elapsed_ms,
    }
