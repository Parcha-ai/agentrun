"""Execute interactive console replies and new turns on local CLI harnesses."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import time

from .harnesses import ALL_HARNESSES, normalize_harness
from .session_details import clean, clipped

DEFAULT_REPLY_TIMEOUT = 180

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


def _build_command(harness, binary, prompt, *, native_id=None, usage_path=None):
    """Build (argv, stdin_text) for resuming or starting a session in the given harness."""
    if harness == "claude":
        cmd = [binary, "--print", "--output-format", "stream-json", "--verbose"]
        if native_id:
            cmd.extend(["--resume", native_id])
        return cmd, prompt
    if harness == "codex":
        if native_id:
            return [binary, "exec", "resume", "--json", "--skip-git-repo-check", native_id, "-"], prompt
        return [binary, "exec", "--json", "--skip-git-repo-check", "--color", "never", "-"], prompt
    if harness == "pi":
        cmd = [binary, "-p", "--mode", "json"]
        session_ref = usage_path if (usage_path and Path(usage_path).is_file()) else native_id
        if session_ref:
            cmd.extend(["--session", session_ref])
        cmd.append(prompt)
        return cmd, None
    if harness == "opencode":
        cmd = [binary, "run", "--format", "json"]
        if native_id:
            cmd.extend(["--session", native_id])
        cmd.append(prompt)
        return cmd, None
    if harness == "goose":
        cmd = [binary, "run"]
        if native_id:
            cmd.extend(["--name", native_id, "--resume"])
        cmd.extend(["--text", prompt])
        return cmd, None
    if harness == "cursor":
        cmd = [binary, "-p", "--output-format", "stream-json"]
        if native_id:
            cmd.extend(["--resume", native_id])
        cmd.append(prompt)
        return cmd, None
    if harness == "antigravity":
        cmd = [binary, "-p", "--output-format", "stream-json"]
        if native_id:
            cmd.extend(["--conversation", native_id])
        cmd.append(prompt)
        return cmd, None
    if harness == "copilot":
        cmd = [binary]
        if native_id:
            cmd.extend(["--resume", native_id])
        cmd.extend(["-p", prompt])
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
        if etype == "result":
            if isinstance(obj.get("result"), str) and obj["result"].strip():
                final_result = obj["result"]
            elif isinstance(obj.get("text"), str) and obj["text"].strip():
                final_result = obj["text"]
            if isinstance(obj.get("usage"), dict):
                usage = dict(obj["usage"])
            if isinstance(obj.get("total_cost_usd"), (int, float)):
                usage = dict(usage or {})
                usage["cost_usd"] = round(float(obj["total_cost_usd"]), 8)
        elif etype == "assistant" and isinstance(obj.get("message"), dict):
            msg = obj["message"]
            if isinstance(msg.get("model"), str):
                model = msg["model"]
            content = msg.get("content")
            if isinstance(content, str) and content.strip():
                reply_parts.append(content)
            elif isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                        reply_parts.append(block["text"])
            if isinstance(msg.get("usage"), dict):
                usage = dict(msg["usage"])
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
            if isinstance(part.get("cost"), (int, float)):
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
        "usage": usage,
    }


def execute_reply(
    harness,
    prompt,
    *,
    native_id=None,
    project_path=None,
    usage_path=None,
    secrets=(),
    timeout=None,
):
    """Run one reply or new prompt on the local CLI harness and return a redacted result dict."""
    canonical = normalize_harness(harness)
    if canonical not in ALL_HARNESSES:
        return {"status": "failed", "error": f"Unsupported harness: {harness}"}
    binary = resolve_binary(canonical)
    if not binary:
        return {"status": "failed", "error": f"Harness CLI not installed on this machine: {canonical}"}
    cwd = project_path if (project_path and Path(project_path).is_dir()) else str(Path.cwd())
    try:
        argv, stdin_text = _build_command(canonical, binary, prompt, native_id=native_id, usage_path=usage_path)
    except ValueError as exc:
        return {"status": "failed", "error": str(exc)}

    run_timeout = float(timeout or os.environ.get("AGENTRUN_REPLY_TIMEOUT_SECONDS", DEFAULT_REPLY_TIMEOUT))
    started = time.monotonic()
    process = None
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
        )
        stdout, stderr = process.communicate(input=stdin_text, timeout=run_timeout)
        elapsed_ms = int((time.monotonic() - started) * 1000)
        parsed = _parse_stream_output(canonical, stdout or "")
        reply_text, _ = clipped(clean(parsed["reply_text"] or "", secrets))
        if process.returncode != 0:
            err_raw = (stderr or stdout or f"{canonical} exited with status {process.returncode}").strip()
            err_clean, _ = clipped(clean(err_raw[:2000], secrets))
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
    except subprocess.TimeoutExpired:
        if process is not None:
            process.kill()
            process.wait()
        return {"status": "failed", "error": f"{canonical} reply timed out after {int(run_timeout)}s"}
    except OSError as exc:
        return {"status": "failed", "error": clean(str(exc), secrets)[:500]}
