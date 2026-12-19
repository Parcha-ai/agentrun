"""Outbound observation daemon. Source activity is independent from its heartbeat."""

import fcntl
import os
from pathlib import Path
import random
import re
import selectors
import select
import signal
import socket
import subprocess
import sys
import time

from .adapters import file_recency, observe, observe_harness
from .harnesses import ALL_HARNESSES, EXTRA_HARNESSES
from .network import APIError, request
from .queue import Queue, destination
from .replies import execute_reply
from .learning_association import discover_learning
from .session_details import clean, secret_values
from .setup_capture import capture_setup

LEASE_RENEWAL_SECONDS = 25.0
ON_DEMAND_DISCOVERY_WINDOW_SECONDS = 30 * 86400


def lock(directory):
    fd = os.open(directory / "daemon.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except BlockingIOError:
        os.close(fd)
        return None


def running(directory):
    fd = lock(directory)
    if fd is None:
        return True
    os.close(fd)
    return False


def status(state):
    queue = Queue(state.directory)
    try:
        return {"connector_id": state.data.get("connector_id"), "daemon": "running" if running(state.directory) else "stopped",
                "ingestion_mode": state.data.get("ingestion_mode", "polling"),
                "observing": state.data.get("observing", False), "queued_events": queue.count(), "dropped_events": queue.dropped(),
                "revocation_pending": state.data.get("revocation_pending", False),
                "reconnect_required": state.data.get("reconnect_required", False), "active_sources": len(state.data.get("selections", [])),
                "retry_after_seconds": state.data.get("retry_after_seconds", 0), "delivery_state": state.data.get("delivery_state", "unknown")}
    finally:
        queue.close()


def tick(state, queue, stopping=None):
    connection = tuple(state.data.get(key) for key in ("origin", "workspace_id", "connector_id", "credential"))
    heartbeat = state.heartbeat_epoch()
    api_origin, token = state.data["origin"], state.data["credential"]
    prefix = "/connectors/" + state.data["connector_id"]
    online = True
    usage_scope = None
    checked = getattr(queue, 'usage_capability_checked_at', None)
    if checked is not None and (checked == 0 or time.monotonic() - checked > 300):
        try:
            capabilities = request(api_origin, None, 'GET', '/connectors/capabilities?usage_ids=true')
            usage = capabilities.get('token_usage') or {}
            supported = usage.get('supported_harnesses', ['codex'])
            queue.usage_harnesses = {h for h in ALL_HARNESSES if h in supported} if usage.get('polling') is True and isinstance(supported, list) else set()
            queue.measurement_ids = usage.get('measurement_ids') is True
            if queue.measurement_ids and usage.get('cumulative_request') is not True:
                queue.usage_harnesses.discard('claude')
                for extra_h in EXTRA_HARNESSES:
                    queue.usage_harnesses.discard(extra_h)
            queue.usage_cost_enabled = usage.get('cost_usd') is True or capabilities.get('usage_cost') is True or capabilities.get('session_details') is True
            queue.session_labels_enabled = capabilities.get('session_labels') is True
            queue.project_identity_enabled = capabilities.get('project_identity') is True
            queue.session_details_enabled = capabilities.get('session_details') is True
            server_commands = capabilities.get('commands') is True or capabilities.get('session_replies') is True
            queue.commands_enabled = bool(state.data.get('allow_remote_commands') is True and server_commands)
            queue.learning_associations_enabled = (capabilities.get('cli_learning') or {}).get('session_association') is True
        except (APIError, OSError):
            queue.usage_harnesses = set()
            queue.usage_cost_enabled = False
            queue.session_labels_enabled = False
            queue.project_identity_enabled = False
            queue.session_details_enabled = False
            queue.commands_enabled = False
            queue.learning_associations_enabled = False
        queue.usage_capability_checked_at = time.monotonic()
    try:
        heartbeat_body = {"dropped_events": queue.dropped()}
        active_ids = sorted(getattr(queue, "active_command_ids", ()))
        if active_ids:
            heartbeat_body["active_command_ids"] = active_ids
        response = request(api_origin, token, "POST", prefix + "/heartbeat", heartbeat_body)
        if not state.accept_heartbeat(heartbeat, response, queue.retain_sources):
            return "connection_changed"
        usage_scope = response.get('usage_scope')
    except APIError as error:
        if error.status == 401:
            return revoked(state, connection)
        online = False
        if not retry(state, error, expected=heartbeat):
            return "connection_changed"
    except OSError:
        online = False
        if not retry(state, expected=heartbeat):
            return "connection_changed"
    if not state.data.get("observing"):
        return "observation_stopped"
    if getattr(queue, 'measurement_ids', False) and (not isinstance(usage_scope, str) or not re.fullmatch(r'[a-f0-9]{64}', usage_scope)):
        # The receiver supplies one canonical scope across the same workspace's aliases.
        # Leave native checkpoints and unacknowledged receipts intact until it answers.
        if online:
            state.apply_connection_epoch(state.heartbeat_epoch(), lambda _:
                {"delivery_state": "configuration_refresh_required", "retry_after_seconds": 5})
        return "usage_scope_unavailable"
    # Discovery may refresh State while another enrollment publishes. Its candidates
    # still belong to this immutable consent, never to the refreshed revision.
    epoch = state.heartbeat_epoch()
    selected = epoch["selections"]
    if stopping is not None and stopping():
        return "observation_stopped"
    usage_harnesses = getattr(queue, 'usage_harnesses', set())
    since = {}
    detail_enabled = getattr(queue, 'session_details_enabled', False)
    sources = {source['source_id'] for source in selected if source['harness'] in usage_harnesses or
               (detail_enabled and source.get('share_session_details') is True)}
    if sources:
        def enable(_latest):
            queue.begin_usage(sources, time.time())
            since.update(queue.usage_sources())
        if not state.apply_connection_epoch(epoch, enable):
            return "connection_changed"
    usage_since = {}
    for source in selected:
        harness = source['harness']
        if source['source_id'] in sources:
            start = since[source['source_id']]
            usage_since[harness] = min(start, usage_since.get(harness, start))
    candidates = observe(state, stopping=stopping, usage_since=usage_since)
    learning_reports = {}
    detail_sessions = []
    session_locations = _session_locations_from_candidates(candidates)
    if getattr(queue, 'learning_associations_enabled', False):
        cache = {}
        for candidate in candidates:
            if stopping is not None and stopping():
                return "observation_stopped"
            learning_reports[candidate.id] = discover_learning(candidate, api_origin, cache)

    def enqueue(latest):
        # A failed session can still have final counters since its last poll.
        # Keep reading its checkpointed tail while selected, under the same
        # 32 MiB rotating budget as the loaded sessions.
        eligible = [candidate.id for candidate in candidates if candidate.harness in usage_harnesses and getattr(candidate, 'usage_path', None)]
        cursor = getattr(queue, 'usage_cursor', 0) % max(1, len(eligible))
        selected_usage = set((eligible[cursor:] + eligible[:cursor])[:32])
        queue.usage_cursor = cursor + 32
        for candidate in candidates:
            matching = [source for source in selected if source["harness"] == candidate.harness and
                        ((source["mode"] == "session" and source["external_session_id"] == candidate.id) or
                         (source["include_future_sessions"] and (source["mode"] == "harness" or
                          (source["mode"] == "project" and source["source_id"] == candidate.project_id))))]
            if matching:
                source = matching[0]
                detail_source = next((item for item in matching if item.get('share_session_details') is True), None)
                if detail_source and detail_enabled:
                    record = candidate
                    if not getattr(record, 'usage_path', None) and detail_source['mode'] == 'session':
                        saved = state.data.get('detail_files', {}).get(record.id)
                        if saved:
                            record = candidate.model_copy(update=saved)
                    if getattr(record, 'usage_path', None):
                        detail_sessions.append((detail_source['source_id'], record))
                options = {}
                if candidate.id in selected_usage:
                    options.update(collect_usage=True, collect_cost=getattr(queue, 'usage_cost_enabled', False),
                                   since=min(since[item['source_id']] for item in matching))
                    if getattr(queue, 'measurement_ids', False):
                        options['usage_workspace'] = usage_scope
                if getattr(queue, 'session_labels_enabled', False) and detail_source is not None:
                    options['collect_labels'] = True
                if getattr(queue, 'project_identity_enabled', False):
                    options['collect_project_identity'] = True
                if candidate.id in learning_reports:
                    options.update(cli_learning=learning_reports[candidate.id], connector_id=epoch['connector_id'])
                queue.observe(source["source_id"], candidate, **options)
        return _merge_session_locations(latest, session_locations)

    if not state.apply_connection_epoch(epoch, enqueue):
        return "connection_changed"
    if stopping is not None and stopping():
        return "observation_stopped"
    if not online:
        return "queued"
    try:
        deadline = time.monotonic() + 10
        for _ in range(20):
            if time.monotonic() >= deadline:
                break
            events = []

            def batch(_latest):
                events.extend(queue.batch())

            if not state.apply_connection_epoch(epoch, batch):
                return "connection_changed"
            if not events:
                break
            accepted = request(api_origin, token, "POST", prefix + "/events",
                               {"selections_revision": epoch["selections_revision"], "events": events})
            sent = {event["event_id"] for event in events}
            acknowledged = sent.intersection(accepted["accepted_event_ids"])
            if not state.apply_connection_epoch(epoch, lambda _latest: queue.acknowledge(acknowledged)):
                return "connection_changed"
            if not acknowledged:
                break
        details_pending = False
        if detail_sessions and not queue.count():
            detail_status = deliver_details(state, queue, epoch, detail_sessions, stopping)
            if detail_status is None:
                return "connection_changed"
            details_pending = detail_status == "pending"
        if getattr(queue, 'commands_enabled', False) and epoch.get('allow_remote_commands') is True:
            ran_commands = process_commands(state, queue, epoch, stopping)
            if ran_commands is None:
                return "connection_changed"
            if ran_commands:
                # Immediately observe & flush updated native transcripts and usage after a reply executes.
                post_candidates = observe(state, stopping=stopping, usage_since=usage_since)
                post_details = []
                post_locations = _session_locations_from_candidates(post_candidates)
                def post_enqueue(latest):
                    for candidate in post_candidates:
                        matching = [source for source in selected if source["harness"] == candidate.harness and
                                    ((source["mode"] == "session" and source["external_session_id"] == candidate.id) or
                                     (source["include_future_sessions"] and (source["mode"] == "harness" or
                                      (source["mode"] == "project" and source["source_id"] == candidate.project_id))))]
                        if matching:
                            source = matching[0]
                            detail_source = next((item for item in matching if item.get('share_session_details') is True), None)
                            if detail_source and detail_enabled and getattr(candidate, 'usage_path', None):
                                post_details.append((detail_source['source_id'], candidate))
                            opts = {}
                            if candidate.harness in usage_harnesses and getattr(candidate, 'usage_path', None):
                                opts.update(collect_usage=True, collect_cost=getattr(queue, 'usage_cost_enabled', False),
                                            since=min(since[item['source_id']] for item in matching))
                                if getattr(queue, 'measurement_ids', False):
                                    opts['usage_workspace'] = usage_scope
                            queue.observe(source["source_id"], candidate, **opts)
                    return _merge_session_locations(latest, post_locations)
                if state.apply_connection_epoch(epoch, post_enqueue):
                    for _ in range(10):
                        ev = []
                        if not state.apply_connection_epoch(epoch, lambda _latest: ev.extend(queue.batch())):
                            return "connection_changed"
                        if not ev:
                            break
                        ack = request(api_origin, token, "POST", prefix + "/events",
                                      {"selections_revision": epoch["selections_revision"], "events": ev})
                        acknowledged = {e["event_id"] for e in ev}.intersection(ack["accepted_event_ids"])
                        if not state.apply_connection_epoch(epoch, lambda _latest: queue.acknowledge(acknowledged)):
                            return "connection_changed"
                        if not acknowledged:
                            break
                    if post_details and not queue.count():
                        post_detail_status = deliver_details(state, queue, epoch, post_details, stopping)
                        if post_detail_status is None:
                            return "connection_changed"
                        if post_detail_status == "pending":
                            details_pending = True
        delivery = []

        def finished(_latest):
            delivery.append("queued" if queue.count() or details_pending else "delivered")
            return {"retry_after_seconds": 0, "failures": 0, "delivery_state": delivery[0]}

        if not state.apply_connection_epoch(epoch, finished):
            return "connection_changed"
        return delivery[0]
    except APIError as error:
        if error.status == 401:
            return revoked(state, connection)
        if not retry(state, error, expected=epoch):
            return "connection_changed"
        return "queued"
    except OSError:
        if not retry(state, expected=epoch):
            return "connection_changed"
        return "queued"


def deliver_details(state, queue, epoch, sessions, stopping):
    # Each accepted page advances one file independently. Round robin keeps a long
    # conversation from starving a newly attached session or blocking heartbeat refresh.
    cursor = getattr(queue, 'detail_cursor', 0) % len(sessions)
    pending = sessions[cursor:] + sessions[:cursor]
    secrets = secret_values(epoch['credential'])
    deadline = time.monotonic() + 10
    for _ in range(20):
        if not pending or time.monotonic() >= deadline or stopping and stopping():
            break
        source, candidate = pending.pop(0)
        queue.detail_cursor = getattr(queue, 'detail_cursor', 0) + 1
        if not state.apply_connection_epoch(epoch, lambda _: None):
            return None
        events, after = queue.detail_page(source, candidate, secrets)
        if after is None:
            continue
        if events:
            if not state.apply_connection_epoch(epoch, lambda _: None):
                return None
            ack = request(epoch['origin'], epoch['credential'], 'POST', '/connectors/' + epoch['connector_id'] + '/events',
                          {'selections_revision': epoch['selections_revision'], 'events': events})
            if set(ack['accepted_event_ids']) != {event['event_id'] for event in events}:
                raise OSError('partial_session_details_acknowledgement')
        if not state.apply_connection_epoch(epoch, lambda _: queue.accept_detail_page(source, candidate.id, after)):
            return None
        pending.append((source, candidate))
    return "pending" if pending else "delivered"


def _candidate_recency_key(index, candidate, now):
    ts = getattr(candidate, "updated_at", None)
    if not isinstance(ts, (int, float)) or isinstance(ts, bool):
        ts = None
    if ts is None:
        ts = file_recency(getattr(candidate, "usage_path", None))
    if ts is None:
        ts = now if getattr(candidate, "activity", None) in ("working", "waiting_input") else -1.0
    return (float(ts), -index)


def _session_locations_from_candidates(candidates):
    locations = {}
    now = time.time()
    # Order oldest-to-newest by actual session recency (falling back to adapter order) so
    # reversed() resolves the most recent session first and the 512-entry cap evicts oldest.
    ordered = sorted(
        ((_candidate_recency_key(index, candidate, now), candidate) for index, candidate in enumerate(candidates)),
        key=lambda item: item[0],
    )
    for recency, candidate in ordered:
        native_id = getattr(candidate, "native_id", None)
        project_path = getattr(candidate, "project_path", None)
        usage_path = getattr(candidate, "usage_path", None)
        if native_id and (project_path or usage_path):
            locations[candidate.id] = {
                "harness": candidate.harness,
                "native_id": native_id,
                "project_id": getattr(candidate, "project_id", None),
                "project_path": project_path,
                "usage_path": usage_path,
                "model": getattr(candidate, "model", None),
                "display_name": getattr(candidate, "display_name", None),
                "updated_at": recency[0],
            }
    return locations


def _merge_session_locations(latest, session_locations):
    if not session_locations:
        return None
    existing = latest.get("session_locations") or {}
    merged = dict(existing)
    for sid, loc in session_locations.items():
        merged.pop(sid, None)
        merged[sid] = loc
    # A poll may observe only a subset of cached sessions. Re-sort the complete cache so
    # re-observing an older session cannot move it after a newer session and make it win.
    merged = dict(sorted(
        merged.items(),
        key=lambda item: (
            float(item[1].get("updated_at"))
            if isinstance(item[1], dict)
            and isinstance(item[1].get("updated_at"), (int, float))
            and not isinstance(item[1].get("updated_at"), bool)
            else -1.0
        ),
    ))
    if len(merged) > 512:
        for stale_key in list(merged.keys())[:-512]:
            merged.pop(stale_key, None)
    if list(merged.items()) != list(existing.items()):
        return {"session_locations": merged}
    return None


def _selection_allows_session(selections, harness, external_session_id, loc):
    if not isinstance(loc, dict) or loc.get("harness") != harness:
        return False
    project_id = loc.get("project_id")
    for source in selections:
        if source.get("harness") != harness:
            continue
        mode = source.get("mode")
        if mode == "session" and external_session_id and source.get("external_session_id") == external_session_id:
            return True
        if source.get("include_future_sessions") is True:
            if mode == "harness":
                return True
            if mode == "project" and project_id and source.get("source_id") == project_id:
                return True
    return False


def _selection_allows_harness_run(selections, harness, project_id=None):
    return any(
        source.get("harness") == harness
        and (
            source.get("mode") == "harness"
            or (project_id and source.get("mode") == "project" and source.get("source_id") == project_id)
        )
        and source.get("include_future_sessions") is True
        for source in selections
    )


def _has_valid_project_dir(loc):
    path = loc.get("project_path") if isinstance(loc, dict) else None
    return isinstance(path, str) and bool(path) and Path(path).is_dir()


def _selection_can_authorize_capture(selections, harness, external_session_id):
    if not isinstance(harness, str) or harness not in ALL_HARNESSES:
        return False
    if external_session_id:
        return any(
            source.get("harness") == harness
            and (
                (source.get("mode") == "session" and source.get("external_session_id") == external_session_id)
                or (source.get("include_future_sessions") is True and source.get("mode") in ("harness", "project"))
            )
            for source in selections
        )
    return any(source.get("harness") == harness for source in selections)


def _selection_shares_project_name(selections, harness, external_session_id, project_id):
    """Only share a folder-derived project name when the matching local selection opted in."""
    for source in selections:
        if source.get("harness") != harness or source.get("share_session_details") is not True:
            continue
        mode = source.get("mode")
        if mode == "harness":
            return True
        if mode == "project" and source.get("source_id") == project_id:
            return True
        if mode == "session" and source.get("external_session_id") == external_session_id:
            return True
    return False


def _resolve_subscribed_project_target(state, selections, harness, project_id=None):
    """Resolve an authorized project directory directly from --subscribe-project selections."""
    requested_project_id = project_id
    projects = state.data.get("projects", {})
    if not isinstance(projects, dict):
        return None
    prefix = f"{harness}:"
    cwd_by_project_id = {}
    for key, saved_project_id in projects.items():
        if isinstance(key, str) and key.startswith(prefix) and isinstance(saved_project_id, str):
            cwd_by_project_id[saved_project_id] = key[len(prefix):]
    for source in reversed(selections):
        if (
            source.get("harness") == harness
            and source.get("mode") == "project"
            and source.get("include_future_sessions") is True
            and (requested_project_id is None or source.get("source_id") == requested_project_id)
        ):
            selected_project_id = source.get("source_id")
            cwd = cwd_by_project_id.get(selected_project_id)
            if isinstance(cwd, str) and bool(cwd) and Path(cwd).is_dir():
                return {
                    "harness": harness,
                    "project_id": selected_project_id,
                    "project_path": cwd,
                }
    return None


def _resolve_session_target(state, selections, harness, external_session_id, *, project_id=None, require_project_dir=False):
    """Look up an authorized local target (native_id, project_path, usage_path, model) within epoch selections."""
    locations = state.data.get("session_locations", {})
    detail_files = state.data.get("detail_files", {})
    if external_session_id:
        loc = locations.get(external_session_id)
        if not isinstance(loc, dict):
            saved = detail_files.get(external_session_id)
            if isinstance(saved, dict):
                if saved.get("harness") == harness:
                    loc = saved
                elif "harness" not in saved and any(
                    s.get("harness") == harness and s.get("mode") == "session" and s.get("external_session_id") == external_session_id
                    for s in selections
                ):
                    loc = {**saved, "harness": harness}
        if not _selection_allows_session(selections, harness, external_session_id, loc):
            return None
        if require_project_dir and not _has_valid_project_dir(loc):
            return None
        return loc

    # Harness-level lookup: prefer most recently seen authorized session of this harness.
    for mapping in (locations, detail_files):
        for sid, raw in reversed(list(mapping.items())):
            if not isinstance(raw, dict):
                continue
            loc = raw
            if "harness" not in loc and mapping is detail_files and any(
                s.get("harness") == harness and s.get("mode") == "session" and s.get("external_session_id") == sid
                for s in selections
            ):
                loc = {**loc, "harness": harness}
            if not _selection_allows_session(selections, harness, sid, loc):
                continue
            if project_id is not None and loc.get("project_id") != project_id:
                continue
            if require_project_dir and not _has_valid_project_dir(loc):
                continue
            return loc
    return None


def process_commands(state, queue, epoch, stopping=None):
    """Lease and execute queued interactive commands (reply, start_session, capture_setup).

    Returns True if at least one reply/start command ran, False if none ran, or None if connection changed.
    """
    if epoch.get("allow_remote_commands") is not True:
        return False
    if stopping is not None and stopping():
        return False
    prefix = "/connectors/" + epoch["connector_id"]
    try:
        polled = request(epoch["origin"], epoch["credential"], "POST", prefix + "/commands/poll", {"limit": 4})
    except APIError as error:
        if error.status in {404, 405, 501}:
            queue.commands_enabled = False
            return False
        raise
    commands = polled.get("commands") if isinstance(polled, dict) else None
    if not isinstance(commands, list) or not commands:
        return False

    selections = epoch.get("selections") or []
    secrets = secret_values(epoch["credential"])
    connection = tuple(epoch.get(key) for key in ("origin", "workspace_id", "connector_id", "credential"))
    active_ids = getattr(queue, "active_command_ids", None)
    if active_ids is None:
        active_ids = set()
        queue.active_command_ids = active_ids

    def post_complete(cmd_id, lease_id, result_payload):
        try:
            request(
                epoch["origin"],
                epoch["credential"],
                "POST",
                f"{prefix}/commands/{cmd_id}/complete",
                {**result_payload, "lease_id": lease_id},
            )
        except APIError as error:
            if error.status == 401:
                raise
        except OSError:
            pass

    ran_turn = False
    for cmd in commands:
        if stopping is not None and stopping():
            break
        if not state.apply_connection_epoch(epoch, lambda _: None):
            return None
        cmd_id = cmd.get("command_id")
        lease_id = cmd.get("lease_id")
        kind = cmd.get("kind")
        harness = cmd.get("harness")
        ext_session = cmd.get("external_session_id")
        project_id = cmd.get("project_id")
        if not isinstance(cmd_id, str) or not isinstance(lease_id, str):
            continue

        if kind == "capture_setup":
            if not _selection_can_authorize_capture(selections, harness, ext_session):
                post_complete(cmd_id, lease_id, {"status": "failed", "error": "Command target is not authorized by local selections."})
                continue
            target = _resolve_session_target(
                state, selections, harness, ext_session, project_id=project_id, require_project_dir=True
            )
            if target is None:
                discovered, _ = observe_harness(
                    state,
                    harness,
                    selections=selections,
                    stopping=stopping,
                    since=time.time() - ON_DEMAND_DISCOVERY_WINDOW_SECONDS,
                    persist_poll_state=False,
                )
                if stopping is not None and stopping():
                    break
                discovered_locations = _session_locations_from_candidates(discovered)
                if not state.apply_connection_epoch(
                    epoch,
                    lambda latest: _merge_session_locations(latest, discovered_locations),
                ):
                    return None
                target = _resolve_session_target(
                    state, selections, harness, ext_session, project_id=project_id, require_project_dir=True
                )
            if target is None and not ext_session:
                target = _resolve_subscribed_project_target(state, selections, harness, project_id)
            if target is None:
                if ext_session:
                    explicit_session = any(
                        source.get("harness") == harness
                        and source.get("mode") == "session"
                        and source.get("external_session_id") == ext_session
                        for source in selections
                    )
                    authorized_without_dir = (
                        explicit_session
                        or _resolve_session_target(
                            state, selections, harness, ext_session, project_id=project_id, require_project_dir=False
                        ) is not None
                    )
                    known_other_harness = any(
                        isinstance(loc, dict) and loc.get("harness") != harness
                        for loc in (
                            state.data.get("session_locations", {}).get(ext_session),
                            state.data.get("detail_files", {}).get(ext_session),
                        )
                    ) or any(
                        isinstance(key, str) and not key.startswith(f"{harness}:") and value == ext_session
                        for key, value in state.data.get("identities", {}).items()
                    )
                    if authorized_without_dir:
                        err = "No local project directory is available for this session yet. Start or resume a session in your project and retry setup capture."
                    elif _selection_allows_harness_run(selections, harness, project_id) and not known_other_harness:
                        err = "No active or recent local session with a project directory was found for this harness yet. Start a session in your project and retry setup capture."
                    else:
                        err = "Command target is not authorized by local selections."
                else:
                    err = "No active or recent local session with a project directory was found for this harness yet. Start a session in your project and retry setup capture."
                post_complete(cmd_id, lease_id, {"status": "failed", "error": err})
                continue
            active_ids.add(cmd_id)
            try:
                share_project_name = _selection_shares_project_name(
                    selections, harness, ext_session, target.get("project_id") or project_id
                )
                bundle = capture_setup(
                    harness,
                    project_path=target.get("project_path"),
                    fallback_model=target.get("model"),
                    display_name=target.get("display_name") if share_project_name else None,
                    secrets=secrets,
                    require_project_dir=True,
                    share_project_name=share_project_name,
                )
                result_payload = {"status": "completed", "setup_bundle": bundle}
            except (ValueError, OSError) as exc:
                result_payload = {"status": "failed", "error": clean(str(exc), secrets)[:500]}
            finally:
                active_ids.discard(cmd_id)
            post_complete(cmd_id, lease_id, result_payload)
            continue

        if kind in ("reply", "start_session"):
            if not queue.mark_command_started(cmd_id):
                saved = queue.get_command_result(cmd_id)
                if saved and isinstance(saved.get("payload"), dict):
                    post_complete(cmd_id, lease_id, saved["payload"])
                    if saved.get("status") == "completed":
                        ran_turn = True
                else:
                    post_complete(
                        cmd_id,
                        lease_id,
                        {"status": "failed", "error": "Command already dispatched locally; duplicate execution refused."},
                    )
                continue

            if kind == "reply":
                target = _resolve_session_target(state, selections, harness, ext_session, require_project_dir=True) if ext_session else None
                if not target or not target.get("native_id"):
                    failure = {"status": "failed", "error": "Local session is not authorized or could not be resolved on this machine."}
                    queue.mark_command_finished(cmd_id, "failed", payload=failure)
                    post_complete(cmd_id, lease_id, failure)
                    continue
            else:
                if not _selection_allows_harness_run(selections, harness, project_id):
                    failure = {"status": "failed", "error": "Harness is not authorized for new sessions by local selections."}
                    queue.mark_command_finished(cmd_id, "failed", payload=failure)
                    post_complete(cmd_id, lease_id, failure)
                    continue
                target = _resolve_session_target(
                    state, selections, harness, None, project_id=project_id, require_project_dir=True
                )
                if not target:
                    failure = {"status": "failed", "error": "No selected working directory is available for this harness on this machine."}
                    queue.mark_command_finished(cmd_id, "failed", payload=failure)
                    post_complete(cmd_id, lease_id, failure)
                    continue

            last_renew = [time.monotonic()]
            lease_revoked = [False]
            epoch_changed = [False]
            live_epoch = [epoch]

            def renew_lease():
                now = time.monotonic()
                if now - last_renew[0] < LEASE_RENEWAL_SECONDS:
                    return False
                last_renew[0] = now
                if not state.apply_connection_epoch(live_epoch[0], lambda _: None):
                    epoch_changed[0] = True
                    return True
                try:
                    hb_response = request(
                        epoch["origin"],
                        epoch["credential"],
                        "POST",
                        prefix + "/heartbeat",
                        {"dropped_events": queue.dropped(), "active_command_ids": sorted(active_ids)},
                    )
                    if not state.accept_heartbeat(live_epoch[0], hb_response, queue.retain_sources):
                        epoch_changed[0] = True
                        return True
                    updated_epoch = state.heartbeat_epoch()
                    if updated_epoch != live_epoch[0]:
                        live_epoch[0] = updated_epoch
                        epoch_changed[0] = True
                        updated_selections = updated_epoch.get("selections") or []
                        if updated_epoch.get("allow_remote_commands") is not True:
                            return True
                        if kind == "reply":
                            still_allowed = _resolve_session_target(
                                state, updated_selections, harness, ext_session, require_project_dir=True
                            ) is not None
                        else:
                            still_allowed = _selection_allows_harness_run(updated_selections, harness, project_id)
                        if not still_allowed:
                            return True
                except APIError as error:
                    if error.status == 401:
                        revoked(state, connection)
                        lease_revoked[0] = True
                        return True
                except OSError:
                    pass
                return False

            active_ids.add(cmd_id)
            try:
                result = execute_reply(
                    harness,
                    str(cmd.get("message") or ""),
                    native_id=target.get("native_id") if kind == "reply" else None,
                    project_path=target.get("project_path"),
                    usage_path=target.get("usage_path") if kind == "reply" else None,
                    secrets=secrets,
                    stopping=stopping,
                    on_tick=renew_lease,
                    own_permissions=state.data.get("remote_tools") == "own-config",
                )
            finally:
                active_ids.discard(cmd_id)

            result_payload = {"status": result["status"]}
            if result.get("reply_text"):
                result_payload["reply_text"] = result["reply_text"]
            if result.get("model"):
                result_payload["model"] = result["model"]
            if result.get("usage"):
                result_payload["usage"] = result["usage"]
            if result.get("error"):
                result_payload["error"] = result["error"]
            queue.mark_command_finished(cmd_id, result["status"], payload=result_payload)
            if not lease_revoked[0]:
                post_complete(cmd_id, lease_id, result_payload)
            if result["status"] == "completed":
                ran_turn = True
            if epoch_changed[0]:
                return None
    return ran_turn


def retry(state, error=None, expected=None):
    def failed(latest):
        failures = min(8, latest.get("failures", 0) + 1)
        delay = min(300, 30 * 2 ** (failures - 1))
        delivery = "unavailable"
        if error is not None:
            if error.status in {403, 409}:
                delivery, delay = "configuration_refresh_required", 5
            elif error.status == 429:
                delivery = "rate_limited"
            if error.retry_after is not None:
                delay = error.retry_after
        return {"failures": failures, "retry_after_seconds": delay, "delivery_state": delivery}

    return state.apply_connection_epoch(state.heartbeat_epoch() if expected is None else expected, failed)


def revoked(state, connection):
    return "reconnect_required" if state.reject_connection(connection) else "connection_changed"


def start(state, interval=30):
    if running(state.directory):
        return {"status": "already_running"}
    read_fd, write_fd = os.pipe()
    log_fd = os.open(state.directory / "daemon.log", os.O_APPEND | os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    child = None
    try:
        child = subprocess.Popen([sys.executable, "-I", "-m", "agentrun_connector", "daemon", "start", "--foreground",
                                  "--state-dir", str(state.directory), "--interval", str(interval), "--ready-fd", str(write_fd)],
                                 stdin=subprocess.DEVNULL, stdout=log_fd, stderr=log_fd, start_new_session=True,
                                 pass_fds=(write_fd,))
        os.close(write_fd)
        write_fd = None
        with selectors.DefaultSelector() as selector:
            selector.register(read_fd, selectors.EVENT_READ)
            if not selector.select(12) or os.read(read_fd, 1) != b"1":
                raise ValueError("daemon_start_failed")
        return {"status": "started"}
    finally:
        os.close(read_fd)
        os.close(log_fd)
        if write_fd is not None:
            os.close(write_fd)
        if child is not None and child.poll() is not None:
            child.wait()


def stop(state):
    if not running(state.directory):
        return {"status": "stopped"}
    deadline = time.monotonic() + 30
    try:
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(30)
            client.connect(str(state.directory / "daemon.sock"))
            client.sendall(b"stop\n")
            if client.recv(32) != b"stopped\n":
                raise ValueError("daemon_stop_failed")
    except (OSError, ValueError):
        # Disconnect first disables observation. The daemon can then exit between the
        # liveness check and this socket exchange. Its released lock is proof of stop;
        # a missing socket or failed acknowledgement alone is not.
        while running(state.directory):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise
            time.sleep(min(0.05, remaining))
    return {"status": "stopped"}


def run(state, once=False, interval=30, ready_fd=None):
    fd = lock(state.directory)
    if fd is None:
        return {"status": "already_running"}
    queue = None
    listener = None
    stopper = None
    socket_path = state.directory / "daemon.sock"
    try:
        # State may predate lock acquisition. Enrollment uses the same config→queue
        # order, so reload, admission and destination binding cannot straddle its save.
        with state._locked():
            state.data = state.read()
            if not state.data.get("connector_id") or not state.data.get("observing"):
                raise ValueError("not_connected")
            queue = Queue(state.directory, max_events=state.data.get("queue_limit", 1000),
                          max_bytes=state.data.get("queue_byte_limit", 1_000_000), refresh_seconds=state.data.get("refresh_seconds", 60),
                          binding=destination(state))
        queue.usage_harnesses = set()
        queue.usage_cost_enabled = False
        queue.session_labels_enabled = False
        queue.project_identity_enabled = False
        queue.session_details_enabled = False
        queue.commands_enabled = False
        queue.active_command_ids = set()
        queue.learning_associations_enabled = False
        queue.usage_capability_checked_at = 0
        if not once:
            if socket_path.exists() and not socket_path.is_socket():
                raise ValueError("unsafe_state")
            socket_path.unlink(missing_ok=True)
            listener = socket.socket(socket.AF_UNIX)
            listener.bind(str(socket_path))
            socket_path.chmod(0o600)
            listener.listen(2)
            if ready_fd is not None:
                os.write(ready_fd, b"1")
                os.close(ready_fd)
            def terminate(signum, frame):
                raise KeyboardInterrupt()
            signal.signal(signal.SIGTERM, terminate)
        while True:
            state.data = state.read()
            if not state.data.get("observing"):
                return {"status": "observation_stopped"}
            def stopping():
                return not state._read().get("observing", False) or (listener is not None and bool(select.select([listener], [], [], 0)[0]))
            result = tick(state, queue, stopping=stopping)
            if once or not state.data.get("observing"):
                return {"status": result, "queued_events": queue.count()}
            if result == "connection_changed" and not stopping():
                continue
            with selectors.DefaultSelector() as selector:
                selector.register(listener, selectors.EVENT_READ)
                delay = max(interval, state.data.get("retry_after_seconds", 0))
                wait_until = time.monotonic() + delay * random.uniform(1.0, 1.1)
                stop_requested = False
                while True:
                    remaining = wait_until - time.monotonic()
                    if remaining <= 0:
                        break
                    poll_commands = (
                        getattr(queue, 'commands_enabled', False)
                        and state.data.get("allow_remote_commands") is True
                        and state.data.get("failures", 0) == 0
                    )
                    step = min(remaining, 2.0) if poll_commands else remaining
                    if selector.select(step):
                        client, _ = listener.accept()
                        client.settimeout(1)
                        if client.recv(32) == b"stop\n":
                            stopper = client
                            stop_requested = True
                            break
                        client.close()
                    elif poll_commands and not stopping():
                        cmd_epoch = None
                        try:
                            state.data = state.read()
                            if state.data.get("observing") and state.data.get("allow_remote_commands") is True:
                                cmd_epoch = state.heartbeat_epoch()
                                ran = process_commands(state, queue, cmd_epoch, stopping)
                                if ran or ran is None:
                                    break
                        except APIError as error:
                            if error.status == 401:
                                active_epoch = cmd_epoch or state.heartbeat_epoch()
                                conn = tuple(active_epoch.get(key) for key in ("origin", "workspace_id", "connector_id", "credential"))
                                revoked(state, conn)
                                break
                        except OSError:
                            pass
                if stop_requested:
                    break
        return {"status": "stopped"}
    finally:
        if queue is not None:
            queue.close()
        if listener is not None:
            listener.close()
            socket_path.unlink(missing_ok=True)
        os.close(fd)
        if stopper is not None:
            stopper.sendall(b"stopped\n")
            stopper.close()
