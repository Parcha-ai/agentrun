"""Read-only harness boundaries; raw harness output stays inside this module."""

from datetime import datetime
import json
import math
import os
from pathlib import Path
import selectors
import re
import stat
import subprocess
import time
from typing import Literal

from pydantic import BaseModel
from websockets.sync.client import unix_connect
from websockets.exceptions import WebSocketException

from . import __version__
from .harnesses import ALL_HARNESSES, EXTRA_HARNESSES, HARNESS_NAMES, discover_extra_rows
from .session_labels import native_labels
from .native_usage import native_rows
from .learning_association import session_role

HarnessLiteral = Literal["claude", "codex", "pi", "opencode", "goose", "cursor", "antigravity", "copilot"]

class Candidate(BaseModel):
    id: str
    harness: HarnessLiteral
    project_id: str
    project_label: str = "Project"
    label: str
    activity: str = "unknown"
    native_id: str
    usage_path: str | None = None
    model: str | None = None
    display_name: str | None = None
    project_name: str | None = None
    project_path: str | None = None
    session_role: Literal["root", "delegated", "unknown"] = "unknown"
    updated_at: float | None = None

    def public(self):
        return self.model_dump(exclude={"native_id", "usage_path", "model", "display_name", "project_name", "project_path", "session_role", "updated_at"})


