"""Regression for short-lived sessions finishing between enrollment and the first poll."""
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from agentrun_connector import adapters, daemon
from agentrun_connector.queue import Queue
from agentrun_connector.state import State


def timestamp(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def append(path, *records):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a') as handle:
        for record in records:
            handle.write(json.dumps(record) + '\n')


class NativeSessionUsage(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.project = str(self.home / 'project')
        self.codex = self.home / 'codex' / 'sessions'
        self.claude = self.home / 'claude' / 'projects'
        env = patch.dict(os.environ, {'CODEX_HOME': str(self.codex.parent), 'CLAUDE_CONFIG_DIR': str(self.claude.parent)})
        env.start()
        self.addCleanup(env.stop)
        self.since = time.time() - 5
        self.at = timestamp(self.since + 1)
        self.native = 'bd4a891b-248c-42de-9a70-c44513aa1b5a'
        self.state = State(self.home / 'state')
        self.sources = []
        for harness in ('claude', 'codex'):
            _, project = self.state.candidate_ids(harness, [('known-session', self.project)], projects=True)[0]
            self.sources.append({'source_id': project, 'harness': harness, 'mode': 'project',
                                 'include_future_sessions': True, 'external_session_id': None})
        self.state.data.update(origin='http://127.0.0.1:1', workspace_id='user:fixture-personal', connector_id='test',
                               credential='fixture', selections_revision=1, selections=self.sources,
                               approved_selections=self.sources, observing=True)
        self.state.save()
        self.sent = []
        self.details = []
        self.supported = ['codex', 'claude']
        self.usage_scope = 'e' * 64
        self.accept = True
        self.identified = True
        self.cumulative = True
        self.open_queue()
        self.queue.begin_usage({s['source_id'] for s in self.sources}, self.since)

    def open_queue(self):
        self.queue = Queue(self.state.directory, refresh_seconds=3600)
        self.queue.usage_capability_checked_at = 0
        self.addCleanup(self.queue.close)

    def poll(self):
        def request(_origin, _token, _method, path, body=None):
            if path.partition('?')[0].endswith('/capabilities'):
                self.assertTrue(path.endswith('?usage_ids=true'))
                return {'session_details': True, 'token_usage': {'polling': True, 'supported_harnesses': self.supported, 'measurement_ids': self.identified, 'cumulative_request': self.cumulative}}
            if path.endswith('/heartbeat'):
                return {'selections_revision': 1, 'selections': getattr(self, 'server_sources', self.sources), 'usage_scope': self.usage_scope}
            self.details.extend(e['detail'] for e in body['events'] if 'detail' in e)
            if any('detail' in e for e in body['events']) and getattr(self, 'lose_detail_ack', False):
                raise OSError('delivery interrupted')
            self.sent.extend(e for e in body['events'] if 'usage' in e)
            return {'accepted_event_ids': [e['event_id'] for e in body['events']] if self.accept else []}
        with patch.object(daemon, 'request', request), patch.object(adapters, 'command_json', return_value=None):
            daemon.tick(self.state, self.queue)

    def test_content_needs_source_consent_and_retries_each_unacknowledged_native_entry(self):
        path = self.claude / 'project' / (self.native + '.jsonl')
        append(path, {'type':'user','sessionId':self.native,'cwd':self.project,'timestamp':self.at,
                      'message':{'role':'user','content':'explicitly shared question'}})
        # A server capability and even an expanded remote selection cannot expand local approval.
        self.server_sources = [{**s, 'share_session_details': True} for s in self.sources]
        self.poll()
        self.assertEqual(self.details, [])
        self.state.data.update(approved_selections=self.server_sources, selections=self.server_sources)
        self.state.save()
        self.lose_detail_ack = True
        self.poll()
        self.assertEqual([d['text'] for d in self.details], ['explicitly shared question'])
        self.open_queue()
        self.lose_detail_ack = False
        self.poll()
        self.poll()
        self.assertEqual(len(self.details), 2)
        self.assertEqual(self.details[0]['entry_id'], self.details[1]['entry_id'])
        self.assertFalse(self.queue.db.execute("SELECT count(*) FROM events WHERE payload LIKE '%shared question%'").fetchone()[0])
        # A remote removal always wins, even though the source still consents.
        self.server_sources = self.sources
        append(path, {'type':'assistant','sessionId':self.native,'cwd':self.project,'timestamp':self.at,
                      'message':{'role':'assistant','content':'after consent removal'}})
        self.poll()
        self.assertEqual(len(self.details), 2)

    def claude_message(self, tokens=12, native=None, model='claude-test', at=None, request='req-test'):
        return {'type': 'assistant', 'sessionId': native or self.native, 'cwd': self.project,
                'timestamp': at or self.at, 'requestId': request,
                'message': {'id': request + '-message', 'model': model, 'content': [{'type': 'text', 'text': 'PRIVATE_CONTENT'}],
                            'usage': {'input_tokens': 8, 'cache_read_input_tokens': 4, 'cache_creation_input_tokens': 3, 'output_tokens': tokens}}}

    def codex_file(self, native, cwd, at, input_tokens, output_tokens):
        path = self.codex / '2026' / '12' / '09' / ('rollout-' + native + '.jsonl')
        append(path, {'type': 'session_meta', 'timestamp': at, 'payload': {'id': native, 'cwd': cwd, 'timestamp': at}},
               {'type': 'turn_context', 'payload': {'model': 'gpt-test'}},
               self.codex_usage(input_tokens, output_tokens, at))
        return path

    @staticmethod
    def codex_usage(input_tokens, output_tokens, at):
        return {'type': 'event_msg', 'timestamp': at, 'payload': {'type': 'token_count', 'info': {
            'total_token_usage': {'input_tokens': input_tokens, 'output_tokens': output_tokens, 'cached_input_tokens': 3}}}}

    def test_completed_sessions_report_once_after_enrollment_without_running_harnesses(self):
        path = self.claude / 'project' / (self.native + '.jsonl')
        append(path, {'type': 'session-owner', 'sessionId': self.native}, self.claude_message(), self.claude_message())
        self.codex_file('codex-new', self.project, self.at, 41, 7)
        self.codex_file('codex-private', self.project + '-private', self.at, 1000000, 1000000)
        self.accept = False
        self.poll()
        pending = {e['event_id'] for e in self.sent}
        self.assertEqual(len(pending), 2)
        self.queue.close()
        self.open_queue()
        self.accept = True
        self.poll()
        self.assertEqual(pending, {e['event_id'] for e in self.sent})
        self.assertEqual(sorted((e['usage']['input_tokens'], e['usage']['output_tokens']) for e in self.sent[-2:]),
                         [(15, 12), (41, 7)])
        self.assertNotIn('PRIVATE_CONTENT', json.dumps(self.sent))
        first = next(e for e in self.sent if e['metadata']['harness'] == 'claude')
        self.sent.clear()
        append(path, self.claude_message(tokens=18), self.claude_message(tokens=12))
        self.poll()
        self.assertEqual([(e['usage']['input_tokens'], e['usage']['output_tokens']) for e in self.sent], [(15, 18)])
        self.assertEqual(self.sent[0]['usage_id'], first['usage_id'])
        self.assertNotEqual(self.sent[0]['event_id'], first['event_id'])
        self.assertEqual(self.sent[0]['usage_mode'], 'cumulative_request')
        self.sent.clear()
        self.poll()
        self.assertEqual(self.sent, [])

    def test_independent_pairings_compute_the_same_measurements_despite_different_poll_batches(self):
        codex = self.codex_file('codex-new', self.project, self.at, 100, 4)
        claude = self.claude / 'project' / (self.native + '.jsonl')
        append(claude, self.claude_message(tokens=2))
        self.poll()
        append(codex, self.codex_usage(125, 7, timestamp(self.since + 2)))
        append(claude, self.claude_message(), self.claude_message())
        self.poll()
        def receipts(events):
            merged = {}
            for event in events:
                key, usage = event['usage_id'], event['usage']
                incoming = (usage['input_tokens'], usage['output_tokens'])
                if event.get('usage_mode') == 'cumulative_request' and key in merged:
                    incoming = tuple(map(max, zip(merged[key], incoming)))
                merged[key] = incoming
            return merged
        observations = self.sent[:]
        first = receipts(observations)
        self.assertEqual(len(first), 3)
        self.assertTrue(all(len(key) == 64 for key in first))
        self.assertEqual(tuple(map(sum, zip(*first.values()))), (140, 19))
        # An independent connector makes its own installation-local session IDs.
        other = State(self.home / 'other')
        for source in self.sources:
            _, project = other.candidate_ids(source['harness'], [('another-existing-session', self.project)], projects=True)[0]
            source['source_id'] = project
        other.data.update(origin='http://127.0.0.1:1', workspace_id='team:fixture-personal', connector_id='other',
                          credential='fixture', selections_revision=1, selections=self.sources,
                          approved_selections=self.sources, observing=True)
        other.save()
        self.state = other
        self.open_queue()
        self.queue.begin_usage({source['source_id'] for source in self.sources}, self.since)
        self.sent.clear()
        # Another installation sees a compacted transcript with only the newest
        # snapshot. Some content blocks omit the optional requestId.
        latest = self.claude_message()
        del latest['requestId']
        claude.unlink()
        append(claude, latest)
        self.poll()
        self.assertEqual(receipts(self.sent), first)
        self.assertEqual(receipts(self.sent + observations), first)
        self.assertEqual(receipts(observations + self.sent), first)
        for private in (self.native, 'req-test', 'codex-new'):
            self.assertNotIn(private, json.dumps(self.sent))

    def test_new_codex_records_prefer_native_response_ids_and_ignore_copied_records(self):
        path = self.codex / '2026' / '12' / '09' / 'rollout-original.jsonl'
        def header(native):
            return {'type': 'session_meta', 'timestamp': self.at, 'payload': {'id': native, 'cwd': self.project}}
        def response(thread, identifier, amount):
            return {'type': 'token_usage_record', 'timestamp': self.at,
                    'payload': {'thread_id': thread, 'response_id': identifier, 'model': 'gpt-test',
                                'usage': {'input_tokens': amount, 'output_tokens': 2}}}
        own = response('original', 'private-response-id', 20)
        append(path, header('original'), own, self.codex_usage(20, 2, self.at))
        self.poll()
        self.assertEqual(len(self.sent), 1)
        key = self.sent[0]['usage_id']
        self.assertNotIn('private-response-id', json.dumps(self.sent))
        self.queue.close()
        self.open_queue()
        fork = self.codex / '2026' / '12' / '09' / 'rollout-fork.jsonl'
        append(fork, header('fork'), own, self.codex_usage(20, 2, self.at),
               response('fork', 'distinct-response-id', 10), self.codex_usage(30, 4, self.at))
        append(path, own, self.codex_usage(20, 2, self.at))
        self.poll()
        self.assertEqual({e['usage_id']: e['usage']['input_tokens'] for e in self.sent if e['usage_id'] == key}, {key: 20})
        distinct = [e for e in self.sent if e['usage_id'] != key]
        self.assertEqual([(e['usage']['input_tokens'], e['usage']['output_tokens']) for e in distinct], [(10, 2)])
        self.assertTrue(all('usage_mode' not in e for e in self.sent))

    def test_legacy_receivers_keep_claude_deltas_and_cumulative_mode_requires_negotiation(self):
        path = self.claude / 'project' / (self.native + '.jsonl')
        append(path, self.claude_message(tokens=2))
        self.cumulative = False
        self.poll()
        self.assertFalse(self.sent)
        self.identified = False
        self.queue.usage_capability_checked_at = 0
        self.poll()
        append(path, self.claude_message(tokens=12))
        self.poll()
        self.assertEqual([(e['usage']['input_tokens'], e['usage']['output_tokens']) for e in self.sent],
                         [(15, 2), (0, 10)])
        self.assertTrue(all('usage_mode' not in e and 'usage_id' not in e for e in self.sent))

    def test_missing_scope_preserves_unacknowledged_usage_until_the_scope_returns(self):
        self.codex_file('codex-new', self.project, self.at, 23, 2)
        self.accept = False
        self.poll()
        self.assertEqual(len(self.sent), 1)
        receipt = self.sent[0]['usage_id']
        self.sent.clear()
        self.accept = True
        for bad_scope in (None, 'team:uncanonical', 'F' * 64):
            self.usage_scope = bad_scope
            self.poll()
            self.assertEqual(self.sent, [])
            self.assertGreater(self.queue.count(), 0)
        self.usage_scope = 'e' * 64
        self.poll()
        self.assertEqual([e['usage_id'] for e in self.sent], [receipt])

    def test_claude_reads_only_matching_sessions_projects_and_complete_records(self):
        root = self.claude / 'project'
        path = root / (self.native + '.jsonl')
        valid = self.claude_message()
        append(path, {'type': 'user', 'cwd': self.project, 'sessionId': self.native},
               {**self.claude_message(request='different-project'), 'cwd': self.project + '-private'},
               self.claude_message(native='another-session', request='copied'), self.claude_message(model='<synthetic>'))
        encoded = json.dumps(valid)
        with path.open('a') as handle:
            handle.write(encoded[:60])
        self.poll()
        self.assertEqual(self.sent, [])
        other = self.home / 'outside'
        append(other, self.claude_message(request='symlink'))
        children = root / self.native / 'subagents'
        children.mkdir(parents=True)
        (children / 'agent-link.jsonl').symlink_to(other)
        with path.open('a') as handle:
            handle.write(encoded[60:] + '\n')
        append(children / 'agent-worker.jsonl', self.claude_message(tokens=3, request='child'))
        self.poll()
        usage = [e['usage'] for e in self.sent]
        self.assertEqual(sorted((u['input_tokens'], u['output_tokens']) for u in usage), [(15, 3), (15, 12)])

    def test_cumulative_claude_request_excludes_input_and_output_already_recorded_before_pairing(self):
        path = self.claude / 'project' / (self.native + '.jsonl')
        old = timestamp(self.since - 10)
        append(path, self.claude_message(at=old, tokens=2), self.claude_message(tokens=12))
        self.poll()
        self.assertEqual(len(self.sent), 1)
        first = self.sent[0]
        self.assertEqual((first['usage']['input_tokens'], first['usage']['output_tokens']), (0, 10))
        self.queue.close()
        self.open_queue()
        append(path, self.claude_message(tokens=15))
        self.poll()
        final = self.sent[-1]
        self.assertEqual(final['usage_id'], first['usage_id'])
        self.assertEqual((final['usage']['input_tokens'], final['usage']['output_tokens']), (0, 13))

    def test_preexisting_usage_is_a_baseline_and_other_harnesses_follow_capabilities(self):
        old = timestamp(self.since - 100)
        path = self.codex_file('old-session', self.project, old, 1000, 200)
        claude = self.claude / 'project' / (self.native + '.jsonl')
        append(claude, self.claude_message(at=old))
        self.supported = ['codex']
        self.poll()
        self.assertEqual(self.sent, [])
        append(path, self.codex_usage(1040, 206, self.at))
        append(claude, self.claude_message(request='req-new'))
        self.poll()
        self.assertEqual([(e['metadata']['harness'], e['usage']['input_tokens'], e['usage']['output_tokens']) for e in self.sent],
                         [('codex', 40, 6)])

    def test_adding_session_selection_keeps_earliest_subscription_usage_boundary(self):
        # A newly added explicit session selection appears before an older project/harness subscription.
        # Unread usage written between the two pairing times must still be reported, not skipped.
        path = self.claude / 'project' / (self.native + '.jsonl')
        external_id, _ = self.state.candidate_ids('claude', [(self.native, self.project)], projects=True)[0]
        session_source = {'source_id': external_id, 'harness': 'claude', 'mode': 'session',
                          'external_session_id': external_id, 'include_future_sessions': False}
        self.sources = [session_source, *self.sources]
        self.state.data.update(selections=self.sources, approved_selections=self.sources)
        self.state.save()
        between = timestamp(self.since + 2)
        later_pair = self.since + 10
        self.queue.begin_usage({external_id}, later_pair)
        append(path, self.claude_message(at=between, tokens=19, request='req-between'))
        self.poll()
        self.assertEqual([(e['metadata']['harness'], e['usage']['input_tokens'], e['usage']['output_tokens']) for e in self.sent],
                         [('claude', 15, 19)])
