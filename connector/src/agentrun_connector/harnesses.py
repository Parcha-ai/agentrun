"""Unified adapter registry for all supported CLI harnesses: discovery, usage/cost, and session details."""

from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import heapq
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import time
from urllib.parse import quote, unquote, urlparse

from .codex_usage import MAX_COUNTER, MAX_READ_BYTES, valid_model

ALL_HARNESSES = ("claude", "codex", "pi", "opencode", "goose", "cursor", "antigravity", "copilot")

HARNESS_NAMES = {
    "claude": "Claude Code",
    "codex": "Codex",
    "pi": "Pi",
    "opencode": "OpenCode",
    "goose": "Goose",
    "cursor": "Cursor",
    "antigravity": "Antigravity",
    "copilot": "GitHub Copilot",
}

HARNESS_ALIASES = {
    "claude": "claude",
    "claude-code": "claude",
    "claude_code": "claude",
    "claude-agent": "claude",
    "codex": "codex",
    "codex-cli": "codex",
    "pi": "pi",
    "opencode": "opencode",
    "open-code": "opencode",
    "goose": "goose",
    "cursor": "cursor",
    "cursor-agent": "cursor",
    "antigravity": "antigravity",
    "agy": "antigravity",
    "copilot": "copilot",
    "copilot-cli": "copilot",
    "github-copilot": "copilot",
}

EXTRA_HARNESSES = ("pi", "opencode", "goose", "cursor", "antigravity", "copilot")


def normalize_harness(value):
    if not isinstance(value, str):
        return None
    return HARNESS_ALIASES.get(value.strip().lower())


def harness_root(harness):
    home = Path.home()
    xdg_data = Path(os.environ.get("XDG_DATA_HOME", home / ".local" / "share"))
    xdg_config = Path(os.environ.get("XDG_CONFIG_HOME", home / ".config"))
    if harness == "codex":
        return Path(os.environ.get("CODEX_HOME", home / ".codex")).resolve() / "sessions"
    if harness == "claude":
        return Path(os.environ.get("CLAUDE_CONFIG_DIR", home / ".claude")).resolve() / "projects"
    if harness == "pi":
        base = os.environ.get("PI_CODING_AGENT_DIR")
        return (Path(base) if base else home / ".pi" / "agent").resolve() / "sessions"
    if harness == "opencode":
        db_override = os.environ.get("OPENCODE_DB")
        if db_override:
            return Path(db_override).resolve().parent
        return Path(os.environ.get("OPENCODE_DATA_DIR", xdg_data / "opencode")).resolve()
    if harness == "goose":
        base = os.environ.get("GOOSE_PATH_ROOT")
        if base:
            p = Path(base).resolve()
            return p / "sessions" if (p / "sessions").exists() or not p.name == "sessions" else p
        return (xdg_data / "goose" / "sessions").resolve()
    if harness == "cursor":
        base = os.environ.get("CURSOR_CONFIG_DIR")
        if base:
            return Path(base).resolve()
        xdg_cursor = (xdg_config / "cursor").resolve()
        default_cursor = (home / ".cursor").resolve()
        if xdg_cursor.exists() and not default_cursor.exists():
            return xdg_cursor
        return default_cursor
    if harness == "antigravity":
        return Path(os.environ.get("AGY_DATA_DIR", home / ".gemini" / "antigravity-cli")).resolve()
    if harness == "copilot":
        return Path(os.environ.get("COPILOT_HOME", home / ".copilot")).resolve() / "session-state"
    raise ValueError("unsupported_harness")


