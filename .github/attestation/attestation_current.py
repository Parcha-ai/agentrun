#!/usr/bin/env python3
"""attestation-current: does an approval still describe the pull request's own change?

A pull request's own diff is the diff from its merge base with the base branch to the commit. Merging the base branch into
the pull request moves that merge base and leaves the diff as it was, so a main merge keeps an approval current; a push that
changes what the pull request does changes the diff and makes every earlier approval stale.

The diff is reduced to a diff id, which ignores what a main merge may legitimately change around the pull request's lines:
  - text files: the zero-context diff, without blob ids and hunk line numbers (a hunk moved by main's edits elsewhere in the
    file is the same change);
  - files named in keyed.json (generated or merged-by-key JSON: locale catalogs, served API snapshots): the set of
    (key path, old value, new value) changes, so key order, formatting, a trailing comma and keys main added do not count,
    while any key the pull request adds, removes or rewords does;
  - binary files: the old and new blob ids;
  - file modes, additions and deletions always count. Renames count as a deletion plus an addition.
An approval also stays current when merging the approved commit into the base branch's tip and merging the head into it
give the same tree, both without conflicts: the head lands exactly what the approved commit would. That covers a branch
whose own diff shrank because part of it reached main another way (a stacked base pull request squash-merged, the same fix
landed separately), which the diff id alone counts as a change.

`ci` mode (GitHub Actions, pull_request, pull_request_review and merge_group events) passes only when, among reviewers with
write access to the repository (permission admin, maintain or write, read from the collaborator permission API: a review's
author_association hides private org membership), one reviewer's latest decisive review (APPROVED, CHANGES_REQUESTED or
DISMISSED; COMMENTED does not decide) is APPROVED on a commit that lands the same tree or has the head's diff id. Every doubt fails: no approval, a commit
that cannot be fetched, no single merge base, a merge-queue ref that names no open pull request, any git or API error.

`diff-id` mode prints a commit's diff id against a base ref, for checking locally before asking for a review:
    python3 .github/attestation/attestation_current.py diff-id origin/main HEAD
Standard library only.
"""
import fnmatch, hashlib, json, os, re, subprocess, sys, urllib.error, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
WRITE_PERMISSIONS = {'admin', 'maintain', 'write'}
DECISIVE = {'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'}
QUEUE_REF = re.compile(r'^(?:refs/heads/)?gh-readonly-queue/(?P<base>.+)/pr-(?P<number>\d+)-[0-9a-f]{40}$')
SHA = re.compile(r'^[0-9a-f]{40}$')
HISTORY_DAYS = 60
MISSING = object()


class Doubt(Exception):
    """Anything that keeps the check from proving the approval current: the check fails."""


def git(*args, cwd=None, binary=False):
    p = subprocess.run(['git', '-c', 'core.quotepath=off', *args], cwd=cwd, capture_output=True, timeout=600)
    if p.returncode != 0:
        raise Doubt(f"git {' '.join(args[:3])}: {p.stderr.decode('utf-8', 'replace').strip()[-300:]}")
    return p.stdout if binary else p.stdout.decode('utf-8', 'replace')


def keyed_globs(path=os.path.join(HERE, 'keyed.json')):
    with open(path) as fh:
        globs = json.load(fh).get('keyed_json', [])
    if not all(isinstance(g, str) for g in globs):
        raise Doubt('keyed.json: keyed_json must be a list of path globs')
    return globs


def merge_base(base_tip, commit, cwd=None):
    bases = git('merge-base', '--all', base_tip, commit, cwd=cwd).split()
    if len(bases) != 1:
        raise Doubt(f'{commit[:10]} has {len(bases)} merge bases with {base_tip}: cannot tell its own diff')
    return bases[0]


def blob(commit, path, cwd=None):
    p = subprocess.run(['git', 'cat-file', 'blob', f'{commit}:{path}'], cwd=cwd, capture_output=True, timeout=600)
    return p.stdout if p.returncode == 0 else MISSING


