"""Read explicitly approved text and tool traffic from a single native transcript."""

import copy
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re

from .native_usage import native_file, native_root
from .codex_usage import MAX_READ_BYTES
from .secret_redact import _WORD_EDGE, _cut, redact_shapes
from .reply_environment import SECRET_NAME, private_values
from .harnesses import (
    EXTRA_HARNESSES,
    _opencode_legacy_entries_from_messages,
    _read_opencode_legacy_page,
    extract_extra_entries,
    extract_jsonl_row_entries,
    harness_root,
    safe_open_file,
)

MAX_ENTRIES = 24
MAX_TEXT = 16384
MAX_TEXT_WIRE = 32000
MAX_PAGE_WIRE = 50000
# Codex emits harness instructions and environment records as user-role input.
CODEX_CONTEXT = re.compile(r"(?:#[^\n]*\n\s*)?<(environment_context|user_instructions|INSTRUCTIONS|turn_aborted|subagent_notification|skill|user_shell_command|user_action|recommended_plugins|codex_internal_context)(?:\s[^>]*)?>[\s\S]*?</\1>\s*")
CLAUDE_REMINDER = re.compile(r"<system-reminder>[\s\S]*?(?:</system-reminder>|$)")
SECRET_VALUE = re.compile(_WORD_EDGE + r"(?:Bearer\s+(?:[^\s\\\"',;}]|\\+(?:/|u00(?:2[bf]|3d)))+|(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|arc_|agk_)[\w./+=-]{8,}|AKIA[A-Z0-9]{16})", re.I)
SECRET_ASSIGNMENT = re.compile(r"""(?ix)(?<![\w.-])(["']?[\w.-]*(?:token|password|passwd|secret|api[_-]?key|private[_-]?key|access[_-]?key|authorization)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)""")
# The same name quoted inside a JSON string that holds JSON (`\"token\": \"...\"`), at any depth, up to its value.
ESCAPED_ASSIGNMENT = re.compile(r"""(?ix)(?<!\\)((\\{1,31})(["'])[\w.-]*(?:token|password|passwd|secret|api[_-]?key|private[_-]?key|access[_-]?key|authorization)\2\3\s*[:=]\s*)(?=\\*["']|[^\s,;}\[\]{"'\\])""")
ESCAPED_QUOTE = re.compile(r"""(?<!\\)(\\*)(["'])""")
BARE_VALUE = re.compile(r"""[^\s,;}\]"'\\]+""")
PRIVATE_KEY = re.compile(r'-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z ]+ )?PRIVATE KEY-----|$)')


def secret_values(credential, pass_env=()):
    values = {v for k, v in os.environ.items() if SECRET_NAME.search(k) and len(v) >= 6}
    if credential:
        values.add(credential)
    return private_values(pass_env, values)


def _cut_escaped(text):
    """``text`` with the value after each ESCAPED_ASSIGNMENT cut, its quotes kept so that the JSON around it still reads."""
    parts, at = [], 0
    for name in ESCAPED_ASSIGNMENT.finditer(text):
        start = name.end()
        opening = ESCAPED_QUOTE.match(text, start)
        if name.start() < at or (opening and len(opening[1]) < len(name[2])):  # inside a value, or its string ends here
            continue
        if opening is None:
            parts += [text[at:start], name[2], name[3], '[redacted]', name[2], name[3]]
            at = BARE_VALUE.match(text, start).end()
            continue
        depth, quote = len(opening[1]), opening[2]
        end = len(text)
        for found in ESCAPED_QUOTE.finditer(text, opening.end()):
            # A double quote with fewer backslashes ends a string around this one. A quote of the value's own has more
            # than the closing one; after backslashes that end the value, the closing one has a multiple more.
            more = len(found[1]) - depth
            if more < 0 and found[2] == '"':
                end = found.start()
                break
            if found[2] == quote and more % (2 * (depth + 1)) == 0:
                end = found.end() - depth - 1
                break
        parts += [text[at:opening.end()], '[redacted]']
        at = end
    return ''.join([*parts, text[at:]])