def _parse_iso(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        ts = float(value)
        if ts > 1e12:
            ts /= 1000.0
        if 0 < ts <= time.time() + 300:
            return datetime.fromtimestamp(ts, tz=timezone.utc)
        return None
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        if dt.timestamp() > time.time() + 300:
            return None
        return dt.astimezone(timezone.utc)
    except (ValueError, OverflowError, OSError):
        return None


def _iso_utc(dt):
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _safe_int(value):
    if type(value) is int and 0 <= value <= MAX_COUNTER:
        return value
    if isinstance(value, float) and value.is_integer() and 0 <= int(value) <= MAX_COUNTER:
        return int(value)
    return None


def _safe_cost(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= float(value) <= 100_000:
        return round(float(value), 8)
    return None


def _sanitize_model(value):
    if not isinstance(value, str):
        return None
    candidate = re.sub(r"\s+", "-", value.strip())[:128]
    return candidate if valid_model(candidate) else None


@contextmanager
def safe_open_file(path, root):
    """Open a regular user-owned file contained strictly under root without following any symlink component."""
    root_path = Path(root)
    target = Path(path)
    relative = target.relative_to(root_path)
    if not relative.parts or ".." in relative.parts:
        raise ValueError("invalid_session_path")
    dir_flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
    directory = os.open(root_path, dir_flags)
    try:
        for component in relative.parts[:-1]:
            child = os.open(component, dir_flags, dir_fd=directory)
            os.close(directory)
            directory = child
        fd = os.open(relative.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    finally:
        os.close(directory)
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            raise ValueError("invalid_session_file")
        yield handle, info


def _loads_dict(raw):
    if not isinstance(raw, str):
        return {}
    try:
        obj = json.loads(raw)
    except (ValueError, UnicodeError, RecursionError):
        return {}
    return obj if isinstance(obj, dict) else {}


def _read_json_safe(path, root, max_bytes=65536):
    try:
        with safe_open_file(path, root) as (handle, _):
            raw = handle.read(max_bytes).decode("utf-8", errors="replace")
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else None
    except (OSError, ValueError, UnicodeError, RecursionError):
        return None


def _open_sqlite_ro(path, root):
    p = Path(path)
    try:
        with safe_open_file(p, root):
            pass
    except (OSError, ValueError):
        return None
    quoted = quote(str(p), safe="/")
    try:
        conn = sqlite3.connect(f"file:{quoted}?mode=ro", uri=True, timeout=1.0)
        conn.row_factory = sqlite3.Row
        return conn
    except sqlite3.Error:
        try:
            conn = sqlite3.connect(f"file:{quoted}?mode=ro&immutable=1", uri=True, timeout=1.0)
            conn.row_factory = sqlite3.Row
            return conn
        except sqlite3.Error:
            return None


def _text_of(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts = []
        for item in value:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                kind = item.get("type")
                if kind in ("text", "input_text", "output_text", None) and isinstance(item.get("text"), str):
                    parts.append(item["text"])
                elif isinstance(item.get("content"), str):
                    parts.append(item["content"])
        return "\n".join(p for p in parts if p)
    if isinstance(value, dict):
        if isinstance(value.get("text"), str):
            return value["text"]
        if isinstance(value.get("content"), str):
            return value["content"]
    return ""


def _tail_anchor(handle, offset):
    if offset <= 0:
        return ""
    handle.seek(max(0, offset - 128))
    return sha256(handle.read(min(offset, 128))).hexdigest()


def _read_jsonl_chunk(path, root, checkpoint=None, *, max_bytes=None):
    """Read up to max_bytes of complete JSONL lines from a saved byte offset with inode/anchor safety."""
    prev = checkpoint if isinstance(checkpoint, dict) else {}
    chunk_limit = (MAX_READ_BYTES * 4) if max_bytes is None else max_bytes
    rows = []
    try:
        with safe_open_file(path, root) as (handle, info):
            same = (
                (prev.get("device"), prev.get("inode")) == (info.st_dev, info.st_ino)
                and isinstance(prev.get("offset"), int)
                and 0 <= prev["offset"] <= info.st_size
            )
            if same and prev["offset"] > 0:
                same = prev.get("anchor") == _tail_anchor(handle, prev["offset"])
            if same:
                offset = prev["offset"]
                line_no = int(prev.get("line", 0))
                skipping = bool(prev.get("skipping", False))
                meta = dict(prev.get("meta") or {})
            else:
                offset = 0
                line_no = 0
                skipping = False
                meta = {}
            handle.seek(offset)
            read_bytes = 0
            while read_bytes < chunk_limit:
                raw = handle.readline(MAX_READ_BYTES)
                if not raw:
                    break
                read_bytes += len(raw)
                if not raw.endswith(b"\n"):
                    if len(raw) == MAX_READ_BYTES:
                        offset = handle.tell()
                        skipping = True
                        continue
                    break
                offset = handle.tell()
                if skipping:
                    skipping = False
                    continue
                stripped = raw.strip()
                if stripped:
                    try:
                        obj = json.loads(stripped)
                        if isinstance(obj, dict):
                            rows.append((line_no, obj))
                    except (ValueError, UnicodeError, RecursionError):
                        pass
                line_no += 1
            next_state = {
                "device": info.st_dev,
                "inode": info.st_ino,
                "offset": offset,
                "line": line_no,
                "anchor": _tail_anchor(handle, offset),
                "skipping": skipping,
                "meta": meta,
            }
            return rows, next_state
    except (OSError, ValueError):
        return rows, dict(prev)


def _read_jsonl_safe(path, root, max_bytes=None):
    rows, _ = _read_jsonl_chunk(path, root, None, max_bytes=max_bytes)
    return [obj for _, obj in rows]


_OPENCODE_REASONING_SPLIT = (1, 3, 16)


def _opencode_before_split(version):
    if not isinstance(version, str):
        return False
    m = re.match(r"^v?(\d+)\.(\d+)\.(\d+)", version.strip())
    if not m:
        return False
    return (int(m.group(1)), int(m.group(2)), int(m.group(3))) < _OPENCODE_REASONING_SPLIT


def _opencode_token_counts(tokens, version=None):
    if not isinstance(tokens, dict):
        return None
    cache = tokens.get("cache") if isinstance(tokens.get("cache"), dict) else {}
    raw_in = _safe_int(tokens.get("input"))
    raw_out = _safe_int(tokens.get("output"))
    if raw_in is None or raw_out is None:
        return None
    reasoning = _safe_int(tokens.get("reasoning")) or 0
    cr = _safe_int(cache.get("read")) or 0
    cw = _safe_int(cache.get("write")) or 0
    total = _safe_int(tokens.get("total"))
    left = (total - raw_in - cr - cw) if total is not None else -1
    holds_reasoning = _opencode_before_split(version)
    out = left if left >= raw_out else (raw_out if holds_reasoning else raw_out + reasoning)
    inp = raw_in + cr + cw
    if inp + out == 0:
        return None
    return {"input_tokens": inp, "output_tokens": out, "cache_read_tokens": cr, "cache_write_tokens": cw}


def _opencode_db_version(conn, tables, session_id):
    for table in ("session_v2", "session"):
        if table not in tables:
            continue
        try:
            cols = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
            if "version" not in cols:
                continue
            row = conn.execute(f"SELECT version FROM {table} WHERE id = ?", (session_id,)).fetchone()
            if row and isinstance(row["version"], str) and row["version"].strip():
                return row["version"].strip()
        except sqlite3.Error:
            continue
    return None


def _safe_storage_child(base_dir, name):
    if not isinstance(name, str) or not name or "/" in name or "\\" in name or name in (".", "..") or "\x00" in name:
        return None
    if not base_dir.is_dir() or base_dir.is_symlink():
        return None
    child = base_dir / name
    if child.is_symlink() or not child.is_dir():
        return None
    return child


OPENCODE_LEGACY_MESSAGE_LIMIT = 2000
OPENCODE_LEGACY_PART_LIMIT = 256


def _is_opencode_message_complete(msg, parts, has_newer_message, *, total_part_files=0):
    if has_newer_message:
        return True
    if total_part_files == 0:
        return False
    if msg.get("role") != "assistant":
        return True
    mtime = msg.get("time") if isinstance(msg.get("time"), dict) else {}
    if mtime.get("completed") is None:
        return False
    for part in parts:
        if part.get("type") == "tool" and isinstance(part.get("state"), dict):
            if part["state"].get("status") in ("pending", "running"):
                return False
    return True


def _read_opencode_legacy_page(
    session_path, root, checkpoint=None, *, message_limit=None, part_limit=None, include_meta=False
):
    """Read a bounded page of legacy OpenCode JSON messages/parts safely under root with persistent resume cursor."""
    prev = checkpoint if isinstance(checkpoint, dict) else {}
    msg_lim = OPENCODE_LEGACY_MESSAGE_LIMIT if message_limit is None else message_limit
    part_lim = OPENCODE_LEGACY_PART_LIMIT if part_limit is None else part_limit
    session_data = _read_json_safe(session_path, root)
    if not isinstance(session_data, dict):
        return None, [], dict(prev)
    session_version = session_data.get("version") if isinstance(session_data.get("version"), str) else None
    storage_dir = root / "storage"
    if not storage_dir.is_dir() or storage_dir.is_symlink():
        return session_version, [], dict(prev)
    msg_dir = _safe_storage_child(storage_dir / "message", session_path.stem)
    if msg_dir is None:
        return session_version, [], dict(prev)
    part_root = storage_dir / "part"
    try:
        all_msg_files = sorted(
            (p for p in msg_dir.iterdir() if p.suffix == ".json" and not p.is_symlink()),
            key=lambda p: p.name,
        )
    except OSError:
        return session_version, [], dict(prev)

    after_msg = prev.get("after_msg") if isinstance(prev.get("after_msg"), str) else None
    after_part = prev.get("after_part") if isinstance(prev.get("after_part"), dict) else None
    resume_msg_name = after_part.get("msg") if isinstance(after_part, dict) and isinstance(after_part.get("msg"), str) else None
    resume_part_name = after_part.get("part") if isinstance(after_part, dict) and isinstance(after_part.get("part"), str) else None

    if resume_msg_name:
        eligible = [p for p in all_msg_files if p.name >= resume_msg_name]
    elif after_msg:
        eligible = [p for p in all_msg_files if p.name > after_msg]
    else:
        eligible = all_msg_files

    has_more_msgs = len(eligible) > msg_lim
    page_files = eligible[:msg_lim]
    messages = []
    next_after_msg = after_msg
    next_after_part = None
    can_advance_msg = True

    for idx, msg_file in enumerate(page_files):
        has_newer = has_more_msgs or idx + 1 < len(page_files)
        msg = _read_json_safe(msg_file, root)
        if not isinstance(msg, dict) or not isinstance(msg.get("id"), str):
            if can_advance_msg and has_newer:
                next_after_msg = msg_file.name
            else:
                can_advance_msg = False
            continue
        parts = []
        more_parts = False
        last_part_name = None
        all_part_files = []
        part_dir = _safe_storage_child(part_root, msg_file.stem)
        if part_dir is not None:
            try:
                all_part_files = sorted(
                    (p for p in part_dir.iterdir() if p.suffix == ".json" and not p.is_symlink()),
                    key=lambda p: p.name,
                )
            except OSError:
                all_part_files = []
            if resume_msg_name == msg_file.name and resume_part_name:
                part_eligible = [p for p in all_part_files if p.name > resume_part_name]
            else:
                part_eligible = all_part_files
            more_parts = len(part_eligible) > part_lim
            part_slice = part_eligible[:part_lim]
            for part_file in part_slice:
                part = _read_json_safe(part_file, root)
                if isinstance(part, dict):
                    parts.append(part)
                last_part_name = part_file.name
        parts.sort(key=lambda p: (
            (p.get("time", {}).get("start") if isinstance(p.get("time"), dict) else None) or 0,
            str(p.get("id") or ""),
        ))
        if include_meta:
            messages.append((msg_file.name, msg, parts, bool(more_parts and last_part_name)))
        else:
            messages.append((msg, parts))
        if more_parts and last_part_name:
            next_after_part = {"msg": msg_file.name, "part": last_part_name}
            break
        if can_advance_msg and _is_opencode_message_complete(msg, parts, has_newer, total_part_files=len(all_part_files)):
            next_after_msg = msg_file.name
        else:
            can_advance_msg = False

    if include_meta:
        messages.sort(key=lambda item: (
            (item[1].get("time", {}).get("created") if isinstance(item[1].get("time"), dict) else None) or 0,
            str(item[1].get("id") or ""),
        ))
    else:
        messages.sort(key=lambda item: (
            (item[0].get("time", {}).get("created") if isinstance(item[0].get("time"), dict) else None) or 0,
            str(item[0].get("id") or ""),
        ))
    next_state = {}
    if next_after_msg:
        next_state["after_msg"] = next_after_msg
    if next_after_part:
        next_state["after_part"] = next_after_part
    return session_version, messages, next_state


def _read_opencode_legacy_messages(session_path, root):
    """Read legacy OpenCode JSON storage message/part directories safely under root."""
    session_version, messages, _ = _read_opencode_legacy_page(session_path, root)
    return session_version, messages


def _opencode_legacy_entries_from_messages(messages):
    out = []
    for msg, parts in messages:
        role = msg.get("role", "assistant")
        mtime = msg.get("time") if isinstance(msg.get("time"), dict) else {}
        mts = mtime.get("created")
        for pidx, pdata in enumerate(parts):
            pid = str(pdata.get("id") or f"{msg.get('id')}:p{pidx}")
            ptime = pdata.get("time") if isinstance(pdata.get("time"), dict) else {}
            stamp = _iso_utc(_parse_iso(ptime.get("start") or mts) or datetime.now(timezone.utc))
            ptype = pdata.get("type")
            if ptype == "text" and isinstance(pdata.get("text"), str) and pdata["text"].strip():
                if pdata.get("synthetic") is True or pdata.get("ignored") is True:
                    continue
                out.append((stamp, pid, 0, {"type": "user" if role == "user" else "assistant", "text": pdata["text"]}))
            elif ptype == "tool":
                state = pdata.get("state") if isinstance(pdata.get("state"), dict) else {}
                cid = pdata.get("callID") or pid
                tname = pdata.get("tool")
                inp = state.get("input", pdata.get("input", {}))
                inp_txt = inp if isinstance(inp, str) else json.dumps(inp, ensure_ascii=False, separators=(",", ":"))
                out.append((stamp, pid, 0, _make_tool("tool_call", cid, inp_txt, tname)))
                if "output" in state or "error" in state:
                    err = state.get("status") == "error" or bool(state.get("error"))
                    res_txt = str(state.get("error") if err else state.get("output", ""))
                    out.append((stamp, pid, 1, _make_tool("tool_result", cid, res_txt, tname, err)))
    return out


def _cursor_root_ids(blob_bytes):
    ids = []
    at = 0
    n = len(blob_bytes)

    def varint():
        nonlocal at
        val = 0
        scale = 1
        while True:
            if at >= n or scale > (1 << 63):
                raise ValueError("invalid_cursor_root")
            b = blob_bytes[at]
            at += 1
            val += (b & 0x7F) * scale
            if b < 0x80:
                return val
            scale *= 128

    while at < n:
        tag = varint()
        field = tag >> 3
        wire = tag & 7
        if wire == 0:
            varint()
        elif wire == 2:
            length = varint()
            if at + length > n:
                raise ValueError("invalid_cursor_root")
            if field == 1 and length == 32:
                ids.append(blob_bytes[at:at + length].hex())
            at += length
        elif wire == 1:
            at += 8
        elif wire == 5:
            at += 4
        else:
            raise ValueError("invalid_cursor_root")
    return ids


# ---------------------------------------------------------------------------
# Discovery for pi, opencode, goose, cursor, antigravity, copilot
# ---------------------------------------------------------------------------

def _discover_pi(root, since):
    if not root.is_dir():
        return []
    candidates = []
    seen = set()
    for pattern in ("*/*.jsonl", "*.jsonl"):
        for path in root.glob(pattern):
            if path in seen:
                continue
            seen.add(path)
            try:
                info = path.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISREG(info.st_mode) and info.st_mtime >= since:
                candidates.append((info.st_mtime_ns, path))
    rows = []
    for _, path in heapq.nlargest(256, candidates):
        try:
            with safe_open_file(path, root) as (handle, info):
                lines = handle.read(65536).splitlines()[:16]
            sid = None
            cwd = None
            model = None
            for raw in lines:
                try:
                    obj = json.loads(raw)
                except (ValueError, UnicodeError):
                    continue
                if not isinstance(obj, dict):
                    continue
                if obj.get("type") == "session":
                    sid = obj.get("id") or sid
                    cwd = obj.get("cwd") or cwd
                elif obj.get("type") == "model_change":
                    prov, mid = obj.get("provider"), obj.get("modelId")
                    if isinstance(prov, str) and isinstance(mid, str):
                        model = f"{prov}/{mid}"
            if not isinstance(sid, str) or not sid:
                sid = path.stem.split("_")[-1] if "_" in path.stem else path.stem
            if not isinstance(cwd, str) or not cwd:
                cwd = str(path.parent)
            rows.append({
                "id": sid,
                "cwd": cwd,
                "path": str(path),
                "model": model,
                "activity": "working" if time.time() - info.st_mtime < 30 else "idle",
            })
        except (OSError, ValueError):
            continue
    return rows


def _discover_opencode(root, since):
    if not root.is_dir():
        return []
    rows = {}
    db_files = []
    db_override = os.environ.get("OPENCODE_DB")
    if db_override:
        override_path = root / Path(db_override).name
        if override_path.is_file() and not override_path.is_symlink():
            db_files.append(override_path)
    for p in sorted(root.glob("opencode*.db")):
        if p not in db_files:
            db_files.append(p)
    for db_path in db_files:
        conn = _open_sqlite_ro(db_path, root)
        if conn is None:
            continue
        try:
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if "session_v2" in tables:
                cols = {r[1] for r in conn.execute("PRAGMA table_info(session_v2)")}
                busy_col = "time_busy" if "time_busy" in cols else "0"
                idle_col = "time_idle" if "time_idle" in cols else "0"
                title_col = "title" if "title" in cols else "''"
                dir_col = "directory" if "directory" in cols else "''"
                for r in conn.execute(
                    f"SELECT id, {dir_col} AS directory, {title_col} AS title, time_updated, {busy_col} AS tb, {idle_col} AS ti "
                    "FROM session_v2 ORDER BY time_updated DESC LIMIT 256"
                ):
                    ts = (r["time_updated"] or 0) / (1000.0 if (r["time_updated"] or 0) > 1e12 else 1.0)
                    if ts and ts < since:
                        continue
                    act = "working" if (r["tb"] or 0) > (r["ti"] or 0) else "idle"
                    rows[r["id"]] = {
                        "id": str(r["id"]),
                        "cwd": str(r["directory"] or str(root)),
                        "path": str(db_path),
                        "title": r["title"] or None,
                        "activity": act,
                        "updated_at": ts,
                    }
            if "session" in tables:
                cols = {r[1] for r in conn.execute("PRAGMA table_info(session)")}
                dir_col = "directory" if "directory" in cols else "''"
                title_col = "title" if "title" in cols else "''"
                upd_col = "time_updated" if "time_updated" in cols else "time_created"
                for r in conn.execute(
                    f"SELECT id, {dir_col} AS directory, {title_col} AS title, {upd_col} AS updated "
                    f"FROM session ORDER BY {upd_col} DESC LIMIT 256"
                ):
                    sid = str(r["id"])
                    if sid in rows:
                        continue
                    ts = (r["updated"] or 0) / (1000.0 if (r["updated"] or 0) > 1e12 else 1.0)
                    if ts and ts < since:
                        continue
                    rows[sid] = {
                        "id": sid,
                        "cwd": str(r["directory"] or str(root)),
                        "path": str(db_path),
                        "title": r["title"] or None,
                        "activity": "working" if ts and time.time() - ts < 30 else "idle",
                        "updated_at": ts,
                    }
        except sqlite3.Error:
            pass
        finally:
            conn.close()
    # Legacy JSON storage/session/*/*.json
    storage = root / "storage" / "session"
    if storage.is_dir() and not storage.is_symlink():
        for path in storage.glob("*/*.json"):
            try:
                info = path.stat(follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode) or info.st_mtime < since:
                    continue
                data = _read_json_safe(path, root)
                if not isinstance(data, dict) or not isinstance(data.get("id"), str):
                    continue
                sid = data["id"]
                if sid not in rows:
                    rows[sid] = {
                        "id": sid,
                        "cwd": data.get("directory") or str(root),
                        "path": str(path),
                        "title": data.get("title"),
                        "activity": "working" if time.time() - info.st_mtime < 30 else "idle",
                    }
            except (OSError, ValueError):
                continue
    return list(rows.values())


def _goose_session_model(rdict):
    direct = rdict.get("model") or rdict.get("model_name")
    if isinstance(direct, str) and direct.strip():
        return _sanitize_model(direct)
    cfg = _loads_dict(rdict.get("model_config_json"))
    mname = cfg.get("model_name") or cfg.get("model")
    prov = rdict.get("provider_name")
    if isinstance(prov, str) and prov.strip() and isinstance(mname, str) and mname.strip() and "/" not in mname:
        return _sanitize_model(f"{prov.strip()}/{mname.strip()}")
    if isinstance(mname, str) and mname.strip():
        return _sanitize_model(mname)
    return None


def _discover_goose(root, since):
    if not root.is_dir():
        return []
    rows = {}
    db_path = root / "sessions.db"
    if db_path.is_file():
        conn = _open_sqlite_ro(db_path, root)
        if conn is not None:
            try:
                tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if "sessions" in tables:
                    cols = {r[1] for r in conn.execute("PRAGMA table_info(sessions)")}
                    cwd_col = "working_dir" if "working_dir" in cols else ("cwd" if "cwd" in cols else "''")
                    if "description" in cols and "name" in cols:
                        desc_col = "COALESCE(NULLIF(TRIM(description), ''), NULLIF(TRIM(name), ''))"
                    elif "description" in cols:
                        desc_col = "NULLIF(TRIM(description), '')"
                    elif "name" in cols:
                        desc_col = "NULLIF(TRIM(name), '')"
                    else:
                        desc_col = "''"
                    model_cols = [c for c in ("model", "model_name", "provider_name", "model_config_json") if c in cols]
                    extra_select = "".join(f", {c}" for c in model_cols)
                    if "updated_at" in cols and "created_at" in cols:
                        upd_expr = "COALESCE(updated_at, created_at)"
                    elif "updated_at" in cols:
                        upd_expr = "updated_at"
                    elif "created_at" in cols:
                        upd_expr = "created_at"
                    else:
                        upd_expr = None
                    upd_select = upd_expr if upd_expr else "''"
                    order_clause = f" ORDER BY {upd_expr} DESC" if upd_expr else ""
                    for r in conn.execute(
                        f"SELECT id, {cwd_col} AS cwd, {desc_col} AS title, {upd_select} AS updated{extra_select} FROM sessions{order_clause} LIMIT 256"
                    ):
                        rdict = dict(r)
                        sid = str(rdict["id"])
                        dt = _parse_iso(rdict["updated"])
                        if dt and dt.timestamp() < since:
                            continue
                        row_entry = {
                            "id": sid,
                            "cwd": str(rdict["cwd"] or str(root)),
                            "path": str(db_path),
                            "title": rdict["title"] or None,
                            "activity": "working" if dt and time.time() - dt.timestamp() < 30 else "idle",
                            "updated_at": dt.timestamp() if dt else None,
                        }
                        model = _goose_session_model(rdict)
                        if model:
                            row_entry["model"] = model
                        rows[sid] = row_entry
            except sqlite3.Error:
                pass
            finally:
                conn.close()
    for path in root.glob("*.jsonl"):
        try:
            info = path.stat(follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode) or info.st_mtime < since:
                continue
            lines = _read_jsonl_safe(path, root, max_bytes=65536)
            sid = path.stem
            cwd = str(root)
            title = None
            if lines:
                first = lines[0]
                sid = str(first.get("id") or first.get("session_id") or sid)
                cwd = str(first.get("working_dir") or first.get("cwd") or cwd)
                title = first.get("description") or first.get("name")
            if sid not in rows:
                rows[sid] = {
                    "id": sid,
                    "cwd": cwd,
                    "path": str(path),
                    "title": title,
                    "activity": "working" if time.time() - info.st_mtime < 30 else "idle",
                }
        except OSError:
            continue
    return list(rows.values())


def _discover_cursor(root, since):
    if not root.is_dir():
        return []
    found = []
    for pattern in ("chats/*/*/store.db", "acp-sessions/*/store.db"):
        for path in root.glob(pattern):
            try:
                info = path.stat(follow_symlinks=False)
                mtime = info.st_mtime
                for extra in (path.with_name("store.db-wal"), path.with_name("meta.json")):
                    if extra.exists():
                        mtime = max(mtime, extra.stat(follow_symlinks=False).st_mtime)
                if stat.S_ISREG(info.st_mode) and mtime >= since:
                    found.append((mtime, path))
            except OSError:
                continue
    rows = []
    for mtime, path in heapq.nlargest(256, found):
        sid = path.parent.name
        cwd = str(path.parent)
        title = None
        meta_json = path.with_name("meta.json")
        meta = _read_json_safe(meta_json, root)
        if isinstance(meta, dict):
            if isinstance(meta.get("cwd"), str) and meta["cwd"]:
                cwd = meta["cwd"]
            if isinstance(meta.get("name"), str) and meta["name"]:
                title = meta["name"]
        conn = _open_sqlite_ro(path, root)
        if conn is not None:
            try:
                row = conn.execute("SELECT value FROM meta WHERE key = '0'").fetchone()
                if row and isinstance(row["value"], str):
                    raw = row["value"]
                    if re.fullmatch(r"(?:[0-9a-fA-F]{2})+", raw):
                        raw = bytes.fromhex(raw).decode("utf-8", errors="replace")
                    agent_meta = json.loads(raw)
                    if isinstance(agent_meta, dict):
                        if not title and isinstance(agent_meta.get("name"), str) and agent_meta["name"] != "New Agent":
                            title = agent_meta["name"]
                        if isinstance(agent_meta.get("cwd"), str) and agent_meta["cwd"]:
                            cwd = agent_meta["cwd"]
            except (sqlite3.Error, ValueError):
                pass
            finally:
                conn.close()
        rows.append({
            "id": sid,
            "cwd": cwd,
            "path": str(path),
            "title": title,
            "activity": "working" if time.time() - mtime < 30 else "idle",
        })
    return rows


def _workspace_from_file_uris(raw_uris):
    if not isinstance(raw_uris, str) or not raw_uris.strip():
        return None
    try:
        uris = json.loads(raw_uris)
    except (ValueError, UnicodeError, RecursionError):
        return None
    if not isinstance(uris, list):
        return None
    for uri in uris:
        if not isinstance(uri, str) or not uri.startswith("file://"):
            continue
        parsed = urlparse(uri)
        if parsed.scheme != "file" or parsed.netloc not in ("", "localhost"):
            continue
        decoded = unquote(parsed.path)
        if decoded and "\x00" not in decoded:
            return decoded
    return None


def _antigravity_summaries(root, conversation_ids=None):
    if conversation_ids is not None:
        wanted = [cid for cid in dict.fromkeys(conversation_ids) if isinstance(cid, str) and cid]
        if not wanted:
            return {}
    else:
        wanted = None
    db_path = root / "conversation_summaries.db"
    if not db_path.is_file():
        return {}
    conn = _open_sqlite_ro(db_path, root)
    if conn is None:
        return {}
    summaries = {}
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "conversation_summaries" not in tables:
            return {}
        cols = {r[1] for r in conn.execute("PRAGMA table_info(conversation_summaries)")}
        if "conversation_id" not in cols:
            return {}
        uri_col = "workspace_uris" if "workspace_uris" in cols else "''"
        title_col = "title" if "title" in cols else "''"
        status_col = "status" if "status" in cols else "''"
        base_sql = (
            f"SELECT conversation_id, {uri_col} AS workspace_uris, {title_col} AS title, {status_col} AS status "
            "FROM conversation_summaries"
        )
        if wanted is None:
            cursor_iters = [conn.execute(base_sql)]
        else:
            # Query only the selected candidate IDs in bound chunks (well below SQLite's variable limit).
            cursor_iters = [
                conn.execute(
                    f"{base_sql} WHERE conversation_id IN ({','.join('?' for _ in wanted[i:i + 256])})",
                    wanted[i:i + 256],
                )
                for i in range(0, len(wanted), 256)
            ]
        for cur in cursor_iters:
            for r in cur:
                cid = r["conversation_id"]
                if not isinstance(cid, str) or not cid:
                    continue
                summaries[cid] = {
                    "cwd": _workspace_from_file_uris(r["workspace_uris"]),
                    "title": r["title"].strip() if isinstance(r["title"], str) and r["title"].strip() else None,
                    "status": r["status"] if isinstance(r["status"], str) else None,
                }
    except sqlite3.Error:
        pass
    finally:
        conn.close()
    return summaries


def _discover_antigravity(root, since):
    if not root.is_dir():
        return []
    rows = {}
    candidates = []
    for pattern in ("brain/*/.system_generated/logs/transcript.jsonl", "conversations/*.jsonl"):
        for path in root.glob(pattern):
            try:
                info = path.stat(follow_symlinks=False)
                if stat.S_ISREG(info.st_mode) and info.st_mtime >= since:
                    candidates.append((info.st_mtime, path))
            except OSError:
                continue
    selected = []
    for mtime, path in heapq.nlargest(256, candidates):
        sid = path.parent.parent.parent.name if path.name == "transcript.jsonl" else path.stem
        selected.append((mtime, path, sid))
    summaries = _antigravity_summaries(root, [sid for _, _, sid in selected])
    for mtime, path, sid in selected:
        summary = summaries.get(sid) or {}
        cwd = None
        model = None
        try:
            lines = _read_jsonl_safe(path, root, max_bytes=131072)
            for obj in lines[:24]:
                if isinstance(obj.get("cwd"), str) and obj["cwd"]:
                    cwd = obj["cwd"]
                elif isinstance(obj.get("workspace"), str) and obj["workspace"]:
                    cwd = obj["workspace"]
                if isinstance(obj.get("model"), str):
                    model = _sanitize_model(obj["model"]) or model
        except OSError:
            pass
        if not cwd:
            cwd = summary.get("cwd") or str(root)
        status = summary.get("status")
        if status in ("CASCADE_RUN_STATUS_RUNNING", "CASCADE_RUN_STATUS_ACTIVE"):
            activity = "working"
        elif status == "CASCADE_RUN_STATUS_IDLE":
            activity = "idle"
        else:
            activity = "working" if time.time() - mtime < 30 else "idle"
        row_entry = {
            "id": sid,
            "cwd": cwd,
            "path": str(path),
            "model": model,
            "activity": activity,
        }
        if summary.get("title"):
            row_entry["title"] = summary["title"]
        rows[sid] = row_entry
    return list(rows.values())


def _discover_copilot(root, since):
    if not root.is_dir():
        return []
    candidates = []
    for pattern in ("*/events.jsonl", "*.jsonl"):
        for path in root.glob(pattern):
            try:
                info = path.stat(follow_symlinks=False)
                if stat.S_ISREG(info.st_mode) and info.st_mtime >= since:
                    candidates.append((info.st_mtime, path))
            except OSError:
                continue
    rows = []
    for mtime, path in heapq.nlargest(256, candidates):
        sid = path.parent.name if path.name == "events.jsonl" else path.stem
        cwd = str(root)
        lines = _read_jsonl_safe(path, root, max_bytes=65536)
        for obj in lines[:16]:
            data = obj.get("data") if isinstance(obj.get("data"), dict) else {}
            if obj.get("type") == "session.start":
                if isinstance(data.get("sessionId"), str) and data["sessionId"]:
                    sid = data["sessionId"]
                ctx = data.get("context") if isinstance(data.get("context"), dict) else {}
                if isinstance(ctx.get("cwd"), str) and ctx["cwd"]:
                    cwd = ctx["cwd"]
                elif isinstance(data.get("cwd"), str) and data["cwd"]:
                    cwd = data["cwd"]
                break
        rows.append({
            "id": sid,
            "cwd": cwd,
            "path": str(path),
            "activity": "working" if time.time() - mtime < 30 else "idle",
        })
    return rows


def discover_extra_rows(harness, since):
    try:
        root = harness_root(harness)
        if harness == "pi":
            return _discover_pi(root, since)
        if harness == "opencode":
            return _discover_opencode(root, since)
        if harness == "goose":
            return _discover_goose(root, since)
        if harness == "cursor":
            return _discover_cursor(root, since)
        if harness == "antigravity":
            return _discover_antigravity(root, since)
        if harness == "copilot":
            return _discover_copilot(root, since)
        return []
    except (OSError, sqlite3.Error, ValueError, TypeError, AttributeError, UnicodeError, RecursionError, OverflowError):
        return []


# ---------------------------------------------------------------------------
# Deduplicated token + cost extraction for extra harnesses
# ---------------------------------------------------------------------------

def _commit_harness_request(db, harness, candidate, req_key, occurred_at, model, counts, cost_usd, since, *, seed_if_unseen=False):
    """Track per-request cumulative readings across restarts and multi-chunk updates."""
    if not valid_model(model):
        return None
    inp = _safe_int(counts.get("input_tokens"))
    out = _safe_int(counts.get("output_tokens"))
    if inp is None or out is None:
        return None
    clean_counts = {"input_tokens": inp, "output_tokens": out}
    cr = _safe_int(counts.get("cache_read_tokens"))
    cw = _safe_int(counts.get("cache_write_tokens"))
    if cr is not None:
        clean_counts["cache_read_tokens"] = cr
    if cw is not None:
        clean_counts["cache_write_tokens"] = cw
    # Ensure input_tokens is inclusive of cache tokens (backend PollingUsage contract).
    cache_sum = clean_counts.get("cache_read_tokens", 0) + clean_counts.get("cache_write_tokens", 0)
    if cache_sum > clean_counts["input_tokens"]:
        clean_counts["input_tokens"] += cache_sum
    if clean_counts["input_tokens"] + clean_counts["output_tokens"] > MAX_COUNTER:
        return None

    key_hash = sha256(json.dumps([harness, candidate.native_id, req_key], sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    prior = db.execute("SELECT counts FROM harness_requests WHERE request=?", (key_hash,)).fetchone()
    saved = json.loads(prior[0]) if prior else {}
    previous = saved.get("counts", {})
    baseline = saved.get("baseline", {})
    prev_cost = saved.get("cost_usd")
    base_cost = saved.get("baseline_cost_usd", 0.0)

    merged = dict(clean_counts)
    for field, val in previous.items():
        merged[field] = max(merged.get(field, 0), val)
    if merged["input_tokens"] + merged["output_tokens"] > MAX_COUNTER:
        return None

    merged_cost = _safe_cost(cost_usd)
    if prev_cost is not None:
        merged_cost = max(merged_cost or 0.0, float(prev_cost))

    delta = {f: merged[f] - previous.get(f, 0) for f in merged}
    cost_changed = merged_cost is not None and (prev_cost is None or merged_cost > float(prev_cost))
    if not any(delta.values()) and not cost_changed:
        return None

    when = _parse_iso(occurred_at) or datetime.now(timezone.utc)
    # Truncate pairing start to whole seconds so CLIs emitting second-precision ISO timestamps in the pairing second are counted.
    before_pairing = since is not None and when.timestamp() < int(since)
    seed_only = (before_pairing and not saved.get("reported")) or (seed_if_unseen and not saved)
    # If an upgraded connector begins reading cumulative cost for a pre-pairing session whose token baseline was
    # already saved without a cost baseline, seed the newly available cost baseline so historical spend is not billed.
    seed_cost_upgrade = (
        not seed_only
        and seed_if_unseen
        and bool(saved)
        and prev_cost is None
        and "baseline_cost_usd" not in saved
        and merged_cost is not None
    )
    if seed_only:
        baseline = dict(merged)
        base_cost = merged_cost or 0.0
    elif seed_cost_upgrade:
        base_cost = merged_cost

    new_state = {
        "counts": merged,
        "baseline": baseline,
        "reported": bool(saved.get("reported")) or (not before_pairing and not seed_only and not (seed_cost_upgrade and not any(delta.values()))),
    }
    if merged_cost is not None:
        new_state["cost_usd"] = merged_cost
        new_state["baseline_cost_usd"] = base_cost
    db.execute("INSERT OR REPLACE INTO harness_requests VALUES (?,?,?)", (key_hash, candidate.id, json.dumps(new_state)))
    if before_pairing or seed_only or (seed_cost_upgrade and not any(delta.values())):
        return None

    cumulative = {f: max(0, merged[f] - baseline.get(f, 0)) for f in merged}
    if cumulative["input_tokens"] + cumulative["output_tokens"] == 0:
        return None
    for reading in (delta, cumulative):
        if reading.get("cache_read_tokens", 0) + reading.get("cache_write_tokens", 0) > reading["input_tokens"]:
            reading.pop("cache_read_tokens", None)
            reading.pop("cache_write_tokens", None)

    req_usage = {"model": model, **cumulative}
    delta_usage = {"model": model, **delta}
    if merged_cost is not None and not seed_cost_upgrade:
        net_cost = round(max(0.0, merged_cost - float(base_cost or 0.0)), 8)
        req_usage["cost_usd"] = net_cost
        delta_usage["cost_usd"] = round(max(0.0, merged_cost - float(prev_cost or base_cost or 0.0)), 8)
    return {
        "record_key": key_hash,
        "request_usage": req_usage,
        "occurred_at": _iso_utc(when),
        "usage": delta_usage,
    }


def _pi_usage(db, candidate, since, checkpoint=None):
    if not candidate.usage_path:
        return [], {}
    rows, next_state = _read_jsonl_chunk(candidate.usage_path, harness_root("pi"), checkpoint)
    events = []
    meta = next_state.setdefault("meta", {})
    current_model = meta.get("model") or candidate.model
    for line_no, obj in rows:
        if obj.get("type") == "model_change":
            prov, mid = obj.get("provider"), obj.get("modelId")
            if isinstance(prov, str) and isinstance(mid, str):
                current_model = _sanitize_model(f"{prov}/{mid}") or current_model
            continue
        if obj.get("type") != "message" or not isinstance(obj.get("message"), dict):
            continue
        msg = obj["message"]
        if msg.get("role") != "assistant" or msg.get("stopReason") == "aborted":
            continue
        prov, mid = msg.get("provider"), msg.get("model")
        if isinstance(prov, str) and isinstance(mid, str):
            current_model = _sanitize_model(f"{prov}/{mid}") or current_model
        elif isinstance(mid, str):
            current_model = _sanitize_model(mid) or current_model
        usage = msg.get("usage")
        if not isinstance(usage, dict) or not current_model:
            continue
        inp = _safe_int(usage.get("input", usage.get("input_tokens")))
        out = _safe_int(usage.get("output", usage.get("output_tokens")))
        if inp is None or out is None:
            continue
        cr = _safe_int(usage.get("cacheRead", usage.get("cache_read_tokens"))) or 0
        cw = _safe_int(usage.get("cacheWrite", usage.get("cache_write_tokens"))) or 0
        # Pi input is non-cached input tokens; fold cache into inclusive input_tokens.
        total_in = inp + cr + cw
        cost_obj = usage.get("cost")
        cost_usd = _safe_cost(cost_obj.get("total")) if isinstance(cost_obj, dict) else _safe_cost(usage.get("cost_usd"))
        req_key = obj.get("id") or f"line:{line_no}"
        when = msg.get("timestamp") or obj.get("timestamp")
        ev = _commit_harness_request(
            db, "pi", candidate, req_key, when, current_model,
            {"input_tokens": total_in, "output_tokens": out, "cache_read_tokens": cr, "cache_write_tokens": cw},
            cost_usd, since,
        )
        if ev:
            events.append(ev)
    if current_model:
        meta["model"] = current_model
    return events, next_state


def _opencode_usage(db, candidate, since, checkpoint=None):
    prev = checkpoint if isinstance(checkpoint, dict) else {}
    if not candidate.usage_path:
        return [], prev
    path = Path(candidate.usage_path)
    root = harness_root("opencode")
    events = []
    if path.suffix == ".db":
        conn = _open_sqlite_ro(path, root)
        if conn is None:
            return [], prev
        try:
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            session_version = _opencode_db_version(conn, tables, candidate.native_id)
            if "session_message" in tables:
                for r in conn.execute(
                    "SELECT id, data, time_created FROM session_message WHERE session_id = ? ORDER BY time_created ASC",
                    (candidate.native_id,),
                ):
                    data = _loads_dict(r["data"])
                    if data.get("role") != "assistant":
                        continue
                    counts = _opencode_token_counts(data.get("tokens"), version=data.get("version") or session_version)
                    if not counts:
                        continue
                    prov = data.get("providerID") or data.get("provider")
                    mid = data.get("modelID") or data.get("model")
                    model = _sanitize_model(f"{prov}/{mid}" if prov and mid else str(mid or ""))
                    cost_usd = _safe_cost(data.get("cost"))
                    ev = _commit_harness_request(
                        db, "opencode", candidate, f"v2:{r['id']}", r["time_created"], model,
                        counts, cost_usd, since,
                    )
                    if ev:
                        events.append(ev)
            if "part" in tables and "message" in tables:
                msg_models = {}
                for r in conn.execute("SELECT id, data, time_created FROM message WHERE session_id = ?", (candidate.native_id,)):
                    d = _loads_dict(r["data"])
                    prov, mid = d.get("providerID"), d.get("modelID")
                    msg_models[r["id"]] = (
                        _sanitize_model(f"{prov}/{mid}" if prov and mid else str(mid or "")),
                        r["time_created"],
                        d.get("version"),
                    )
                for r in conn.execute(
                    "SELECT id, message_id, data, time_created FROM part WHERE session_id = ? ORDER BY time_created ASC",
                    (candidate.native_id,),
                ):
                    d = _loads_dict(r["data"])
                    if d.get("type") != "step-finish":
                        continue
                    model, msg_ts, msg_ver = msg_models.get(r["message_id"], (None, r["time_created"], None))
                    counts = _opencode_token_counts(d.get("tokens"), version=msg_ver or session_version)
                    if not counts:
                        continue
                    cost_usd = _safe_cost(d.get("cost"))
                    ev = _commit_harness_request(
                        db, "opencode", candidate, f"v1:{r['id']}", r["time_created"] or msg_ts, model,
                        counts, cost_usd, since,
                    )
                    if ev:
                        events.append(ev)
        except sqlite3.Error:
            pass
        finally:
            conn.close()
    elif path.suffix == ".json":
        prev_saw_step_msg = prev.get("saw_step_msg") if isinstance(prev.get("saw_step_msg"), str) else None
        session_version, messages, next_state = _read_opencode_legacy_page(path, root, prev, include_meta=True)
        for msg_name, msg, parts, has_more_parts in messages:
            if msg.get("role") != "assistant":
                continue
            prov = msg.get("providerID") or msg.get("provider")
            mid = msg.get("modelID") or msg.get("model")
            model = _sanitize_model(f"{prov}/{mid}" if prov and mid else str(mid or ""))
            mtime = msg.get("time") if isinstance(msg.get("time"), dict) else {}
            msg_ts = mtime.get("completed") or mtime.get("created")
            ver = msg.get("version") or session_version
            saw_step = prev_saw_step_msg == msg_name
            for pidx, part in enumerate(parts):
                if part.get("type") != "step-finish":
                    continue
                counts = _opencode_token_counts(part.get("tokens"), version=ver)
                if not counts:
                    continue
                saw_step = True
                ptime = part.get("time") if isinstance(part.get("time"), dict) else {}
                pts = ptime.get("end") or ptime.get("start") or msg_ts
                step_id = part.get("id") or f"{msg.get('id')}:{pidx}"
                ev = _commit_harness_request(
                    db, "opencode", candidate, f"json:{step_id}",
                    pts, model, counts, _safe_cost(part.get("cost")), since,
                )
                if ev:
                    events.append(ev)
            if has_more_parts:
                if saw_step:
                    next_state["saw_step_msg"] = msg_name
            elif not saw_step:
                counts = _opencode_token_counts(msg.get("tokens"), version=ver)
                if counts:
                    ev = _commit_harness_request(
                        db, "opencode", candidate, f"json:{msg.get('id')}",
                        msg_ts, model, counts, _safe_cost(msg.get("cost")), since,
                    )
                    if ev:
                        events.append(ev)
        return events, next_state
    return events, prev


def _goose_usage(db, candidate, since, checkpoint=None):
    if not candidate.usage_path:
        return [], {}
    path = Path(candidate.usage_path)
    root = harness_root("goose")
    events = []
    if path.suffix == ".db":
        conn = _open_sqlite_ro(path, root)
        if conn is None:
            return [], checkpoint if isinstance(checkpoint, dict) else {}
        try:
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if "sessions" in tables:
                row = conn.execute("SELECT * FROM sessions WHERE id = ?", (candidate.native_id,)).fetchone()
                if row:
                    rdict = dict(row)
                    raw_in = rdict.get("accumulated_input_tokens")
                    if raw_in is None:
                        raw_in = rdict.get("input_tokens")
                    raw_out = rdict.get("accumulated_output_tokens")
                    if raw_out is None:
                        raw_out = rdict.get("output_tokens")
                    raw_cr = rdict.get("accumulated_cache_read_tokens")
                    if raw_cr is None:
                        raw_cr = rdict.get("cache_read_tokens")
                    raw_cw = rdict.get("accumulated_cache_write_tokens")
                    if raw_cw is None:
                        raw_cw = rdict.get("cache_write_tokens")
                    inp = _safe_int(raw_in)
                    out = _safe_int(raw_out)
                    cr = _safe_int(raw_cr)
                    cw = _safe_int(raw_cw)
                    model = _goose_session_model(rdict) or "goose/default"
                    raw_cost = next(
                        (rdict.get(k) for k in ("total_cost_usd", "cost_usd", "accumulated_cost") if rdict.get(k) is not None),
                        None,
                    )
                    cost_usd = _safe_cost(raw_cost)
                    created_dt = _parse_iso(rdict.get("created_at"))
                    if created_dt is None and "messages" in tables:
                        mcols = {r[1] for r in conn.execute("PRAGMA table_info(messages)")}
                        ts_col = "created_timestamp" if "created_timestamp" in mcols else ("timestamp" if "timestamp" in mcols else None)
                        if ts_col:
                            first_row = conn.execute(
                                f"SELECT min({ts_col}) AS first_ts FROM messages WHERE session_id = ?",
                                (candidate.native_id,),
                            ).fetchone()
                            if first_row:
                                created_dt = _parse_iso(first_row["first_ts"])
                    created_before_pairing = (
                        since is not None and created_dt is not None and created_dt.timestamp() < int(since)
                    )
                    if inp is not None and out is not None and (inp + out > 0):
                        counts = {"input_tokens": inp, "output_tokens": out}
                        if cr is not None:
                            counts["cache_read_tokens"] = cr
                        if cw is not None:
                            counts["cache_write_tokens"] = cw
                        ev = _commit_harness_request(
                            db, "goose", candidate, "session-total", rdict.get("updated_at") or rdict.get("created_at"),
                            model, counts, cost_usd, since,
                            seed_if_unseen=created_before_pairing,
                        )
                        if ev:
                            events.append(ev)
        except sqlite3.Error:
            pass
        finally:
            conn.close()
        return events, checkpoint if isinstance(checkpoint, dict) else {}
    else:
        rows, next_state = _read_jsonl_chunk(path, root, checkpoint)
        meta = next_state.setdefault("meta", {})
        model = _sanitize_model(meta.get("model") or candidate.model or "goose/default")
        for line_no, obj in rows:
            if isinstance(obj.get("model"), str):
                model = _sanitize_model(obj["model"]) or model
            usage = obj.get("usage") or obj.get("token_usage")
            if isinstance(usage, dict):
                inp = _safe_int(usage.get("input_tokens"))
                out = _safe_int(usage.get("output_tokens"))
                cr = _safe_int(usage.get("cache_read_tokens"))
                cw = _safe_int(usage.get("cache_write_tokens"))
                cost_usd = _safe_cost(usage.get("cost_usd") or obj.get("cost_usd"))
                if inp is not None and out is not None:
                    counts = {"input_tokens": inp, "output_tokens": out}
                    if cr is not None:
                        counts["cache_read_tokens"] = cr
                    if cw is not None:
                        counts["cache_write_tokens"] = cw
                    ev = _commit_harness_request(
                        db, "goose", candidate, obj.get("id") or f"line:{line_no}",
                        obj.get("timestamp") or obj.get("created"), model, counts, cost_usd, since,
                    )
                    if ev:
                        events.append(ev)
        if model:
            meta["model"] = model
        return events, next_state


def _cursor_usage(db, candidate, since):
    if not candidate.usage_path:
        return []
    conn = _open_sqlite_ro(candidate.usage_path, harness_root("cursor"))
    if conn is None:
        return []
    events = []
    try:
        meta_row = conn.execute("SELECT value FROM meta WHERE key = '0'").fetchone()
        if not meta_row:
            return []
        raw = meta_row["value"]
        if re.fullmatch(r"(?:[0-9a-fA-F]{2})+", raw):
            raw = bytes.fromhex(raw).decode("utf-8", errors="replace")
        agent = json.loads(raw)
        root_id = agent.get("latestRootBlobId") if isinstance(agent, dict) else None
        if not isinstance(root_id, str):
            return []
        root_row = conn.execute("SELECT data FROM blobs WHERE id = ?", (root_id,)).fetchone()
        if not root_row or not isinstance(root_row["data"], (bytes, bytearray)):
            return []
        blob_ids = _cursor_root_ids(bytes(root_row["data"]))
        created = agent.get("createdAt")
        for bid in blob_ids:
            brow = conn.execute("SELECT data FROM blobs WHERE id = ?", (bid,)).fetchone()
            if not brow:
                continue
            try:
                msg = json.loads(bytes(brow["data"]).decode("utf-8"))
            except (ValueError, UnicodeError):
                continue
            if not isinstance(msg, dict) or msg.get("role") != "assistant":
                continue
            opts = msg.get("providerOptions") if isinstance(msg.get("providerOptions"), dict) else {}
            cursor_opts = opts.get("cursor") if isinstance(opts.get("cursor"), dict) else {}
            usage = msg.get("usage") or cursor_opts.get("usage")
            if not isinstance(usage, dict):
                continue
            model = _sanitize_model(msg.get("model") or cursor_opts.get("model") or "cursor/default")
            inp = _safe_int(usage.get("input_tokens", usage.get("promptTokens")))
            out = _safe_int(usage.get("output_tokens", usage.get("completionTokens")))
            if inp is None or out is None:
                continue
            cr = _safe_int(usage.get("cache_read_tokens"))
            cw = _safe_int(usage.get("cache_write_tokens"))
            counts = {"input_tokens": inp, "output_tokens": out}
            if cr is not None:
                counts["cache_read_tokens"] = cr
            if cw is not None:
                counts["cache_write_tokens"] = cw
            cost_usd = _safe_cost(usage.get("cost_usd"))
            req_key = cursor_opts.get("requestId") or msg.get("id") or bid
            ev = _commit_harness_request(
                db, "cursor", candidate, req_key, msg.get("timestamp") or created, model, counts, cost_usd, since
            )
            if ev:
                events.append(ev)
    except (sqlite3.Error, ValueError):
        pass
    finally:
        conn.close()
    return events


def _antigravity_usage(db, candidate, since, checkpoint=None):
    if not candidate.usage_path:
        return [], {}
    rows, next_state = _read_jsonl_chunk(candidate.usage_path, harness_root("antigravity"), checkpoint)
    events = []
    meta = next_state.setdefault("meta", {})
    last_model = _sanitize_model(meta.get("model") or candidate.model)
    for line_no, obj in rows:
        rtype = obj.get("type")
        if rtype not in ("PLANNER_RESPONSE", "CHECKPOINT", "MODEL_RESPONSE"):
            continue
        model = _sanitize_model(obj.get("model")) or last_model
        if model:
            last_model = model
        model = model or "antigravity/default"
        inp = _safe_int(obj.get("input_tokens"))
        out = _safe_int(obj.get("output_tokens"))
        if inp is None or out is None:
            continue
        cr = _safe_int(obj.get("cache_read_tokens"))
        cw = _safe_int(obj.get("cache_write_tokens"))
        counts = {"input_tokens": inp, "output_tokens": out}
        if cr is not None:
            counts["cache_read_tokens"] = cr
        if cw is not None:
            counts["cache_write_tokens"] = cw
        cost_usd = _safe_cost(obj.get("cost_usd"))
        step = obj.get("step_index")
        req_key = f"step:{step}" if isinstance(step, int) else f"line:{line_no}"
        ev = _commit_harness_request(
            db, "antigravity", candidate, req_key, obj.get("created_at") or obj.get("timestamp"),
            model, counts, cost_usd, since,
        )
        if ev:
            events.append(ev)
    if last_model:
        meta["model"] = last_model
    return events, next_state


def _copilot_usage(db, candidate, since, checkpoint=None):
    if not candidate.usage_path:
        return [], {}
    rows, next_state = _read_jsonl_chunk(candidate.usage_path, harness_root("copilot"), checkpoint)
    events = []
    meta = next_state.setdefault("meta", {})
    seen_assistant_usage = bool(meta.get("seen_assistant_usage", False))
    for line_no, obj in rows:
        rtype = obj.get("type")
        data = obj.get("data") if isinstance(obj.get("data"), dict) else {}
        ts = obj.get("timestamp")
        if rtype == "assistant.usage":
            model = _sanitize_model(data.get("model") or "github-copilot/default")
            if model and "/" not in model:
                model = _sanitize_model(f"github-copilot/{model}")
            inp = _safe_int(data.get("inputTokens", data.get("input_tokens")))
            out = _safe_int(data.get("outputTokens", data.get("output_tokens")))
            if inp is None or out is None:
                continue
            cr = _safe_int(data.get("cacheReadTokens", data.get("cache_read_tokens")))
            cw = _safe_int(data.get("cacheWriteTokens", data.get("cache_write_tokens")))
            counts = {"input_tokens": inp, "output_tokens": out}
            if cr is not None:
                counts["cache_read_tokens"] = cr
            if cw is not None:
                counts["cache_write_tokens"] = cw
            seen_assistant_usage = True
            req_key = obj.get("id") or data.get("apiCallId") or f"usage:{line_no}"
            ev = _commit_harness_request(
                db, "copilot", candidate, req_key, ts, model, counts, _safe_cost(data.get("cost")), since
            )
            if ev:
                events.append(ev)
        elif rtype == "session.shutdown" and not seen_assistant_usage:
            metrics = data.get("modelMetrics")
            if isinstance(metrics, dict):
                items = list(metrics.items())
            elif isinstance(metrics, list):
                items = [(m.get("model"), m) for m in metrics if isinstance(m, dict)]
            else:
                items = []
            for mname, mdata in items:
                usage = mdata.get("usage") if isinstance(mdata, dict) else None
                if not isinstance(usage, dict):
                    continue
                model = _sanitize_model(mname or "github-copilot/default")
                if model and "/" not in model:
                    model = _sanitize_model(f"github-copilot/{model}")
                inp = _safe_int(usage.get("inputTokens", usage.get("input_tokens")))
                out = _safe_int(usage.get("outputTokens", usage.get("output_tokens")))
                if inp is None or out is None:
                    continue
                cr = _safe_int(usage.get("cacheReadTokens", usage.get("cache_read_tokens")))
                cw = _safe_int(usage.get("cacheWriteTokens", usage.get("cache_write_tokens")))
                counts = {"input_tokens": inp, "output_tokens": out}
                if cr is not None:
                    counts["cache_read_tokens"] = cr
                if cw is not None:
                    counts["cache_write_tokens"] = cw
                ev = _commit_harness_request(
                    db, "copilot", candidate, f"shutdown:{model}", ts, model, counts, _safe_cost(usage.get("cost")), since
                )
                if ev:
                    events.append(ev)
    meta["seen_assistant_usage"] = seen_assistant_usage
    return events, next_state


def extra_harness_usage_with_state(db, candidate, since, checkpoint=None):
    prev = checkpoint if isinstance(checkpoint, dict) else {}
    try:
        h = candidate.harness
        if h == "pi":
            return _pi_usage(db, candidate, since, prev)
        if h == "opencode":
            return _opencode_usage(db, candidate, since, prev)
        if h == "goose":
            return _goose_usage(db, candidate, since, prev)
        if h == "cursor":
            return _cursor_usage(db, candidate, since), prev
        if h == "antigravity":
            return _antigravity_usage(db, candidate, since, prev)
        if h == "copilot":
            return _copilot_usage(db, candidate, since, prev)
        return [], prev
    except (OSError, sqlite3.Error, ValueError, TypeError, AttributeError, UnicodeError, RecursionError, OverflowError):
        return [], prev


def extra_harness_usage(db, candidate, since):
    events, _ = extra_harness_usage_with_state(db, candidate, since, {})
    return events


# ---------------------------------------------------------------------------
# Session detail extraction for extra harnesses
# ---------------------------------------------------------------------------

def _make_tool(kind, call_id, text, name=None, error=None):
    cid = str(call_id) if call_id else sha256(f"{kind}:{name}:{text[:64]}".encode()).hexdigest()[:16]
    entry = {"type": kind, "tool_call_id": sha256(cid.encode("utf-8", "replace")).hexdigest(), "text": text or ""}
    if isinstance(name, str) and name:
        entry["tool_name"] = name
    if isinstance(error, bool):
        entry["is_error"] = error
    return entry


def _extract_pi_row(idx, obj):
    out = []
    if obj.get("type") != "message" or not isinstance(obj.get("message"), dict):
        return out
    msg = obj["message"]
    dt = _parse_iso(msg.get("timestamp") or obj.get("timestamp")) or datetime.now(timezone.utc)
    stamp = _iso_utc(dt)
    ident = obj.get("id") or f"pi:{idx}"
    role = msg.get("role")
    if role == "user":
        text = _text_of(msg.get("content"))
        if text.strip():
            out.append((stamp, ident, 0, {"type": "user", "text": text}))
    elif role == "toolResult":
        text = _text_of(msg.get("content"))
        out.append((
            stamp, ident, 0,
            _make_tool("tool_result", msg.get("toolCallId"), text, msg.get("toolName"), bool(msg.get("isError")) if "isError" in msg else None),
        ))
    elif role == "assistant":
        content = msg.get("content")
        if isinstance(content, str) and content.strip():
            out.append((stamp, ident, 0, {"type": "assistant", "text": content}))
        elif isinstance(content, list):
            for bidx, block in enumerate(content):
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and isinstance(block.get("text"), str) and block["text"].strip():
                    out.append((stamp, ident, bidx, {"type": "assistant", "text": block["text"]}))
                elif block.get("type") in ("toolCall", "tool_use"):
                    args = block.get("arguments", block.get("input", {}))
                    args_txt = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False, separators=(",", ":"))
                    out.append((stamp, ident, bidx, _make_tool("tool_call", block.get("id"), args_txt, block.get("name"))))
    return out


def _extract_pi_entries(candidate):
    rows = _read_jsonl_safe(candidate.usage_path, harness_root("pi"))
    out = []
    for idx, obj in enumerate(rows):
        out.extend(_extract_pi_row(idx, obj))
    return out


def _extract_opencode_entries(candidate):
    path = Path(candidate.usage_path)
    root = harness_root("opencode")
    out = []
    if path.suffix == ".json":
        _, messages = _read_opencode_legacy_messages(path, root)
        return _opencode_legacy_entries_from_messages(messages)
    if path.suffix != ".db":
        return out
    conn = _open_sqlite_ro(path, root)
    if conn is None:
        return out
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "session_message" in tables and "session_part" in tables:
            msgs = {
                r["id"]: (_loads_dict(r["data"]), r["time_created"])
                for r in conn.execute(
                    "SELECT id, data, time_created FROM session_message WHERE session_id = ? ORDER BY time_created ASC",
                    (candidate.native_id,),
                )
            }
            for r in conn.execute(
                "SELECT id, message_id, data, time_created FROM session_part WHERE session_id = ? ORDER BY time_created ASC, id ASC",
                (candidate.native_id,),
            ):
                mdata, mts = msgs.get(r["message_id"], ({}, r["time_created"]))
                role = mdata.get("role", "assistant")
                pdata = _loads_dict(r["data"])
                stamp = _iso_utc(_parse_iso(r["time_created"] or mts) or datetime.now(timezone.utc))
                ptype = pdata.get("type")
                if ptype == "text" and isinstance(pdata.get("text"), str) and pdata["text"].strip():
                    out.append((stamp, r["id"], 0, {"type": "user" if role == "user" else "assistant", "text": pdata["text"]}))
                elif ptype == "tool":
                    state = pdata.get("state") if isinstance(pdata.get("state"), dict) else {}
                    cid = pdata.get("callID") or r["id"]
                    tname = pdata.get("tool")
                    inp = state.get("input", pdata.get("input", {}))
                    inp_txt = inp if isinstance(inp, str) else json.dumps(inp, ensure_ascii=False, separators=(",", ":"))
                    out.append((stamp, r["id"], 0, _make_tool("tool_call", cid, inp_txt, tname)))
                    if "output" in state or "error" in state:
                        err = state.get("status") == "error" or bool(state.get("error"))
                        res_txt = str(state.get("error") if err else state.get("output", ""))
                        out.append((stamp, r["id"], 1, _make_tool("tool_result", cid, res_txt, tname, err)))
        elif "message" in tables and "part" in tables:
            msgs = {
                r["id"]: (_loads_dict(r["data"]), r["time_created"])
                for r in conn.execute(
                    "SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created ASC",
                    (candidate.native_id,),
                )
            }
            for r in conn.execute(
                "SELECT id, message_id, data, time_created FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC",
                (candidate.native_id,),
            ):
                mdata, mts = msgs.get(r["message_id"], ({}, r["time_created"]))
                role = mdata.get("role", "assistant")
                pdata = _loads_dict(r["data"])
                stamp = _iso_utc(_parse_iso(r["time_created"] or mts) or datetime.now(timezone.utc))
                ptype = pdata.get("type")
                if ptype == "text" and isinstance(pdata.get("text"), str) and pdata["text"].strip():
                    out.append((stamp, r["id"], 0, {"type": "user" if role == "user" else "assistant", "text": pdata["text"]}))
                elif ptype == "tool":
                    state = pdata.get("state") if isinstance(pdata.get("state"), dict) else {}
                    cid = pdata.get("callID") or r["id"]
                    tname = pdata.get("tool")
                    inp = state.get("input", pdata.get("input", {}))
                    inp_txt = inp if isinstance(inp, str) else json.dumps(inp, ensure_ascii=False, separators=(",", ":"))
                    out.append((stamp, r["id"], 0, _make_tool("tool_call", cid, inp_txt, tname)))
                    if "output" in state or "error" in state:
                        err = state.get("status") == "error" or bool(state.get("error"))
                        res_txt = str(state.get("error") if err else state.get("output", ""))
                        out.append((stamp, r["id"], 1, _make_tool("tool_result", cid, res_txt, tname, err)))
    except (sqlite3.Error, ValueError):
        pass
    finally:
        conn.close()
    return out


def _emit_goose_message(out, ident, role, content, ts):
    stamp = _iso_utc(_parse_iso(ts) or datetime.now(timezone.utc))
    if isinstance(content, str) and content.strip():
        out.append((stamp, ident, 0, {"type": "user" if role == "user" else "assistant", "text": content}))
        return
    if not isinstance(content, list):
        return
    for bidx, block in enumerate(content):
        if not isinstance(block, dict):
            continue
        btype = block.get("type")
        if btype == "text" and isinstance(block.get("text"), str) and block["text"].strip():
            out.append((stamp, ident, bidx, {"type": "user" if role == "user" else "assistant", "text": block["text"]}))
        elif btype in ("toolRequest", "tool_use", "tool_call"):
            tcall = block.get("toolCall") if isinstance(block.get("toolCall"), dict) else block
            val = tcall.get("value") if isinstance(tcall.get("value"), dict) else tcall
            args = val.get("arguments", val.get("input", {}))
            args_txt = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False, separators=(",", ":"))
            out.append((stamp, ident, bidx, _make_tool("tool_call", block.get("id") or val.get("id"), args_txt, val.get("name"))))
        elif btype in ("toolResponse", "tool_result"):
            tres = block.get("toolResult") if isinstance(block.get("toolResult"), dict) else block
            status = tres.get("status")
            err = status == "error" or bool(tres.get("isError") or block.get("is_error"))
            val = tres.get("value", tres.get("content", ""))
            txt = _text_of(val) if not isinstance(val, str) else val
            out.append((stamp, ident, bidx, _make_tool("tool_result", block.get("id") or block.get("tool_use_id"), txt, block.get("name"), err)))


def _extract_goose_row(idx, obj):
    out = []
    role = obj.get("role")
    if role in ("user", "assistant"):
        _emit_goose_message(out, obj.get("id") or f"goose:{idx}", role, obj.get("content"), obj.get("created") or obj.get("timestamp"))
    return out


def _extract_goose_entries(candidate):
    path = Path(candidate.usage_path)
    out = []
    root = harness_root("goose")
    if path.suffix == ".db":
        conn = _open_sqlite_ro(path, root)
        if conn is None:
            return out
        try:
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if "messages" in tables:
                cols = {r[1] for r in conn.execute("PRAGMA table_info(messages)")}
                content_col = "content_json" if "content_json" in cols else "content"
                ts_col = "created_timestamp" if "created_timestamp" in cols else ("timestamp" if "timestamp" in cols else "''")
                meta_col = "metadata_json" if "metadata_json" in cols else "NULL"
                for idx, r in enumerate(conn.execute(
                    f"SELECT id, role, {content_col} AS content, {ts_col} AS ts, {meta_col} AS metadata_json FROM messages WHERE session_id = ? ORDER BY id ASC",
                    (candidate.native_id,),
                )):
                    meta = _loads_dict(r["metadata_json"])
                    if meta.get("userVisible") is False:
                        continue
                    raw_c = r["content"]
                    try:
                        parsed = json.loads(raw_c) if isinstance(raw_c, str) and raw_c[:1] in ("[", "{") else raw_c
                    except ValueError:
                        parsed = raw_c
                    _emit_goose_message(out, f"goose:{r['id'] or idx}", r["role"] or "assistant", parsed, r["ts"])
        except sqlite3.Error:
            pass
        finally:
            conn.close()
    else:
        for idx, obj in enumerate(_read_jsonl_safe(path, root)):
            out.extend(_extract_goose_row(idx, obj))
    return out


def _extract_cursor_entries(candidate):
    conn = _open_sqlite_ro(candidate.usage_path, harness_root("cursor"))
    if conn is None:
        return []
    out = []
    try:
        meta_row = conn.execute("SELECT value FROM meta WHERE key = '0'").fetchone()
        if not meta_row:
            return []
        raw = meta_row["value"]
        if re.fullmatch(r"(?:[0-9a-fA-F]{2})+", raw):
            raw = bytes.fromhex(raw).decode("utf-8", errors="replace")
        agent = json.loads(raw)
        root_id = agent.get("latestRootBlobId") if isinstance(agent, dict) else None
        if not isinstance(root_id, str):
            return []
        root_row = conn.execute("SELECT data FROM blobs WHERE id = ?", (root_id,)).fetchone()
        if not root_row or not isinstance(root_row["data"], (bytes, bytearray)):
            return []
        blob_ids = _cursor_root_ids(bytes(root_row["data"]))
        base_stamp = _iso_utc(_parse_iso(agent.get("createdAt")) or datetime.now(timezone.utc))
        for bid in blob_ids:
            brow = conn.execute("SELECT data FROM blobs WHERE id = ?", (bid,)).fetchone()
            if not brow:
                continue
            try:
                msg = json.loads(bytes(brow["data"]).decode("utf-8"))
            except (ValueError, UnicodeError):
                continue
            if not isinstance(msg, dict):
                continue
            parsed_ts = _parse_iso(msg.get("timestamp"))
            stamp = _iso_utc(parsed_ts) if parsed_ts is not None else base_stamp
            role = msg.get("role")
            if role == "user":
                txt = _text_of(msg.get("content"))
                if txt.strip():
                    out.append((stamp, bid, 0, {"type": "user", "text": txt}))
            elif role == "assistant":
                content = msg.get("content")
                if isinstance(content, str) and content.strip():
                    out.append((stamp, bid, 0, {"type": "assistant", "text": content}))
                elif isinstance(content, list):
                    for bidx, part in enumerate(content):
                        if not isinstance(part, dict):
                            continue
                        if part.get("type") == "text" and isinstance(part.get("text"), str) and part["text"].strip():
                            out.append((stamp, bid, bidx, {"type": "assistant", "text": part["text"]}))
                        elif part.get("type") == "tool-call":
                            args = part.get("args", {})
                            args_txt = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False, separators=(",", ":"))
                            out.append((stamp, bid, bidx, _make_tool("tool_call", part.get("toolCallId"), args_txt, part.get("toolName"))))
            elif role == "tool":
                opts = msg.get("providerOptions") if isinstance(msg.get("providerOptions"), dict) else {}
                cursor_opts = opts.get("cursor") if isinstance(opts.get("cursor"), dict) else {}
                outcome = cursor_opts.get("highLevelToolCallResult") if isinstance(cursor_opts.get("highLevelToolCallResult"), dict) else {}
                is_err = outcome.get("isError") if isinstance(outcome.get("isError"), bool) else None
                for bidx, part in enumerate(msg.get("content") if isinstance(msg.get("content"), list) else []):
                    if not isinstance(part, dict) or part.get("type") != "tool-result":
                        continue
                    res = part.get("result")
                    txt = res if isinstance(res, str) else _text_of(part.get("experimental_content") or res)
                    out.append((stamp, bid, bidx, _make_tool("tool_result", part.get("toolCallId"), txt, part.get("toolName"), is_err)))
    except (sqlite3.Error, ValueError):
        pass
    finally:
        conn.close()
    return out


def _extract_antigravity_row(idx, obj, pending_calls):
    out = []
    rtype = obj.get("type")
    dt = _parse_iso(obj.get("created_at") or obj.get("timestamp")) or datetime.now(timezone.utc)
    stamp = _iso_utc(dt)
    ident = f"agy:{obj.get('step_index', idx)}"
    if rtype == "USER_INPUT":
        txt = _text_of(obj.get("content"))
        if txt.strip():
            out.append((stamp, ident, 0, {"type": "user", "text": txt}))
    elif rtype in ("PLANNER_RESPONSE", "ASSISTANT_RESPONSE", "MODEL_RESPONSE"):
        bidx = 0
        txt = _text_of(obj.get("response") or obj.get("content"))
        if txt.strip():
            out.append((stamp, ident, bidx, {"type": "assistant", "text": txt}))
            bidx += 1
        for tcall in obj.get("tool_calls") if isinstance(obj.get("tool_calls"), list) else []:
            if not isinstance(tcall, dict):
                continue
            tname = tcall.get("name") or "tool"
            cid = tcall.get("id") or f"{ident}:tc:{bidx}"
            args = tcall.get("args", tcall.get("arguments", {}))
            args_txt = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False, separators=(",", ":"))
            pending_calls.append([cid, tname])
            if len(pending_calls) > 64:
                del pending_calls[:-64]
            out.append((stamp, ident, bidx, _make_tool("tool_call", cid, args_txt, tname)))
            bidx += 1
    elif rtype in ("GENERIC", "TOOL_RESULT"):
        txt = _text_of(obj.get("content"))
        if txt.strip():
            if pending_calls:
                cid, tname = pending_calls.pop(0)
                err = obj.get("status") == "ERROR" or bool(obj.get("is_error"))
                out.append((stamp, ident, 0, _make_tool("tool_result", cid, txt, tname, err)))
            elif rtype == "TOOL_RESULT":
                out.append((stamp, ident, 0, _make_tool("tool_result", obj.get("tool_call_id") or ident, txt, obj.get("tool_name"))))
    return out


def _extract_antigravity_entries(candidate):
    rows = _read_jsonl_safe(candidate.usage_path, harness_root("antigravity"))
    out = []
    pending_calls = []
    for idx, obj in enumerate(rows):
        out.extend(_extract_antigravity_row(idx, obj, pending_calls))
    return out


def _extract_copilot_row(idx, obj, call_names):
    out = []
    rtype = obj.get("type")
    data = obj.get("data") if isinstance(obj.get("data"), dict) else {}
    stamp = _iso_utc(_parse_iso(obj.get("timestamp")) or datetime.now(timezone.utc))
    ident = obj.get("id") or f"copilot:{idx}"
    if rtype == "user.message":
        txt = _text_of(data.get("content") or data.get("text"))
        if txt.strip():
            out.append((stamp, ident, 0, {"type": "user", "text": txt}))
    elif rtype == "assistant.message":
        bidx = 0
        txt = _text_of(data.get("content") or data.get("text"))
        if txt.strip():
            out.append((stamp, ident, bidx, {"type": "assistant", "text": txt}))
            bidx += 1
        for treq in data.get("toolRequests") if isinstance(data.get("toolRequests"), list) else []:
            if not isinstance(treq, dict):
                continue
            cid = treq.get("toolCallId") or treq.get("id") or f"{ident}:tc:{bidx}"
            tname = treq.get("name") or "tool"
            call_names[cid] = tname
            if len(call_names) > 128:
                for old_key in list(call_names.keys())[:-128]:
                    call_names.pop(old_key, None)
            args = treq.get("arguments", {})
            args_txt = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False, separators=(",", ":"))
            out.append((stamp, ident, bidx, _make_tool("tool_call", cid, args_txt, tname)))
            bidx += 1
    elif rtype == "tool.execution_complete":
        cid = data.get("toolCallId") or data.get("id") or ident
        tname = data.get("toolName") or call_names.get(cid)
        res = data.get("result")
        txt = _text_of(res.get("content") if isinstance(res, dict) else res)
        err = (not data["success"]) if isinstance(data.get("success"), bool) else None
        out.append((stamp, ident, 0, _make_tool("tool_result", cid, txt, tname, err)))
    return out


def _extract_copilot_entries(candidate):
    rows = _read_jsonl_safe(candidate.usage_path, harness_root("copilot"))
    out = []
    call_names = {}
    for idx, obj in enumerate(rows):
        out.extend(_extract_copilot_row(idx, obj, call_names))
    return out


def extract_jsonl_row_entries(harness, line_no, obj, meta):
    if harness == "pi":
        return _extract_pi_row(line_no, obj)
    if harness == "goose":
        return _extract_goose_row(line_no, obj)
    if harness == "antigravity":
        pending = meta.setdefault("pending_calls", [])
        return _extract_antigravity_row(line_no, obj, pending)
    if harness == "copilot":
        names = meta.setdefault("call_names", {})
        return _extract_copilot_row(line_no, obj, names)
    return []


def extract_extra_entries(candidate):
    if not candidate.usage_path:
        return []
    try:
        h = candidate.harness
        if h == "pi":
            return _extract_pi_entries(candidate)
        if h == "opencode":
            return _extract_opencode_entries(candidate)
        if h == "goose":
            return _extract_goose_entries(candidate)
        if h == "cursor":
            return _extract_cursor_entries(candidate)
        if h == "antigravity":
            return _extract_antigravity_entries(candidate)
        if h == "copilot":
            return _extract_copilot_entries(candidate)
        return []
    except (OSError, sqlite3.Error, ValueError, TypeError, AttributeError, UnicodeError, RecursionError, OverflowError):
        return []