def flatten(value, prefix=()):
    """{key path: canonical JSON} for every leaf; lists are leaves, objects recurse."""
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            out.update(flatten(v, prefix + (k,)))
        return out if out or not prefix else {prefix: '{}'}
    return {prefix: json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'))}


def keyed_component(old, new):
    """Key-level change list of a JSON file, or None when a side does not parse (the caller falls back to text)."""
    try:
        a = flatten(json.loads(old.decode('utf-8'))) if old is not MISSING else {}
        b = flatten(json.loads(new.decode('utf-8'))) if new is not MISSING else {}
    except (ValueError, UnicodeDecodeError):
        return None
    changes = sorted([list(k), a.get(k), b.get(k)] for k in set(a) | set(b) if a.get(k) != b.get(k))
    return ['json', old is MISSING, new is MISSING, changes]


def text_component(base, commit, path, cwd=None):
    raw = git('diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--diff-algorithm=myers', '-U0',
              base, commit, '--', path, cwd=cwd, binary=True)
    lines = []
    for line in raw.split(b'\n'):
        if line.startswith(b'index '):
            continue                      # blob ids change with every main merge
        lines.append(b'@@' if line.startswith(b'@@') else line)   # hunk line numbers move with main's edits
    return ['text', hashlib.sha256(b'\n'.join(lines)).hexdigest()]


def components(base_tip, commit, keyed, cwd=None):
    """{path: component} of `commit`'s own diff against its merge base with `base_tip`."""
    base = merge_base(base_tip, commit, cwd)
    raw = git('diff', '--raw', '--no-renames', '--no-abbrev', '-z', base, commit, cwd=cwd)
    fields = raw.split('\0')
    numstat = git('diff', '--numstat', '--no-renames', '-z', base, commit, cwd=cwd).split('\0')
    binary = {e.split('\t', 2)[2] for e in numstat if e.startswith('-\t-\t')}
    out = {}
    for i in range(0, len(fields) - 1, 2):
        meta, path = fields[i], fields[i + 1]
        if not meta.startswith(':'):
            raise Doubt(f'unexpected git diff --raw output near {path!r}')
        old_mode, new_mode, old_id, new_id, status = meta[1:].split(' ')
        modes = [old_mode, new_mode]
        if path in binary:
            out[path] = ['binary', modes, old_id, new_id]
            continue
        if any(fnmatch.fnmatchcase(path, g) for g in keyed):
            comp = keyed_component(blob(base, path, cwd), blob(commit, path, cwd))
            if comp is not None:
                if comp[3] or comp[1] != comp[2] or old_mode != new_mode:
                    out[path] = comp + [modes]
                continue                  # a formatting-only change of a keyed file is not part of the change
        out[path] = text_component(base, commit, path, cwd) + [modes]
    return out


def merged_tree(base_tip, commit, cwd=None):
    """Tree id of `commit` merged into `base_tip`, or None when that merge conflicts."""
    p = subprocess.run(['git', 'merge-tree', '--write-tree', '--no-messages', base_tip, commit], cwd=cwd, capture_output=True,
                       text=True, timeout=600)
    if p.returncode == 1:
        return None
    if p.returncode != 0:
        raise Doubt(f'git merge-tree {commit[:10]}: {p.stderr.strip()[-300:]}')
    return p.stdout.split()[0]


def diff_id(comps):
    return hashlib.sha256(json.dumps(sorted(comps.items()), ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def current_approvals(reviews, is_writer):
    """Commit ids of approvals that still stand: each writer's latest decisive review, when it is APPROVED."""
    latest = {}
    for r in sorted(reviews, key=lambda r: (r.get('submitted_at') or '', r.get('id') or 0)):
        login = (r.get('user') or {}).get('login')
        if login and r.get('state') in DECISIVE:
            latest[login] = r
    return {login: r.get('commit_id') for login, r in sorted(latest.items())
            if r.get('state') == 'APPROVED' and r.get('commit_id') and is_writer(login)}


def verdict(base_tip, head, reviews, keyed, is_writer, cwd=None):
    """(passed, report lines)."""
    approvals = current_approvals(reviews, is_writer)
    if not approvals:
        return False, ['No current approval from a reviewer with write access: nothing to keep current yet.']
    head_comps = components(base_tip, head, keyed, cwd)
    want = diff_id(head_comps)
    lines = [f'Head {head[:10]}: diff id {want[:16]}, {len(head_comps)} file(s) in its own diff.']
    head_tree = None
    for login, commit in approvals.items():
        if commit == head:
            return True, lines + [f'Approved by {login} on the head itself.']
        head_tree = head_tree or merged_tree(base_tip, head, cwd) or ''
        if head_tree and merged_tree(base_tip, commit, cwd) == head_tree:
            return True, lines + [f'Approved by {login} on {commit[:10]}, which lands the same tree on {base_tip} as the head ({head_tree[:16]}).']
        comps = components(base_tip, commit, keyed, cwd)
        got = diff_id(comps)
        if got == want:
            return True, lines + [f'Approved by {login} on {commit[:10]}, whose own diff is the same change (diff id {got[:16]}).']
        changed = sorted(p for p in set(comps) | set(head_comps) if comps.get(p) != head_comps.get(p))
        lines.append(f'Approval by {login} on {commit[:10]} is stale: its own diff (diff id {got[:16]}) differs in '
                     f'{len(changed)} file(s): ' + ', '.join(changed[:20]) + (' ...' if len(changed) > 20 else ''))
    return False, lines + ['The pull request changed after its approval: it needs a new approval on this head.']


def api(path, token, missing=MISSING):
    """GET a GitHub API path; a 404 returns `missing` when one is given, every other failure is a doubt."""
    url = f"{os.environ.get('GITHUB_API_URL', 'https://api.github.com')}{path}"
    req = urllib.request.Request(url, headers={'Authorization': f'Bearer {token}', 'Accept': 'application/vnd.github+json',
                                               'X-GitHub-Api-Version': '2022-11-28'})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as e:
        if e.code == 404 and missing is not MISSING:
            return missing
        raise Doubt(f'GitHub API {path}: {e}') from e
    except Exception as e:  # noqa: BLE001 - every API failure is a doubt
        raise Doubt(f'GitHub API {path}: {e}') from e


def writer_check(repo, token):
    """login -> has write access to the repository (a non-collaborator is not a writer); cached per login."""
    cache = {}

    def is_writer(login):
        if login not in cache:
            perm = api(f'/repos/{repo}/collaborators/{urllib.parse.quote(login)}/permission', token, missing={})
            cache[login] = perm.get('permission') in WRITE_PERMISSIONS
        return cache[login]
    return is_writer


def reviews_of(repo, number, token):
    out, page = [], 1
    while True:
        batch = api(f'/repos/{repo}/pulls/{number}/reviews?per_page=100&page={page}', token)
        out += batch
        if len(batch) < 100:
            return out
        page += 1


def fetch(base_ref, commits):
    """Base branch and the needed commits, without blobs (they come on demand); deepen to full history only if needed."""
    since = f'--shallow-since={HISTORY_DAYS} days ago'
    refspec = f'+refs/heads/{base_ref}:refs/remotes/origin/{base_ref}'
    git('fetch', '--no-tags', '--filter=blob:none', since, 'origin', refspec, *sorted(set(commits)))
    try:
        for c in commits:
            merge_base(f'origin/{base_ref}', c)
    except Doubt:
        if os.path.exists(os.path.join(git('rev-parse', '--git-dir').strip(), 'shallow')):
            git('fetch', '--no-tags', '--filter=blob:none', '--unshallow', 'origin', refspec, *sorted(set(commits)))


def ci():
    event_name = os.environ['GITHUB_EVENT_NAME']
    repo, token = os.environ['GITHUB_REPOSITORY'], os.environ['GH_TOKEN']
    with open(os.environ['GITHUB_EVENT_PATH']) as fh:
        event = json.load(fh)
    if event_name == 'merge_group':
        m = QUEUE_REF.match(event['merge_group']['head_ref'])
        if not m:
            raise Doubt(f"merge group ref {event['merge_group']['head_ref']!r} names no pull request")
        pr = api(f"/repos/{repo}/pulls/{m['number']}", token)
        if pr.get('state') != 'open':
            raise Doubt(f"pull request #{m['number']} is {pr.get('state')}")
    elif event_name in ('pull_request', 'pull_request_review'):
        pr = event['pull_request']
    else:
        raise Doubt(f'unsupported event {event_name}')
    number, head, base_ref = pr['number'], pr['head']['sha'], pr['base']['ref']
    if not SHA.match(head or ''):
        raise Doubt(f'head {head!r} is not a commit id')
    reviews = reviews_of(repo, number, token)
    is_writer = writer_check(repo, token)
    approved = [c for c in current_approvals(reviews, is_writer).values() if SHA.match(c)]
    fetch(base_ref, [head] + approved)
    passed, lines = verdict(f'origin/{base_ref}', head, reviews, keyed_globs(), is_writer)
    return passed, [f'Pull request #{number} into {base_ref} ({event_name}).'] + lines


def report(passed, lines):
    text = ('attestation-current: PASS' if passed else 'attestation-current: FAIL') + '\n' + '\n'.join(f'- {l}' for l in lines)
    print(text)
    summary = os.environ.get('GITHUB_STEP_SUMMARY')
    if summary:
        with open(summary, 'a') as fh:
            fh.write(text + '\n')


def main(argv):
    if argv[:1] == ['diff-id'] and len(argv) == 3:
        comps = components(argv[1], git('rev-parse', argv[2]).strip(), keyed_globs())
        print(diff_id(comps))
        for path, comp in sorted(comps.items()):
            print(f'  {comp[0]:6} {path}')
        return 0
    if argv[:1] != ['ci']:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    try:
        passed, lines = ci()
    except Doubt as e:
        passed, lines = False, [f'Could not prove the approval current: {e}']
    except Exception as e:  # noqa: BLE001 - fail closed on anything unexpected
        passed, lines = False, [f'Unexpected error, failing closed: {type(e).__name__}: {e}']
    report(passed, lines)
    return 0 if passed else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
