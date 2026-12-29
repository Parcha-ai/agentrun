import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase, mock

from agentrun_connector import adapters, daemon
from agentrun_connector.queue import Queue
from agentrun_connector.session_details import read_page
from agentrun_connector.state import State

AT = '2026-01-02T03:04:05Z'


class SessionDetailsTest(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.environment = mock.patch.dict(os.environ, {'CODEX_HOME': str(self.root), 'CLAUDE_CONFIG_DIR': str(self.root)})
        self.environment.start()
        self.addCleanup(self.environment.stop)

    def read(self, harness, rows):
        file = self.root / ('sessions/2026/01/02/rollout-test.jsonl' if harness == 'codex' else 'projects/repo/session.jsonl')
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(''.join(json.dumps({'timestamp': AT, **r}) + '\n' for r in rows))
        candidate = SimpleNamespace(harness=harness, id='external', native_id='session', project_path='/repo', usage_path=str(file))
        entries, cursor = read_page(candidate, {}, ('private-credential',))
        self.assertEqual(read_page(candidate, cursor, ())[0], [])
        return candidate, [d for _, d in entries]

    def test_codex_conversation_tools_and_private_blocks(self):
        def item(kind, **kw):
            return {'type': 'response_item', 'payload': {'type': kind, **kw}}
        def message(role, text):
            return item('message', role=role, content=[{'type': 'input_text' if role=='user' else 'output_text', 'text':text}])
        candidate, entries = self.read('codex', [
            {'type':'session_meta','payload':{'id':'session','cwd':'/repo'}},
            message('developer','internal'), message('user','# AGENTS.md\n<INSTRUCTIONS>private</INSTRUCTIONS>\n<environment_context>private</environment_context>'),
            message('user','question'), item('function_call',name='read',call_id='native-call',arguments='{"key":"private-credential"}'),
            item('function_call_output',call_id='native-call',output='answer'), message('assistant','done'),
            {'type':'session_meta','payload':{'id':'foreign','cwd':'/other'}}, message('user','copied from another session'),
        ])
        self.assertEqual([d['type'] for d in entries], ['user','tool_call','tool_result','assistant'])
        self.assertEqual(entries[1]['tool_call_id'], entries[2]['tool_call_id'])
        self.assertNotIn('private-credential', str(entries))
        self.assertNotIn('native-call', str(entries))
        self.assertEqual([d['entry_id'] for d in entries], [d['entry_id'] for _, d in read_page(candidate, {}, ('private-credential',))[0]])

    def test_claude_filters_session_and_never_shares_thinking(self):
        def msg(kind, content, **extra):
            return {'type':kind,'sessionId':'session','cwd':'/repo','message':{'role':kind,'content':content},**extra}
        _, entries = self.read('claude', [msg('user','copied',sessionId='parent'),msg('user','elsewhere',cwd='/other'),
            msg('user','<system-reminder>internal</system-reminder>question'), msg('assistant',[{'type':'thinking','thinking':'internal'},
            {'type':'tool_use','id':'abc','name':'read','input':{'file':'one'}}]),
            msg('user',[{'type':'tool_result','tool_use_id':'abc','content':[{'type':'text','text':'answer\0'}]}]),
            msg('assistant',[{'type':'text','text':'done'}])])
        self.assertEqual([d['type'] for d in entries], ['user','tool_call','tool_result','assistant'])
        self.assertEqual(entries[1]['tool_call_id'], entries[2]['tool_call_id'])
        self.assertEqual([d['text'] for d in entries], ['question','{"file":"one"}','answer�','done'])

    def test_rotated_native_records_keep_ids_and_new_entries_sort_after_originals(self):
        def message(text, **kw):
            return {'type': 'user', 'timestamp': AT, 'sessionId': 'session', 'cwd': '/repo',
                    'message': {'role': 'user', 'content': text}, **kw}
        repeated = message('same')
        rows = [message('one', uuid='record-one'), repeated, repeated, message('last', uuid='record-last')]
        candidate, original = self.read('claude', rows)
        before, previous = read_page(candidate, {}, ())
        self.assertEqual(len({d['entry_id'] for _, d in before}), 4)
        file = Path(candidate.usage_path)
        file.rename(file.with_suffix('.old'))
        file.write_text(''.join(json.dumps(row) + '\n' for row in [message('admin', isMeta=True), *rows, message('new', uuid='record-new')]))
        after, cursor = read_page(candidate, previous, ())
        self.assertEqual([entry['entry_id'] for _, entry in after[:-1]], [d['entry_id'] for d in original])
        self.assertGreater(after[-1][1]['position'], original[-1]['position'])
        self.assertEqual(read_page(candidate, cursor, ())[0], [])

    def test_pages_bound_unicode_and_resume_at_next_block_without_sending_private_fields(self):
        blocks = [{'type': 'text', 'text': str(i) + '😀' * 18000} for i in range(4)]
        candidate, initial = self.read_large_claude(blocks)
        all_entries = []
        cursor = {}
        for _ in range(10):
            page, after = read_page(candidate, cursor, ())
            self.assertLess(len(json.dumps(page)), 60_000)
            all_entries.extend(d for _, d in page)
            if not page:
                break
            cursor = after
        self.assertEqual(len(all_entries), 4)
        self.assertEqual([e['text'][0] for e in all_entries], list('0123'))
        self.assertTrue(all(e['truncated'] for e in all_entries))
        self.assertNotIn('😀', json.dumps(cursor, ensure_ascii=False))

    def read_large_claude(self, blocks):
        path = self.root / 'projects/repo/session.jsonl'
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps({'type':'assistant','uuid':'u','sessionId':'session','cwd':'/repo','timestamp':AT,
                                    'message':{'role':'assistant','content':blocks}},ensure_ascii=False) + '\n')
        return SimpleNamespace(id='external',harness='claude',native_id='session',project_path='/repo',usage_path=str(path)), path

    def test_tool_name_redacts_secrets_before_truncation(self):
        secret = 'very-long-private-token-value'
        tool_name = ('x' * 245) + secret + '_tail'
        row = {'type': 'assistant', 'sessionId': 'session', 'cwd': '/repo',
               'message': {'role': 'assistant', 'content': [{'type': 'tool_use', 'id': 'call-1', 'name': tool_name, 'input': {}}]}}
        file = self.root / 'projects/repo/session.jsonl'
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(json.dumps({'timestamp': AT, **row}) + '\n')
        candidate = SimpleNamespace(harness='claude', id='external', native_id='session', project_path='/repo', usage_path=str(file))
        entries, _ = read_page(candidate, {}, (secret,))
        self.assertEqual(len(entries), 1)
        self.assertNotIn(secret[:12], entries[0][1]['tool_name'])
        self.assertIn('[redacted]', entries[0][1]['tool_name'])
        self.assertLessEqual(len(entries[0][1]['tool_name']), 256)

    def test_accept_heartbeat_does_not_duplicate_downgraded_selections(self):
        state = State(self.root / 'state-dedup')
        base = {'source_id': 'src-1', 'harness': 'claude', 'mode': 'harness',
                'external_session_id': None, 'include_future_sessions': True}
        with_details = {**base, 'share_session_details': True}
        state.data.update(origin='http://127.0.0.1:1', workspace_id='local', connector_id='c1',
                          credential='tok', selections_revision=1, selections=[with_details],
                          approved_selections=[with_details], observing=True)
        state.save()
        epoch = state.heartbeat_epoch()
        ok = state.accept_heartbeat(epoch, {'selections_revision': 2, 'selections': [base, base]}, lambda _: None)
        self.assertTrue(ok)
        self.assertEqual(state.data['selections'], [base])

    def test_unfinished_detail_pages_keep_delivery_state_queued_until_complete(self):
        project = str(self.root / 'proj')
        native = 'sess-paged'
        file = self.root / 'projects/proj' / (native + '.jsonl')
        file.parent.mkdir(parents=True, exist_ok=True)
        # 22 entries at MAX_ENTRIES=1 forces 22 pages (>20-page per-tick cap).
        rows = [{'type': 'user', 'timestamp': AT, 'sessionId': native, 'cwd': project, 'uuid': f'u-{i}',
                 'message': {'role': 'user', 'content': f'message {i}'}} for i in range(22)]
        file.write_text(''.join(json.dumps(r) + '\n' for r in rows))
        state = State(self.root / 'state-pages')
        ext_id, proj_id = state.candidate_ids('claude', [(native, project)], projects=True)[0]
        selection = {'source_id': proj_id, 'harness': 'claude', 'mode': 'project',
                     'external_session_id': None, 'include_future_sessions': True, 'share_session_details': True}
        state.data.update(origin='http://127.0.0.1:1', workspace_id='local', connector_id='c1',
                          credential='tok', selections_revision=1, selections=[selection],
                          approved_selections=[selection], observing=True)
        state.save()
        queue = Queue(state.directory, refresh_seconds=3600)
        queue.usage_capability_checked_at = 0
        self.addCleanup(queue.close)
        received_details = []

        def fake_request(_origin, _token, _method, path, body=None):
            if path.partition('?')[0].endswith('/capabilities'):
                return {'token_usage': {'polling': False}, 'session_details': True}
            if path.endswith('/heartbeat'):
                return {'selections_revision': 1, 'selections': [selection]}
            received_details.extend(e['detail'] for e in body['events'] if 'detail' in e)
            return {'accepted_event_ids': [e['event_id'] for e in body['events']]}

        cand = SimpleNamespace(id=ext_id, harness='claude', project_id=proj_id, project_label='proj',
                               label='Claude', native_id=native, activity='idle', display_name=None,
                               project_name=None, project_path=project, session_role=None,
                               usage_path=str(file), model=None)
        with mock.patch.object(daemon, 'request', fake_request), \
             mock.patch.object(daemon, 'observe', return_value=[cand]), \
             mock.patch('agentrun_connector.session_details.MAX_ENTRIES', 1):
            first = daemon.tick(state, queue)
            self.assertEqual(first, 'queued')
            self.assertEqual(state.data['delivery_state'], 'queued')
            self.assertEqual(len(received_details), 20)
            second = daemon.tick(state, queue)
            self.assertEqual(second, 'delivered')
            self.assertEqual(state.data['delivery_state'], 'delivered')
            self.assertEqual(len(received_details), 22)
