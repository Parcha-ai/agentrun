"""Find native usage after pairing, including short-lived processes absent from the harness API."""
from contextlib import contextmanager
from datetime import datetime, timezone
from functools import lru_cache
import hashlib
import heapq
import json
import math
import os
from pathlib import Path
import stat
import time

from .codex_usage import MAX_COUNTER, MAX_READ_BYTES, valid_model
from .harnesses import harness_root


def native_root(harness):
    return harness_root(harness)


@contextmanager
def native_file(path, root):
    # Open every component under the configured root without following links, including
    # the final transcript. Opening nonblocking lets us reject FIFOs during fstat.
    relative = path.relative_to(root)
    if not relative.parts or '..' in relative.parts:
        raise ValueError('invalid_session_path')
    dir_flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
    directory = os.open(root, dir_flags)
    try:
        for component in relative.parts[:-1]:
            child = os.open(component, dir_flags, dir_fd=directory)
            os.close(directory)
            directory = child
        fd = os.open(relative.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    finally:
        os.close(directory)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            raise ValueError('invalid_session_file')
        yield handle, info


@lru_cache(maxsize=512)
def file_session(harness, path, root, signature):
    # The stat signature makes a concurrent append/replacement invalidate the entry.
    # Only the session identity, file path and cwd enter the in-memory cache.
    """Headers supply the session identity and exact native cwd used by the normal selection check."""
    try:
        with native_file(path, root) as (handle, info):
            if harness == 'codex':
                # Native session metadata is a single line and may contain a large tool catalog.
                lines = [handle.readline(MAX_READ_BYTES)]
            else:
                chunk = 64 * 1024
                lines = handle.read(chunk).splitlines()[:32]
                if info.st_size > chunk:
                    # A resumed session may start with another session's copied records.
                    handle.seek(-chunk, os.SEEK_END)
                    lines.extend(handle.read(chunk).splitlines()[1:])
        for line in lines:
            try:
                row = json.loads(line)
            except (ValueError, UnicodeError, RecursionError):
                continue
            if not isinstance(row, dict):
                continue
            if harness == 'codex':
                if row.get('type') != 'session_meta' or not isinstance(row.get('payload'), dict):
                    return None
                data = row['payload']
                return {'id': data.get('id'), 'cwd': data.get('cwd'), 'path': str(path)}
            if row.get('sessionId') == path.stem and isinstance(row.get('cwd'), str):
                return {'id': path.stem, 'cwd': row['cwd'], 'path': str(path)}
    except (OSError, ValueError):
        pass
    return None


def native_rows(harness, since, live_rows):
    root = native_root(harness)
    pattern = '*/*.jsonl' if harness == 'claude' else '*/*/*/rollout-*.jsonl'
    def recent():
        for path in root.glob(pattern):
            try:
                info = path.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISREG(info.st_mode) and info.st_mtime >= since:
                yield info.st_mtime_ns, path, (info.st_dev, info.st_ino, info.st_size)
    rows = {}
    for row in live_rows or []:
        if isinstance(row, dict):
            native = (row.get('sessionId') or row.get('id')) if harness == 'claude' else row.get('id')
            if isinstance(native, str):
                rows[native] = row
    # Match the observer's bounded discovery. Keep the most recently written sessions
    # first so that repeated polls of the old history never crowd out a new process.
    for mtime, path, signature in heapq.nlargest(256, recent()):
        row = file_session(harness, path, root, (mtime, *signature))
        if row and isinstance(row.get('id'), str):
            current = rows.setdefault(row['id'], row)
            if current.get('cwd') == row['cwd'] and not current.get('path'):
                current['path'] = str(path)
    return list(rows.values())


def claude_usage(db, candidate, since):
    """The same request appears on several content blocks. Commit only its new counters
    alongside the queue transaction, even across copied records, rotations and restarts."""
    if since is None or not candidate.usage_path:
        return []
    root = native_root('claude')
    path = Path(candidate.usage_path)
    try:
        if (path.stem != candidate.native_id or path.suffix != '.jsonl' or
                not path.is_relative_to(root) or path.resolve() != path):
            return []
    except (OSError, RuntimeError):
        return []
    events = []
    # Claude writes delegated requests into sidechain files below the owning session.
    paths = [path, *sorted((path.parent / path.stem / 'subagents').glob('agent-*.jsonl'))]
    budget = MAX_READ_BYTES
    for transcript in paths:
        if budget <= 0:
            break
        try:
            with native_file(transcript, root) as (handle, info):
                key = hashlib.sha256(os.fsencode(transcript.relative_to(root))).hexdigest()
                prior = db.execute('SELECT device,inode,offset,skipping FROM claude_offsets WHERE path=?', (key,)).fetchone()
                offset, skipping = (prior[2], bool(prior[3])) if prior and prior[:2] == (info.st_dev, info.st_ino) and prior[2] <= info.st_size else (0, False)
                if offset == info.st_size:
                    continue
                handle.seek(offset)
                data = handle.read(budget)
                budget -= len(data)
                # A partial trailing line is retried on the next poll. A single oversized
                # record is skipped in chunks; it must not permanently block later requests.
                end = data.rfind(b'\n') + 1
                if end:
                    complete = data[:end]
                    if skipping:
                        complete = complete[complete.index(b'\n') + 1:]
                    for line in complete.splitlines():
                        event = claude_record(db, line, candidate, since)
                        if event:
                            events.append(event)
                    offset += end
                    skipping = False
                elif len(data) == MAX_READ_BYTES:
                    offset += len(data)
                    skipping = True
                db.execute('INSERT OR REPLACE INTO claude_offsets VALUES (?,?,?,?,?,?)',
                           (key, candidate.id, info.st_dev, info.st_ino, offset, int(skipping)))
        except (OSError, ValueError):
            continue
    return events


def claude_record(db, line, candidate, since):
    try:
        record = json.loads(line)
    except (ValueError, UnicodeError, RecursionError):
        return None
    if (not isinstance(record, dict) or record.get('type') != 'assistant' or
            record.get('sessionId') != candidate.native_id or record.get('cwd') != candidate.project_path):
        return None
    message = record.get('message')
    if not isinstance(message, dict) or not valid_model(message.get('model')):
        return None
    usage, mid = message.get('usage'), message.get('id')
    # message.id identifies this response on every content block. requestId can
    # be absent on a resumed or compacted copy of the same response.
    if not isinstance(usage, dict) or not isinstance(mid, str) or not 0 < len(mid) <= 256:
        return None
    timestamp = record.get('timestamp')
    try:
        when = datetime.fromisoformat(timestamp.replace('Z', '+00:00')) if isinstance(timestamp, str) else None
        if when is None or when.tzinfo is None or when.timestamp() > time.time() + 300:
            return None
    except (ValueError, OverflowError, OSError):
        return None
    if not {'input_tokens', 'output_tokens'} <= usage.keys():
        return None
    cache = {'cache_read_tokens': 'cache_read_input_tokens', 'cache_write_tokens': 'cache_creation_input_tokens'}
    counts = {key: usage[key] for key in ('input_tokens', 'output_tokens')}
    counts.update({key: usage[native] for key, native in cache.items() if native in usage})
    if any(type(value) is not int or not 0 <= value <= MAX_COUNTER for value in counts.values()):
        return None
    counts['input_tokens'] += counts.get('cache_read_tokens', 0) + counts.get('cache_write_tokens', 0)
    if counts['input_tokens'] + counts['output_tokens'] > MAX_COUNTER:
        return None
    key = hashlib.sha256(mid.encode()).hexdigest()
    prior = db.execute('SELECT counts FROM claude_requests WHERE request=?', (key,)).fetchone()
    saved = json.loads(prior[0]) if prior else {}
    previous = saved.get('counts', saved)
    baseline = saved.get('baseline', {})
    prev_cost = saved.get('cost_usd')
    base_cost = saved.get('baseline_cost_usd', 0.0)
    for field, value in previous.items():
        counts[field] = max(counts.get(field, 0), value)
    if counts['input_tokens'] + counts['output_tokens'] > MAX_COUNTER:
        return None
    cost_val = record.get('costUSD') if isinstance(record.get('costUSD'), (int, float)) else (
        record.get('total_cost_usd') if isinstance(record.get('total_cost_usd'), (int, float)) else None
    )
    reported_cost = (
        round(float(cost_val), 8)
        if cost_val is not None and not isinstance(cost_val, bool) and math.isfinite(float(cost_val)) and 0 <= float(cost_val) <= 100_000
        else None
    )
    merged_cost = reported_cost
    if prev_cost is not None:
        merged_cost = max(merged_cost or 0.0, float(prev_cost))
    delta = {field: value - previous.get(field, 0) for field, value in counts.items()}
    delta_cost = round(max(0.0, merged_cost - float(prev_cost if prev_cost is not None else base_cost or 0.0)), 8) if merged_cost is not None else None
    cost_changed = delta_cost is not None and (prev_cost is None or delta_cost > 0)
    if not any(delta.values()) and not cost_changed:
        return None
    before_pairing = when.timestamp() < since
    if before_pairing and not saved.get('reported'):
        baseline = dict(counts)
        base_cost = merged_cost or 0.0
    state = {'counts': counts, 'baseline': baseline, 'reported': bool(saved.get('reported')) or not before_pairing}
    if merged_cost is not None:
        state['cost_usd'] = merged_cost
        state['baseline_cost_usd'] = base_cost
    db.execute('INSERT OR REPLACE INTO claude_requests VALUES (?,?,?)', (key, candidate.id, json.dumps(state)))
    if before_pairing:
        return None
    # A request that straddles enrollment may already have accrued input and
    # output. Absolute receipts cover only the part observed after consent.
    cumulative = {field: value - baseline.get(field, 0) for field, value in counts.items()}
    net_cost = round(max(0.0, merged_cost - float(base_cost or 0.0)), 8) if merged_cost is not None else None
    if cumulative['input_tokens'] + cumulative['output_tokens'] == 0 and not (net_cost is not None and net_cost > 0):
        return None
    for reading in (delta, cumulative):
        if reading.get('cache_read_tokens', 0) + reading.get('cache_write_tokens', 0) > reading['input_tokens']:
            reading.pop('cache_read_tokens', None)
            reading.pop('cache_write_tokens', None)
    req_cost = {'cost_usd': net_cost} if net_cost is not None else {}
    delta_cost_field = {'cost_usd': delta_cost} if delta_cost is not None else {}
    return {'record_key': key, 'request_usage': {'model': message['model'], **cumulative, **req_cost},
            'occurred_at': when.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z'),
            'usage': {'model': message['model'], **delta, **delta_cost_field}}