def _parse_timestamp(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if not math.isfinite(value) or value <= 0:
            return None
        return float(value) / 1000.0 if value > 1e12 else float(value)
    if isinstance(value, str) and value.strip():
        try:
            dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
            ts = dt.timestamp()
            return ts if math.isfinite(ts) and ts > 0 else None
        except (ValueError, OverflowError, OSError):
            return None
    return None


def file_recency(usage_path):
    """Return the latest regular-file mtime for a session file or SQLite store (+ WAL/meta sidecars)."""
    if not isinstance(usage_path, str) or not usage_path:
        return None
    paths = [usage_path]
    if usage_path.endswith(".db"):
        paths.append(usage_path + "-wal")
        if Path(usage_path).name == "store.db":
            paths.append(str(Path(usage_path).with_name("meta.json")))
    best = None
    for candidate_path in paths:
        try:
            info = os.stat(candidate_path, follow_symlinks=False)
            if stat.S_ISREG(info.st_mode) and (best is None or info.st_mtime > best):
                best = info.st_mtime
        except OSError:
            pass
    return best


def _row_updated_at(row, usage_path):
    best = None
    for key in ("updatedAt", "updated_at", "updatedAtMs", "createdAt", "created_at", "createdAtMs"):
        ts = _parse_timestamp(row.get(key))
        if ts is not None and (best is None or ts > best):
            best = ts
    file_ts = file_recency(usage_path)
    if file_ts is not None:
        if isinstance(usage_path, str) and usage_path.endswith(".db"):
            if best is None:
                best = file_ts
        elif best is None or file_ts > best:
            best = file_ts
    return best


def command_json(command):
    process = None
    try:
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        chunks = bytearray()
        deadline = time.monotonic() + 8
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    return None
                data = os.read(process.stdout.fileno(), 65536)
                if not data:
                    break
                chunks.extend(data)
                if len(chunks) > 2_000_000:
                    return None
        if process.wait(timeout=1):
            return None
        return json.loads(chunks)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None
    finally:
        if process is not None:
            if process.poll() is None:
                process.kill()
            process.wait()
            process.stdout.close()


def codex_rows(native_ids=None, diagnostic=None, stopping=None, loaded_only=False, poll_state=None):
    diagnostic = diagnostic if diagnostic is not None else {}
    poll_state = poll_state if poll_state is not None else {}
    diagnostic.update(status="unavailable", reason="interface_unavailable")
    rows = []
    # Reserve one second for WebSocket cleanup inside the overall fifteen-second pass budget.
    deadline = time.monotonic() + 14
    def check():
        if stopping is not None and stopping():
            raise InterruptedError()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError()
        return remaining
    if stopping is not None and stopping():
        diagnostic.update(reason="stopped")
        return []
    version = command_json(["codex", "app-server", "daemon", "version"])
    if not isinstance(version, dict) or version.get("status") != "running":
        return []
    socket_path = version.get("socketPath")
    try:
        if not isinstance(socket_path, str) or not Path(socket_path).is_socket():
            return []
        diagnostic.update(status="available", reason=None)
        with unix_connect(socket_path, uri="ws://localhost/", open_timeout=min(5, check()), close_timeout=1, max_size=2_000_000) as socket:
            counter = 0

            def call(method, params, timeout=5):
                nonlocal counter
                counter += 1
                remaining = check()
                socket.send(json.dumps({"id": counter, "method": method, "params": params}))
                call_deadline = time.monotonic() + min(timeout, remaining)
                while time.monotonic() < call_deadline:
                    check()
                    message = json.loads(socket.recv(timeout=max(0.001, call_deadline - time.monotonic())))
                    if isinstance(message, dict) and message.get("id") == counter:
                        if "result" not in message:
                            raise ValueError("codex_request_failed")
                        return message["result"]
                raise TimeoutError()

            call("initialize", {"clientInfo": {"name": "agentrun_observer", "version": __version__}})
            socket.send(json.dumps({"method": "initialized"}))
            seen = set()
            # Discover before reading individual threads: a slow explicit selection must not
            # hide newly loaded agents. Leave part of the same deadline for selected reads.
            loaded_available = False
            loaded_ids = []
            if native_ids is None or loaded_only:
                try:
                    loaded = call("thread/loaded/list", {"limit": 100}, timeout=min(5, check() / 2))
                    if not isinstance(loaded, dict) or not isinstance(loaded.get('data'), list) or not all(isinstance(item, str) for item in loaded['data']):
                        raise ValueError("codex_invalid_response")
                    loaded_available = True
                    loaded_ids = loaded['data'][:100]
                    if loaded.get("nextCursor"):
                        diagnostic.update(status="partial", reason="discovery_limit")
                except (ValueError, KeyError, TypeError):
                    pass  # Older native daemons may not expose the loaded-list method.
                except TimeoutError:
                    diagnostic.update(status="partial", reason="time_budget")

            # Alternate queues and advance on every attempted read, including a timeout.
            # Persistent cursors let later IDs progress even when a poll ends mid-queue.
            pending = {}
            sizes = {}
            for kind, identifiers in (("explicit", native_ids or []), ("loaded", loaded_ids)):
                identifiers = sorted(set(identifiers))
                sizes[kind] = len(identifiers)
                cursor = poll_state.get(kind, 0)
                cursor = cursor % max(1, len(identifiers)) if type(cursor) is int else 0
                indexed = list(enumerate(identifiers))
                pending[kind] = indexed[cursor:] + indexed[:cursor]
            attempted = set()
            while pending['explicit'] or pending['loaded']:
                check()
                kind = poll_state.get('next', 'loaded')
                if kind not in pending or not pending[kind]:
                    kind = 'explicit' if pending['explicit'] else 'loaded'
                index, native = pending[kind].pop(0)
                poll_state[kind] = (index + 1) % sizes[kind]
                if native in attempted:
                    continue
                attempted.add(native)
                poll_state['next'] = 'explicit' if kind == 'loaded' else 'loaded'
                retrying_short_read = poll_state.pop('retry', None) == kind
                read_budget = min(5, check())
                try:
                    row = call("thread/read", {"threadId": native, "includeTurns": False}, timeout=read_budget)["thread"]
                    if isinstance(row, dict) and row.get("id") not in seen:
                        rows.append(row); seen.add(row.get("id"))
                        if diagnostic.get('reason') is not None:
                            diagnostic['status'] = 'partial'
                except (ValueError, KeyError, TypeError):
                    continue
                except TimeoutError:
                    if read_budget < 5 and not retrying_short_read:
                        # Retry a read cut short by this pass first next time. Advancing
                        # past it can strand the same tail ID on every complete rotation.
                        # Only retry once: setup can leave too little time on every poll.
                        poll_state[kind] = index
                        poll_state['next'] = kind
                        poll_state['retry'] = kind
                    diagnostic.update(status="partial" if rows else "unavailable", reason="time_budget")
            if native_ids is not None and not loaded_only:
                return rows
            if loaded_only and loaded_available:
                return rows
            cursor = None
            for page in range(50):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    diagnostic.update(status="partial" if rows else "unavailable", reason="time_budget")
                    break
                result = call("thread/list", {"limit": 20, "cursor": cursor, "useStateDbOnly": True,
                                               "sourceKinds": ["cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown"]}, timeout=min(5, remaining))
                if not isinstance(result, dict) or not isinstance(result.get("data"), list):
                    raise ValueError("codex_invalid_response")
                for row in result["data"]:
                    if isinstance(row, dict) and row.get("id") not in seen and len(rows) < 1000:
                        rows.append(row); seen.add(row.get("id"))
                cursor = result.get("nextCursor")
                if not cursor:
                    break
                if len(rows) >= 1000 or page == 49:
                    diagnostic.update(status="partial" if rows else "unavailable", reason="discovery_limit")
                    break
            return rows
    except InterruptedError:
        diagnostic.update(status="partial" if rows else "unavailable", reason="stopped")
    except TimeoutError:
        diagnostic.update(status="partial" if rows else "unavailable", reason="time_budget")
    except (OSError, ValueError, KeyError, TypeError, WebSocketException):
        diagnostic.update(status="partial" if rows else "unavailable", reason="transport_unavailable")
    return rows


def candidates(state, harness, rows, *, selections=None, diagnostic=None):
    candidates = []
    if not isinstance(rows, list):
        return candidates
    selected = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        native = (row.get("sessionId") or row.get("id")) if harness == "claude" else row.get("id")
        cwd = row.get("cwd")
        if not isinstance(native, str) or not native or len(native) > 256 or not isinstance(cwd, str) or len(cwd) > 4096:
            continue
        identity = state.data["identities"].get(harness + ":" + native)
        project = state.data["projects"].get(harness + ":" + cwd)
        if selections is not None and not any(source["harness"] == harness and
                ((source["mode"] == "session" and identity is not None and source["external_session_id"] == identity) or
                 (source["include_future_sessions"] and (source["mode"] == "harness" or
                  (source["mode"] == "project" and project is not None and source["source_id"] == project))))
                for source in selections):
            continue
        selected.append((row, native, cwd))
    # Resolve the pass together: reparsing/copying the whole map for each known
    # session made discovery and repeated observation quadratic in session count.
    # Observation still allocates no project choices, even for a new directory.
    identifiers = state.candidate_ids(harness, [(native, cwd) for _, native, cwd in selected], projects=selections is None)
    for (row, native, cwd), resolved in zip(selected, identifiers):
        if resolved is None:
            if diagnostic is not None:
                diagnostic.update(status="partial", reason="candidate_limit")
            continue
        identity, project = resolved
        if harness == "claude":
            status = row.get("status")
            status = status if isinstance(status, str) else None
            activity = {"busy": "working", "waiting": "waiting_input", "idle": "idle"}.get(status, "unknown")
            if activity == "unknown":
                lifecycle = row.get("state")
                lifecycle = lifecycle if isinstance(lifecycle, str) else None
                activity = {"working": "working", "blocked": "waiting_input", "done": "finished", "failed": "failed",
                            "stopped": "stopped"}.get(lifecycle, "unknown")
        elif harness == "codex":
            status = row.get("status")
            status = status if isinstance(status, dict) else {}
            kind = status.get("type")
            kind = kind if isinstance(kind, str) else None
            activity = {"idle": "idle", "active": "working", "systemError": "failed"}.get(kind, "unknown")
            if kind == "active":
                flags = status.get("activeFlags", [])
                if not isinstance(flags, list) or not all(isinstance(flag, str) for flag in flags):
                    activity = "unknown"
                elif any(flag in {"waitingOnApproval", "waitingOnUserInput"} for flag in flags):
                    activity = "waiting_input"
        else:
            raw_act = row.get("activity")
            activity = raw_act if raw_act in {"unknown", "working", "idle", "waiting_input", "finished", "failed", "stopped"} else "idle"
        display_name, project_name = native_labels(row, harness, identity, cwd)
        title_prefix = HARNESS_NAMES.get(harness, harness.title())
        usage_path = row.get("path") if isinstance(row.get("path"), str) else None
        candidates.append(Candidate(id=identity, harness=harness, project_id=project,
                                    project_label=re.sub(r"[^\w .-]", "", Path(cwd).name)[:80] or "Project",
                                    label=title_prefix + " " + re.sub(r"[^A-Za-z0-9_-]", "", native)[:8],
                                    native_id=native, activity=activity, display_name=display_name, project_name=project_name,
                                    project_path=cwd, session_role=session_role(harness, row),
                                    usage_path=usage_path,
                                    model=row.get("model") if isinstance(row.get("model"), str) else None,
                                    updated_at=_row_updated_at(row, usage_path)))
    return candidates


def discover(state):
    claude = command_json(["claude", "agents", "--json", "--all"])
    claude_diagnostic = {"harness": "claude", "status": "available" if isinstance(claude, list) else "unavailable",
                         "reason": None if isinstance(claude, list) else "interface_unavailable"}
    since = time.time() - 30 * 86400
    claude = native_rows('claude', since, claude)
    if claude and claude_diagnostic['status'] == 'unavailable':
        claude_diagnostic.update(status='partial', reason='native_history')
    rows = candidates(state, "claude", claude, diagnostic=claude_diagnostic)
    claude_diagnostic["sessions"] = len(rows)
    diagnostics = [claude_diagnostic]
    codex_diagnostic = {"harness": "codex"}
    native = native_rows('codex', since, codex_rows(diagnostic=codex_diagnostic))
    if native and codex_diagnostic.get('status') == 'unavailable':
        codex_diagnostic.update(status='partial', reason='native_history')
    codex = candidates(state, "codex", native, diagnostic=codex_diagnostic)
    codex_diagnostic["sessions"] = len(codex)
    diagnostics.append(codex_diagnostic)
    rows.extend(codex)
    for extra in EXTRA_HARNESSES:
        extra_rows = discover_extra_rows(extra, since)
        extra_diag = {
            "harness": extra,
            "status": "available" if extra_rows else "unavailable",
            "reason": None if extra_rows else "interface_unavailable",
        }
        extra_candidates = candidates(state, extra, extra_rows, diagnostic=extra_diag)
        extra_diag["sessions"] = len(extra_candidates)
        diagnostics.append(extra_diag)
        rows.extend(extra_candidates)
    state.data["discovery_diagnostics"] = diagnostics
    state.save()
    return rows


def observe_harness(state, harness, *, selections=None, stopping=None, since=None, persist_poll_state=False):
    """Discover authorized sessions for a single harness without widening selections or allocating projects."""
    if stopping is not None and stopping():
        return [], None
    active_selections = state.data["selections"] if selections is None else selections
    selected = [source for source in active_selections if source.get("harness") == harness]
    if not selected:
        return [], None
    if harness == "claude":
        claude = command_json(["claude", "agents", "--json", "--all"])
        diagnostic = {
            "harness": "claude",
            "status": "available" if isinstance(claude, list) else "unavailable",
            "reason": None if isinstance(claude, list) else "interface_unavailable",
        }
        if since is not None:
            claude = native_rows("claude", since, claude)
        observed = candidates(state, "claude", claude, selections=selected, diagnostic=diagnostic)
        diagnostic["sessions"] = len(observed)
        return observed, diagnostic
    if harness == "codex":
        identifiers = {source["external_session_id"] for source in selected if source["mode"] == "session"}
        native_ids = [
            key.split(":", 1)[1]
            for key, value in state.data["identities"].items()
            if key.startswith("codex:") and value in identifiers
        ]
        diagnostic: dict[str, object] = {"harness": "codex"}
        saved_poll = state.data.get("codex_poll", {})
        poll_state = (
            {key: saved_poll[key] for key in ("explicit", "loaded", "next", "retry") if key in saved_poll}
            if isinstance(saved_poll, dict)
            else {}
        )
        native = codex_rows(
            native_ids,
            diagnostic=diagnostic,
            stopping=stopping,
            loaded_only=any(source["mode"] != "session" for source in selected),
            poll_state=poll_state,
        )
        if since is not None:
            native = native_rows("codex", since, native)
        observed = candidates(state, "codex", native, selections=selected, diagnostic=diagnostic)
        if persist_poll_state:
            state.data["codex_poll"] = poll_state
        diagnostic["sessions"] = len(observed)
        return observed, diagnostic
    if harness in EXTRA_HARNESSES:
        discovery_since = (time.time() - 30 * 86400) if since is None else since
        extra_rows = discover_extra_rows(harness, discovery_since)
        diagnostic = {
            "harness": harness,
            "status": "available" if extra_rows else "unavailable",
            "reason": None if extra_rows else "interface_unavailable",
        }
        observed = candidates(state, harness, extra_rows, selections=selected, diagnostic=diagnostic)
        diagnostic["sessions"] = len(observed)
        return observed, diagnostic
    return [], None


def observe(state, stopping=None, *, usage_since=None):
    usage_since = usage_since or {}
    if stopping is not None and stopping():
        return []
    selections = state.data["selections"]
    rows = []
    diagnostics = []
    for harness in ("claude", "codex", *EXTRA_HARNESSES):
        if stopping is not None and stopping():
            return rows
        since = usage_since.get(harness) if harness in ("claude", "codex") else (time.time() - 30 * 86400)
        observed, diagnostic = observe_harness(
            state,
            harness,
            selections=selections,
            stopping=stopping,
            since=since,
            persist_poll_state=True,
        )
        if diagnostic is not None:
            diagnostics.append(diagnostic)
        rows.extend(observed)
    found = {row.id for row in rows}
    for source in selections:
        if source["mode"] == "session" and source["external_session_id"] not in found:
            identity = source["external_session_id"]
            rows.append(Candidate(id=identity, harness=source["harness"], project_id="unknown", label="Session " + identity[:8],
                                  native_id="", activity="unknown"))
    state.data["discovery_diagnostics"] = diagnostics
    state.save()
    return rows
