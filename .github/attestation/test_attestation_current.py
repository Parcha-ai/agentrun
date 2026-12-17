"""Tests for attestation_current.py against real temporary git repositories (no network).

Run: python3 -m unittest discover -s .github/attestation -p 'test_*.py'
"""
import json, os, shutil, subprocess, sys, tempfile, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import attestation_current as ac  # noqa: E402

KEYED = ['locales/*.json']
OUTSIDER = 'outsider'


def is_writer(login):
    return login != OUTSIDER


class Repo:
    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix='attest-')
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.email', 'test@example.invalid')
        self.git('config', 'user.name', 'test')
        self.git('config', 'commit.gpgsign', 'false')

    def git(self, *args):
        return subprocess.run(['git', *args], cwd=self.dir, check=True, capture_output=True, text=True).stdout.strip()

    def write(self, path, text, mode=None):
        full = os.path.join(self.dir, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, 'wb' if isinstance(text, bytes) else 'w') as fh:
            fh.write(text)
        if mode:
            os.chmod(full, mode)

    def commit(self, msg, **files):
        for name, text in files.items():   # app__money_py -> app/money.py
            path = name.replace('__', '/')
            dot = path.rfind('_')
            self.write(path[:dot] + '.' + path[dot + 1:], text)
        self.git('add', '-A')
        self.git('commit', '-q', '--allow-empty', '-m', msg)
        return self.git('rev-parse', 'HEAD')

    def checkout(self, ref, new=None):
        self.git('checkout', '-q', *(['-b', new] if new else []), ref)

    def merge_main(self, resolve=None):
        """Merge main into the current branch; `resolve` (path -> text) settles a conflict."""
        p = subprocess.run(['git', 'merge', '-q', '--no-edit', 'main'], cwd=self.dir, capture_output=True, text=True)
        if p.returncode != 0:
            if not resolve:
                raise AssertionError(p.stdout + p.stderr)
            for path, text in resolve.items():
                self.write(path, text)
            self.git('add', '-A')
            self.git('commit', '-q', '--no-edit')
        return self.git('rev-parse', 'HEAD')

    def verdict(self, head, reviews):
        return ac.verdict('main', head, reviews, KEYED, is_writer, cwd=self.dir)


def review(commit, state='APPROVED', login='lead', at='2026-12-17T04:00:00Z', rid=1):
    # author_association is CONTRIBUTOR even for org owners whose membership is private: write access comes from is_writer
    return {'id': rid, 'user': {'login': login}, 'author_association': 'CONTRIBUTOR', 'state': state, 'commit_id': commit, 'submitted_at': at}


def locale(d, indent=2):
    return json.dumps(d, indent=indent, ensure_ascii=False) + '\n'


SRC = 'def total(rows):\n    return sum(r.amount for r in rows)\n\n\ndef label():\n    return "x"\n'


class Base(unittest.TestCase):
    def setUp(self):
        self.r = Repo()
        self.addCleanup(shutil.rmtree, self.r.dir, True)
        self.r.commit('base', app__money_py=SRC, app__other_py='A = 1\n',
                      locales__en_json=locale({'a': 'A', 'b': 'B', 'z': 'Z'}))
        self.r.checkout('main', new='pr')
        self.approved = self.r.commit('pr work', app__money_py=SRC.replace('sum(r.amount', 'sum(r.amount_cents'),
                                      locales__en_json=locale({'a': 'A', 'b': 'B', 'pr': 'PR', 'z': 'Z'}))

    def main_moves(self, **files):
        self.r.checkout('main')
        sha = self.r.commit('main moves', **files)
        self.r.checkout('pr')
        return sha

    def check(self, head, reviews=None):
        return self.r.verdict(head, [review(self.approved)] if reviews is None else reviews)