def clean(text, secrets):
    text = text.replace('\0', '\uFFFD').encode('utf-8', errors='replace').decode('utf-8')
    for value in secrets:
        if isinstance(value, re.Pattern):
            text = value.sub("[redacted]", text)
        else:
            text = text.replace(value, '[redacted]')
    text = _cut_escaped(SECRET_VALUE.sub(_cut, PRIVATE_KEY.sub('[redacted]', text)))
    text = SECRET_ASSIGNMENT.sub(r'\1"[redacted]"', text)
    # Every shape the connector ships (secret_shapes.json): URL passwords, Google keys, AgentRun keys and the rest.
    return redact_shapes(text)


def clipped(text):
    truncated = len(text) > MAX_TEXT
    text = text[:MAX_TEXT]
    if len(json.dumps(text)) > MAX_TEXT_WIRE:
        low, high = 0, len(text)
        while low < high:
            middle = (low + high + 1) // 2
            if len(json.dumps(text[:middle])) <= MAX_TEXT_WIRE:
                low = middle
            else:
                high = middle - 1
        return text[:low], True
    return text, truncated


def text_of(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return '\n'.join(b['text'] for b in value if isinstance(b, dict) and
                         b.get('type') in ('text', 'input_text', 'output_text') and isinstance(b.get('text'), str))
    return ''


def codex_user_text(text):
    rest = text.lstrip()
    position = 0
    while match := CODEX_CONTEXT.match(rest, position):
        position = match.end()
    return rest[position:] if position else text


def tool(kind, call, text, name=None, error=None):
    if not isinstance(call, str) or not call:
        return None
    detail = {'type': kind, 'tool_call_id': sha256(call.encode('utf-8', 'replace')).hexdigest(), 'text': text}
    if isinstance(name, str) and name:
        detail['tool_name'] = name
    if isinstance(error, bool):
        detail['is_error'] = error
    return detail


def entries(row, candidate):
    if candidate.harness == 'claude':
        kind, msg = row.get('type'), row.get('message')
        if (row.get('sessionId') != candidate.native_id or row.get('cwd') != candidate.project_path or
                kind not in ('user', 'assistant') or not isinstance(msg, dict) or msg.get('role', kind) != kind or
                row.get('isMeta') or row.get('isSidechain')):
            return
        content = msg.get('content')
        if isinstance(content, str):
            text = CLAUDE_REMINDER.sub('', content) if kind == 'user' else content
            if text.strip():
                yield {'type': kind, 'text': text}
        for block in content if isinstance(content, list) else []:
            if not isinstance(block, dict):
                continue
            if block.get('type') == 'text' and isinstance(block.get('text'), str):
                text = CLAUDE_REMINDER.sub('', block['text']) if kind == 'user' else block['text']
                if text.strip():
                    yield {'type': kind, 'text': text}
            elif kind == 'assistant' and block.get('type') == 'tool_use':
                yield tool('tool_call', block.get('id'), json.dumps(block.get('input', {}), ensure_ascii=False, separators=(',', ':')), block.get('name'))
            elif kind == 'user' and block.get('type') == 'tool_result':
                yield tool('tool_result', block.get('tool_use_id'), text_of(block.get('content')), error=block.get('is_error'))
        return
    p = row.get('payload')
    if row.get('type') != 'response_item' or not isinstance(p, dict):
        return
    kind = p.get('type')
    if kind == 'message' and p.get('role') in ('user', 'assistant'):
        content = p.get('content')
        if isinstance(content, list) and p['role'] == 'user':
            content = [{**b, 'text': codex_user_text(b['text'])} for b in content
                       if isinstance(b, dict) and isinstance(b.get('text'), str)]
            content = [b for b in content if b['text'].strip()]
        text = text_of(content)
        if text:
            yield {'type': p['role'], 'text': text}
    elif kind in ('function_call', 'custom_tool_call'):
        args = p.get('arguments') if kind == 'function_call' else p.get('input')
        yield tool('tool_call', p.get('call_id'), args if isinstance(args, str) else json.dumps(args, ensure_ascii=False), p.get('name'))
    elif kind in ('function_call_output', 'custom_tool_call_output'):
        output = p.get('output')
        text = text_of(output.get('content') if isinstance(output, dict) else output)
        error = not output['success'] if isinstance(output, dict) and isinstance(output.get('success'), bool) else None
        yield tool('tool_result', p.get('call_id'), text, error=error)


def digest(values):
    return sha256(json.dumps(values, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def anchor(file, cursor):
    # Detect a truncate-and-regrow on the same inode. Keep only a hash of the
    # bytes immediately preceding the cursor, never a plaintext transcript tail.
    offset = cursor['offset']
    file.seek(max(0, offset - 128))
    return sha256(file.read(min(offset, 128))).hexdigest()


def _prepare_extra_entry(candidate, ident, bidx, raw_detail, secrets):
    detail = dict(raw_detail)
    text, truncated = clipped(clean(detail.get('text', ''), secrets))
    detail['text'] = text
    if 'tool_name' in detail:
        detail['tool_name'] = clean(detail['tool_name'], secrets)[:256]
    if truncated:
        detail['truncated'] = True
    eid = digest([candidate.id, ident, bidx, detail])
    return eid, detail


def _read_extra_page(candidate, previous, secrets):
    """Incrementally emit redacted, bounded session entries for pi, opencode, goose, cursor, antigravity, copilot."""
    extracted = extract_extra_entries(candidate)
    if not extracted:
        return [], previous
    sent_ids = set(previous.get('sent_ids', []))
    pending_calls = list(previous.get('pending_calls', []))
    pending_set = set(pending_calls)
    max_position = int(previous.get('max_position', -1))
    start_idx = 0
    if previous.get('mode') == 'extra' and isinstance(previous.get('next_index'), int) and previous['next_index'] > 0:
        prev_idx = previous['next_index']
        anchor_id = previous.get('anchor_id')
        if anchor_id and prev_idx <= len(extracted):
            _, a_ident, a_bidx, a_raw = extracted[prev_idx - 1]
            a_eid, _ = _prepare_extra_entry(candidate, a_ident, a_bidx, a_raw, secrets)
            if a_eid == anchor_id:
                start_idx = prev_idx
        if start_idx == 0 and anchor_id:
            for scan_idx, (_, s_ident, s_bidx, s_raw) in enumerate(extracted):
                s_eid, _ = _prepare_extra_entry(candidate, s_ident, s_bidx, s_raw, secrets)
                if s_eid == anchor_id:
                    start_idx = scan_idx + 1
                    break
    batch = []
    size = 0
    new_sent = list(previous.get('sent_ids', []))
    last_idx = start_idx - 1
    last_eid = previous.get('anchor_id')
    full = False

    def try_emit(stamp, ident, bidx, raw_detail):
        nonlocal size, max_position, full
        eid, detail = _prepare_extra_entry(candidate, ident, bidx, raw_detail, secrets)
        if eid in sent_ids:
            return eid, False
        position = max_position + 1
        if position > (1 << 53) - 1:
            full = True
            return eid, False
        detail.update(entry_id=eid, position=position)
        item_size = len(json.dumps(detail)) + 1200
        if len(batch) >= MAX_ENTRIES or (batch and size + item_size > MAX_PAGE_WIRE):
            full = True
            return eid, False
        size += item_size
        batch.append((stamp, detail))
        sent_ids.add(eid)
        new_sent.append(eid)
        max_position = position
        tcid = detail.get('tool_call_id')
        if detail.get('type') == 'tool_call' and isinstance(tcid, str) and tcid and tcid not in pending_set:
            pending_calls.append(tcid)
            pending_set.add(tcid)
        elif detail.get('type') == 'tool_result' and isinstance(tcid, str) and tcid in pending_set:
            pending_set.discard(tcid)
            pending_calls[:] = [c for c in pending_calls if c != tcid]
        return eid, True

    # Mutable stores (e.g. OpenCode updating an existing tool part in place when a call completes)
    # can insert a tool_result before the anchor. Emit any matching results for pending tool calls first.
    if start_idx > 0 and pending_set:
        for idx in range(start_idx):
            stamp, ident, bidx, raw_detail = extracted[idx]
            if raw_detail.get('type') != 'tool_result':
                continue
            tcid = raw_detail.get('tool_call_id')
            if not isinstance(tcid, str) or tcid not in pending_set:
                continue
            try_emit(stamp, ident, bidx, raw_detail)
            if full:
                break

    if not full:
        for idx in range(start_idx, len(extracted)):
            stamp, ident, bidx, raw_detail = extracted[idx]
            eid, emitted = try_emit(stamp, ident, bidx, raw_detail)
            if full:
                break
            last_idx = idx
            last_eid = eid
            if not emitted:
                continue

    if not batch:
        return [], previous
    # Keep monotonic index + anchor ID alongside bounded dedup IDs so sessions past 4,096 entries never loop.
    state = {
        'mode': 'extra',
        'next_index': last_idx + 1,
        'anchor_id': last_eid,
        'sent_ids': new_sent[-4096:],
        'pending_calls': pending_calls[-256:],
        'max_position': max_position,
    }
    return batch, state


def _sanitize_jsonl_meta(meta, secrets):
    cleaned = {}
    pending = meta.get('pending_calls')
    if isinstance(pending, list):
        cleaned['pending_calls'] = [
            [str(item[0])[:128], clean(str(item[1]), secrets)[:256]]
            for item in pending[-64:]
            if isinstance(item, (list, tuple)) and len(item) == 2
        ]
    names = meta.get('call_names')
    if isinstance(names, dict):
        cleaned['call_names'] = {
            str(k)[:128]: clean(str(v), secrets)[:256]
            for k, v in list(names.items())[-128:]
        }
    return cleaned


def _read_extra_jsonl_page(candidate, previous, secrets):
    """Stream redacted entries with byte offsets for JSONL extra harnesses (pi, goose jsonl, antigravity, copilot)."""
    batch = []
    with safe_open_file(candidate.usage_path, harness_root(candidate.harness)) as (f, info):
        same = (
            previous.get('mode') == 'extra_jsonl'
            and (previous.get('device'), previous.get('inode')) == (info.st_dev, info.st_ino)
            and isinstance(previous.get('offset'), int)
            and 0 <= previous['offset'] <= info.st_size
            and (previous['offset'] == 0 or previous.get('anchor') == anchor(f, previous))
        )
        if same:
            state = copy.deepcopy(previous)
            state.setdefault('meta', {})
            state.setdefault('line', 0)
            state.setdefault('block', 0)
            state.setdefault('max_position', -1)
        else:
            state = {
                'mode': 'extra_jsonl',
                'device': info.st_dev,
                'inode': info.st_ino,
                'offset': 0,
                'block': 0,
                'line': 0,
                'max_position': int(previous.get('max_position', -1)),
                'meta': {},
            }
        f.seek(state['offset'])
        read = size = 0
        while read < MAX_READ_BYTES:
            offset, block, line_no = state['offset'], state['block'], state['line']
            raw = f.readline(MAX_READ_BYTES)
            read += len(raw)
            if not raw:
                break
            if not raw.endswith(b'\n'):
                if len(raw) == MAX_READ_BYTES:
                    state.update(offset=f.tell(), skipping=True, block=0)
                break
            next_offset = f.tell()
            if state.pop('skipping', False):
                state.update(offset=next_offset, block=0)
                continue
            try:
                row = json.loads(raw)
            except (ValueError, UnicodeError, RecursionError):
                state.update(offset=next_offset, line=line_no + 1, block=0)
                continue
            if not isinstance(row, dict):
                state.update(offset=next_offset, line=line_no + 1, block=0)
                continue
            meta_before = copy.deepcopy(state['meta'])
            entries = extract_jsonl_row_entries(candidate.harness, line_no, row, state['meta'])
            for entry_idx in range(block, len(entries)):
                stamp, ident, bidx, raw_detail = entries[entry_idx]
                eid, detail = _prepare_extra_entry(candidate, ident, bidx, raw_detail, secrets)
                position = state['max_position'] + 1
                if position > (1 << 53) - 1:
                    state.update(offset=offset, line=line_no, block=entry_idx, meta=_sanitize_jsonl_meta(meta_before, secrets))
                    state['anchor'] = anchor(f, state)
                    return batch, state
                detail.update(entry_id=eid, position=position)
                item_size = len(json.dumps(detail)) + 1200
                if len(batch) >= MAX_ENTRIES or (batch and size + item_size > MAX_PAGE_WIRE):
                    state.update(offset=offset, line=line_no, block=entry_idx, meta=_sanitize_jsonl_meta(meta_before, secrets))
                    state['anchor'] = anchor(f, state)
                    return batch, state
                size += item_size
                batch.append((stamp, detail))
                state['max_position'] = position
            state.update(offset=next_offset, line=line_no + 1, block=0)
        state['meta'] = _sanitize_jsonl_meta(state['meta'], secrets)
        state['anchor'] = anchor(f, state)
        return batch, state


def _read_opencode_legacy_details_page(candidate, previous, secrets):
    """Stream redacted entries across bounded legacy OpenCode JSON message/part pages."""
    is_same_mode = previous.get('mode') == 'opencode_legacy'
    legacy_cursor = dict(previous.get('legacy_cursor') or {}) if is_same_mode else {}
    entry_offset = int(previous.get('entry_offset', 0)) if is_same_mode else 0
    sent_ids = set(previous.get('sent_ids', []))
    new_sent = list(previous.get('sent_ids', []))
    max_position = int(previous.get('max_position', -1))

    _, messages, next_legacy = _read_opencode_legacy_page(
        Path(candidate.usage_path), harness_root('opencode'), legacy_cursor
    )
    extracted = _opencode_legacy_entries_from_messages(messages)
    start_idx = entry_offset if 0 <= entry_offset <= len(extracted) else 0
    batch = []
    size = 0
    consumed = start_idx
    full = False
    for idx in range(start_idx, len(extracted)):
        stamp, ident, bidx, raw_detail = extracted[idx]
        eid, detail = _prepare_extra_entry(candidate, ident, bidx, raw_detail, secrets)
        if eid in sent_ids:
            consumed = idx + 1
            continue
        position = max_position + 1
        if position > (1 << 53) - 1:
            full = True
            break
        detail.update(entry_id=eid, position=position)
        item_size = len(json.dumps(detail)) + 1200
        if len(batch) >= MAX_ENTRIES or (batch and size + item_size > MAX_PAGE_WIRE):
            full = True
            break
        size += item_size
        batch.append((stamp, detail))
        sent_ids.add(eid)
        new_sent.append(eid)
        max_position = position
        consumed = idx + 1

    if full and consumed < len(extracted):
        out_cursor = legacy_cursor
        out_offset = consumed
    else:
        out_cursor = next_legacy
        out_offset = 0

    if not batch and out_cursor == legacy_cursor and out_offset == entry_offset:
        return [], previous
    state = {
        'mode': 'opencode_legacy',
        'legacy_cursor': out_cursor,
        'entry_offset': out_offset,
        'sent_ids': new_sent[-4096:],
        'max_position': max_position,
    }
    return batch, state


def read_page(candidate, previous, secrets):
    """A cursor carries file identity, offset and next block. It never contains conversation content."""
    if not candidate.usage_path or not candidate.native_id or not candidate.project_path:
        return [], previous
    if candidate.harness in EXTRA_HARNESSES:
        try:
            if candidate.harness == 'opencode' and Path(candidate.usage_path).suffix == '.json':
                return _read_opencode_legacy_details_page(candidate, previous, secrets)
            if candidate.harness in ('pi', 'antigravity', 'copilot') or (
                candidate.harness == 'goose' and Path(candidate.usage_path).suffix != '.db'
            ):
                return _read_extra_jsonl_page(candidate, previous, secrets)
            return _read_extra_page(candidate, previous, secrets)
        except (OSError, ValueError, AttributeError, TypeError, RecursionError, OverflowError):
            return [], previous
    path = Path(candidate.usage_path)
    if candidate.harness == 'claude' and (path.stem != candidate.native_id or path.suffix != '.jsonl'):
        return [], previous
    batch = []
    try:
        with native_file(path, native_root(candidate.harness)) as (f, info):
            same = (previous.get('device'), previous.get('inode')) == (info.st_dev, info.st_ino) and previous['offset'] <= info.st_size
            same = same and previous.get('anchor') == anchor(f, previous)
            state = dict(previous) if same else {'device': info.st_dev, 'inode': info.st_ino, 'offset': 0, 'block': 0,
                                                   'base': previous.get('max_position', -1) + 1}
            if not same and candidate.harness == 'codex':
                f.seek(0)
                head = json.loads(f.readline(MAX_READ_BYTES))
                header = head.get('payload') or {}
                if head.get('type') != 'session_meta' or header.get('id') != candidate.native_id or header.get('cwd') != candidate.project_path:
                    return [], previous
                source = header.get('source')
                state['fork_replay'] = bool(header.get('forked_from_id') or header.get('parent_thread_id') or isinstance(source, dict) and source.get('subagent'))
            f.seek(state['offset'])
            read = size = 0
            while read < MAX_READ_BYTES:
                offset, block = state['offset'], state['block']
                raw = f.readline(MAX_READ_BYTES)
                read += len(raw)
                if not raw:
                    break
                if not raw.endswith(b'\n'):
                    if len(raw) == MAX_READ_BYTES:
                        state.update(offset=f.tell(), skipping=True, block=0)
                    break
                state.update(offset=f.tell(), block=0)
                if state.pop('skipping', False):
                    continue
                try:
                    row = json.loads(raw)
                    if not isinstance(row, dict):
                        continue
                    if candidate.harness == 'codex' and row.get('type') == 'session_meta':
                        header = row.get('payload')
                        state['other_session'] = not (isinstance(header, dict) and header.get('id') == candidate.native_id
                                                      and header.get('cwd') == candidate.project_path)
                        continue
                    if state.get('other_session'):
                        continue
                    at = datetime.fromisoformat(row['timestamp'].replace('Z', '+00:00'))
                    if at.tzinfo is None or at > datetime.now(timezone.utc) + timedelta(minutes=5):
                        continue
                except (KeyError, ValueError, AttributeError, UnicodeError, RecursionError):
                    continue
                if state.get('fork_replay'):
                    p = row.get('payload')
                    if isinstance(p, dict) and p.get('thread_id') == candidate.native_id:
                        state['fork_replay'] = False
                    else:
                        continue
                stamp = at.astimezone(timezone.utc).isoformat()
                blocks = entries(row, candidate)
                payload = row.get('payload')
                native = row.get('uuid') if candidate.harness == 'claude' else payload.get('id') if isinstance(payload, dict) else None
                fallback = None
                for idx, detail in enumerate(blocks):
                    if idx < block or not detail:
                        continue
                    position = state['base'] + offset * 65536 + idx
                    if position > (1 << 53) - 1:
                        return batch, state
                    # Native record and tool IDs survive compaction. Older messages
                    # have only a timestamp and content: preserve repeated identical
                    # simultaneous records using their occurrence at that timestamp.
                    identity = native or detail.get('tool_call_id')
                    if not identity:
                        fallback = fallback or digest(row)
                        counts = state.get('repeats', {}) if state.get('repeat_stamp') == stamp else {}
                        identity = [fallback, counts.get(fallback, 0)]
                    text, truncated = clipped(clean(detail['text'], secrets))
                    detail['text'] = text
                    if 'tool_name' in detail:
                        detail['tool_name'] = clean(detail['tool_name'], secrets)[:256]
                    if truncated:
                        detail['truncated'] = True
                    # Version the visible entry. A changed local redaction rule can
                    # yield a new version; an immutable ID always names one payload.
                    detail.update(entry_id=digest([candidate.id, identity, idx, detail]), position=position)
                    item_size = len(json.dumps(detail)) + 1200
                    if len(batch) >= MAX_ENTRIES or size + item_size > MAX_PAGE_WIRE:
                        state.update(offset=offset, block=idx)
                        state['anchor'] = anchor(f, state)
                        return batch, state
                    size += item_size
                    batch.append((stamp, detail))
                    state['max_position'] = position
                if fallback is not None:
                    state.update(repeat_stamp=stamp, repeats={**counts, fallback: counts.get(fallback, 0) + 1})
            state['anchor'] = anchor(f, state)
    except (OSError, ValueError, AttributeError, TypeError, RecursionError, OverflowError):
        return [], previous
    return batch, state
