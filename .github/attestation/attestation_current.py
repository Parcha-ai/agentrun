#!/usr/bin/env python3
"""attestation-current: does an approval still describe the pull request's own change?

A pull request's own change is the diff from its merge base with the base branch to the commit. Merging the base branch into
the pull request moves that merge base and leaves the change as it was, so a main merge keeps an approval current; a push that
changes what the pull request does makes every earlier approval stale.

An approval on commit A stays current for head H when A's own change, replayed onto H's merge base, is exactly H:
  - the replay is a three-way merge (git merge-tree --merge-base) of A onto H's merge base with A's merge base as the
    common ancestor, so every approved edit is placed by its surrounding lines. A main merge that moved the edits keeps
    them; the same lines edited somewhere else, an extra edit inside a merge commit, or a conflict resolved differently
    are a different tree. Part of the change reaching main another way (a stacked base squash-merged) replays cleanly;
  - files named in keyed.json (generated or merged-by-key JSON: locale catalogs, served API snapshots) are compared by
    their (key path, old value, new value) changes, so key order, formatting and keys main added do not count, while any
    key the pull request adds, removes or rewords does. A keyed file that conflicts only on main's neighbouring keys passes;
  - every other difference counts: text, binary content, modes, additions, deletions. A conflicted non-keyed path always
    counts, because the head's resolution of it was not reviewed.

`ci` mode (GitHub Actions, pull_request, pull_request_review and merge_group events) passes only when, among reviewers with
write access to the repository (permission admin, maintain or write, read from the collaborator permission API: a review's
author_association hides private org membership), one reviewer's latest decisive review (APPROVED, CHANGES_REQUESTED or
DISMISSED; COMMENTED does not decide) is APPROVED on a commit whose replayed change is exactly the head.
Every doubt fails: no approval, a commit that cannot be fetched, no single merge base, a merge-queue ref that names no open pull request, any git or API error.

`diff-id` mode prints a location-free summary id of a commit's own change against a base ref (a quick local look; the
check itself compares replayed trees):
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


def replay(base_tip, approved, head, cwd=None):
    """The approved commit's own change replayed onto the head's merge base: (old base, new base, tree, conflicted paths).

    A three-way merge of the approved commit onto the head's merge base, with the approved commit's merge base as the
    common ancestor. It places every approved edit by its surrounding lines, so a main merge that moved the edits keeps
    them where they were, and an edit moved to other lines is a different tree."""
    old, new = merge_base(base_tip, approved, cwd), merge_base(base_tip, head, cwd)
    p = subprocess.run(['git', 'merge-tree', '--write-tree', '--name-only', '--no-messages', f'--merge-base={old}', new, approved],
                       cwd=cwd, capture_output=True, text=True, timeout=600)
    if p.returncode not in (0, 1) or not p.stdout.strip():
        raise Doubt(f'git merge-tree {approved[:10]} onto {new[:10]}: {p.stderr.strip()[-300:]}')
    out = p.stdout.split('\n')
    return old, new, out[0].strip(), sorted({line for line in out[1:] if line} if p.returncode == 1 else set())


def stale_paths(base_tip, approved, head, keyed, cwd=None):
    """(new base, paths where the head differs from the approved change replayed onto its merge base).

    A path in keyed.json differs only when its key-level change does (old base to approved against new base to head), so a
    regenerated locale catalog or snapshot after a main merge does not count. A conflicted path always differs: the head's
    resolution of it was not reviewed."""
    old, new, tree, conflicted = replay(base_tip, approved, head, cwd)
    raw = git('diff-tree', '-r', '--no-renames', '--raw', '--no-abbrev', '-z', tree, head + '^{tree}', cwd=cwd).split('\0')
    differing = {}
    for i in range(0, len(raw) - 1, 2):
        if not raw[i].startswith(':'):
            raise Doubt(f'unexpected git diff-tree output near {raw[i + 1]!r}')
        old_mode, new_mode = raw[i][1:].split(' ')[:2]
        differing[raw[i + 1]] = old_mode == new_mode or '000000' in (old_mode, new_mode)
    bad = set(conflicted)
    for path, same_mode in differing.items():
        if same_mode and path not in conflicted and any(fnmatch.fnmatchcase(path, g) for g in keyed):
            a = keyed_component(blob(old, path, cwd), blob(approved, path, cwd))
            if a is not None and a == keyed_component(blob(new, path, cwd), blob(head, path, cwd)):
                continue
        bad.add(path)
    for path in conflicted:
        # a mode change on the head is not part of the key-level comparison: such a path stays stale
        if differing.get(path, True) and any(fnmatch.fnmatchcase(path, g) for g in keyed):
            a = keyed_component(blob(old, path, cwd), blob(approved, path, cwd))
            if a is not None and a == keyed_component(blob(new, path, cwd), blob(head, path, cwd)):
                bad.discard(path)         # a keyed file conflicts on main's neighbouring keys; its own key changes match
    return new, sorted(bad)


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
    lines = [f'Head {head[:10]}.']
    for login, commit in approvals.items():
        if commit == head:
            return True, lines + [f'Approved by {login} on the head itself.']
        new, bad = stale_paths(base_tip, commit, head, keyed, cwd)
        if not bad:
            return True, lines + [f'Approved by {login} on {commit[:10]}: its own change, replayed onto the head\'s merge base '
                                  f'{new[:10]}, is exactly the head (keyed files compared by key).']
        lines.append(f'Approval by {login} on {commit[:10]} is stale: replayed onto the head\'s merge base {new[:10]}, it differs '
                     f'from the head in {len(bad)} file(s): ' + ', '.join(bad[:20]) + (' ...' if len(bad) > 20 else ''))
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
    try:
        git('fetch', '--no-tags', '--filter=blob:none', since, 'origin', refspec, *sorted(set(commits)))
    except Doubt:                         # every tip older than the cutoff: git refuses a date-limited fetch
        git('fetch', '--no-tags', '--filter=blob:none', 'origin', refspec, *sorted(set(commits)))
        return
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