class RedTests(Base):
    """The cases the rollout depends on."""

    def test_an_approved_pr_plus_a_source_push_fails(self):
        head = self.r.commit('more', app__money_py=SRC.replace('sum(r.amount', 'sum(r.amount_cents * 2'))
        passed, lines = self.check(head)
        self.assertFalse(passed)
        self.assertIn('app/money.py', '\n'.join(lines))

    def test_a_main_merge_passes(self):
        self.main_moves(app__other_py='A = 2\n')
        passed, lines = self.check(self.r.merge_main())
        self.assertTrue(passed, lines)

    def test_a_main_merge_plus_locale_regen_passes(self):
        # main adds keys to the same catalog; the merge conflicts there and the catalog is regenerated (sorted, new indent)
        self.main_moves(locales__en_json=locale({'a': 'A', 'b': 'B', 'main1': 'M1', 'z': 'Z', 'zz': 'ZZ'}))
        regen = locale({'a': 'A', 'b': 'B', 'main1': 'M1', 'pr': 'PR', 'z': 'Z', 'zz': 'ZZ'}, indent=4)
        head = self.r.merge_main(resolve={'locales/en.json': regen})
        passed, lines = self.check(head)
        self.assertTrue(passed, lines)

    def test_a_locale_conflict_resolved_with_a_mode_change_fails(self):
        # the same key-level resolution as the regen case, but the head also makes the catalog executable
        self.main_moves(locales__en_json=locale({'a': 'A', 'b': 'B', 'main1': 'M1', 'z': 'Z', 'zz': 'ZZ'}))
        p = subprocess.run(['git', 'merge', '-q', '--no-edit', 'main'], cwd=self.r.dir, capture_output=True, text=True)
        self.assertNotEqual(p.returncode, 0)   # the catalog conflicts
        self.r.write('locales/en.json', locale({'a': 'A', 'b': 'B', 'main1': 'M1', 'pr': 'PR', 'z': 'Z', 'zz': 'ZZ'}), mode=0o755)
        self.r.git('add', '-A'); self.r.git('commit', '-q', '--no-edit')
        passed, lines = self.check(self.r.git('rev-parse', 'HEAD'))
        self.assertFalse(passed)
        self.assertIn('locales/en.json', '\n'.join(lines))

    def test_a_locale_regen_alone_passes(self):
        head = self.r.commit('regen', locales__en_json=json.dumps({'z': 'Z', 'pr': 'PR', 'b': 'B', 'a': 'A'}, indent=1))
        self.assertTrue(self.check(head)[0])


class Changes(Base):
    def test_part_of_the_change_reaching_main_another_way_passes(self):
        # a stacked base's lines reach main by a squash merge; the branch merges main and its own diff shrinks
        self.main_moves(app__money_py=SRC.replace('sum(r.amount', 'sum(r.amount_cents'))
        head = self.r.merge_main()
        self.assertNotIn('app/money.py', ac.components('main', head, KEYED, cwd=self.r.dir))
        passed, lines = self.check(head)
        self.assertTrue(passed, lines)
        self.assertIn('replayed onto', lines[-1])

    def test_a_clean_main_merge_that_carries_an_extra_edit_fails(self):
        self.main_moves(app__other_py='A = 2\n')
        self.r.git('merge', '-q', '--no-commit', 'main')
        self.r.write('app/money.py', SRC.replace('sum(r.amount', 'sum(r.amount_cents') + '\n\ndef extra():\n    return 1\n')
        self.r.git('add', '-A'); self.r.git('commit', '-q', '--no-edit')
        self.assertFalse(self.check(self.r.git('rev-parse', 'HEAD'))[0])

    def test_a_reworded_locale_string_fails(self):
        head = self.r.commit('reword', locales__en_json=locale({'a': 'A', 'b': 'B', 'pr': 'PR changed', 'z': 'Z'}))
        self.assertFalse(self.check(head)[0])

    def test_a_new_locale_key_after_approval_fails(self):
        head = self.r.commit('add', locales__en_json=locale({'a': 'A', 'b': 'B', 'pr': 'PR', 'pr2': 'X', 'z': 'Z'}))
        self.assertFalse(self.check(head)[0])

    def test_a_main_merge_moving_hunks_within_the_same_file_passes(self):
        self.main_moves(app__money_py='"""header"""\n\n' + SRC)
        self.assertTrue(self.check(self.r.merge_main())[0])

    def test_a_conflict_resolution_that_rewrites_the_prs_own_lines_fails(self):
        self.main_moves(app__money_py=SRC.replace('sum(r.amount', 'sum(r.value'))
        head = self.r.merge_main(resolve={'app/money.py': SRC.replace('sum(r.amount', 'sum(r.value_cents')})
        self.assertFalse(self.check(head)[0])

    def test_an_approved_edit_moved_to_other_identical_lines_fails(self):
        # two functions share a guard; the approval changes the first, a later push restores it and changes the second.
        # Both zero-context diffs are the same lines, so a location-free diff id would carry the approval over.
        guard = 'def read(x):\n    if not x:\n        return False\n    return True\n\n\ndef write(x):\n    if not x:\n        return False\n    return True\n'
        self.main_moves(app__guard_py=guard)
        self.r.merge_main()
        approved = self.r.commit('read guard', app__guard_py=guard.replace('return False', 'return True', 1))
        moved = guard[::-1].replace('return False'[::-1], 'return True'[::-1], 1)[::-1]
        head = self.r.commit('write guard instead', app__guard_py=moved)
        self.assertEqual(ac.components('main', approved, KEYED, cwd=self.r.dir)['app/guard.py'],
                         ac.components('main', head, KEYED, cwd=self.r.dir)['app/guard.py'])
        passed, lines = self.check(head, [review(approved)])
        self.assertFalse(passed)
        self.assertIn('app/guard.py', '\n'.join(lines))

    def test_whitespace_counts(self):
        head = self.r.commit('ws', app__money_py=SRC.replace('sum(r.amount', 'sum( r.amount_cents'))
        self.assertFalse(self.check(head)[0])

    def test_a_binary_change_fails(self):
        self.r.write('assets/logo.bin', b'\x00\x01\x02')
        approved = self.r.commit('bin')
        self.r.write('assets/logo.bin', b'\x00\x01\x03')
        head = self.r.commit('bin2')
        self.assertFalse(self.r.verdict(head, [review(approved)])[0])

    def test_a_mode_change_fails(self):
        self.r.write('app/money.py', SRC.replace('sum(r.amount', 'sum(r.amount_cents'), mode=0o755)
        head = self.r.commit('chmod')
        self.assertFalse(self.check(head)[0])

    def test_a_new_file_fails(self):
        self.assertFalse(self.check(self.r.commit('new', app__new_py='X = 1\n'))[0])

    def test_an_unparsable_keyed_file_falls_back_to_text(self):
        head = self.r.commit('broken', locales__en_json='{"a": "A",')
        self.assertFalse(self.check(head)[0])

    def test_the_head_itself_approved_passes(self):
        self.assertTrue(self.check(self.approved)[0])


class Reviews(Base):
    def setUp(self):
        super().setUp()
        self.head = self.r.commit('more', app__money_py=SRC.replace('sum(r.amount', 'sum(r.amount_cents * 2'))

    def test_no_approval_fails(self):
        self.assertFalse(self.check(self.approved, [])[0])

    def test_a_reviewer_without_write_access_does_not_count(self):
        self.assertFalse(self.check(self.approved, [review(self.approved, login=OUTSIDER)])[0])

    def test_a_dismissed_approval_does_not_count(self):
        reviews = [review(self.approved, rid=1), review(self.approved, state='DISMISSED', rid=2, at='2026-12-17T04:05:00Z')]
        self.assertFalse(self.check(self.approved, reviews)[0])

    def test_changes_requested_after_the_approval_wins(self):
        reviews = [review(self.approved, rid=1), review(self.approved, state='CHANGES_REQUESTED', rid=2, at='2026-12-17T04:05:00Z')]
        self.assertFalse(self.check(self.approved, reviews)[0])

    def test_a_comment_after_the_approval_does_not_undo_it(self):
        reviews = [review(self.approved, rid=1), review(self.approved, state='COMMENTED', rid=2, at='2026-12-17T04:05:00Z')]
        self.assertTrue(self.check(self.approved, reviews)[0])

    def test_one_current_approval_is_enough(self):
        reviews = [review(self.approved, login='a', rid=1), review(self.head, login='b', rid=2, at='2026-12-17T04:05:00Z')]
        self.assertTrue(self.check(self.head, reviews)[0])
        self.assertFalse(self.check(self.head, reviews[:1])[0])

    def test_an_approval_on_an_unknown_commit_fails_closed(self):
        with self.assertRaises(ac.Doubt):
            self.check(self.head, [review('f' * 40)])


class Units(unittest.TestCase):
    def test_merge_queue_ref(self):
        m = ac.QUEUE_REF.match('refs/heads/gh-readonly-queue/main/pr-6221-' + 'a' * 40)
        self.assertEqual((m['base'], m['number']), ('main', '6221'))
        self.assertIsNone(ac.QUEUE_REF.match('gh-readonly-queue/main/pr-x-' + 'a' * 40))

    def test_an_outsiders_approval_is_ignored_but_a_writers_counts(self):
        reviews = [review('1' * 40, login=OUTSIDER, rid=1), review('2' * 40, login='a', rid=2)]
        self.assertEqual(ac.current_approvals(reviews, is_writer), {'a': '2' * 40})

    def test_current_approvals_take_each_writers_latest_decisive_review(self):
        reviews = [review('1' * 40, login='a', rid=1, at='2026-12-17T01:00:00Z'),
                   review('2' * 40, login='a', rid=2, at='2026-12-17T02:00:00Z'),
                   review('3' * 40, login='b', state='CHANGES_REQUESTED', rid=3)]
        self.assertEqual(ac.current_approvals(reviews, is_writer), {'a': '2' * 40})

    def test_keyed_change_ignores_order_and_format_but_not_values(self):
        a = locale({'x': {'y': 1, 'z': [1, 2]}}).encode()
        b = json.dumps({'x': {'z': [1, 2], 'y': 1}}).encode()
        self.assertEqual(ac.keyed_component(a, b)[3], [])
        self.assertEqual(ac.keyed_component(a, json.dumps({'x': {'y': 1, 'z': [2, 1]}}).encode())[3],
                         [[['x', 'z'], '[1,2]', '[2,1]']])
        self.assertIsNone(ac.keyed_component(a, b'{'))


if __name__ == '__main__':
    unittest.main()
