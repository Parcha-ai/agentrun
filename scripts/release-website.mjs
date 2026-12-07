// Opens the website's import pull request for a release, after the release workflow ran the website's own
// scripts/import-content.py in its checkout of Parcha-ai/agentrun-website main. With nothing changed, the website has the
// release already. Otherwise the change is committed as the website App's bot on release/<tag>-content, pushed, and opened as
// "content: import AgentRun <tag>" against main. A branch or an open pull request for it already there is a notice, so a re-run
// changes nothing. An import replaces the website's whole snapshot, so only the newest one is worth merging: a release older
// than main's, or than an import the bot has open, opens nothing, and once this release's pull request is open (or a re-run
// finds it open) every import of the bot older than the newest one open is closed as superseded. An older import holding a
// commit from anyone else (a fix a person pushed) is left open and named. The App's installation token (GH_TOKEN, scoped to the website) does every write.
//   node scripts/release-website.mjs --tag v0.1.0-beta.44 --website <checkout>   (GH_TOKEN, APP_SLUG)
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isMain } from './is-main.mjs';
import { getJson } from './release-ci-gate.mjs';
import { compareVersions, parseVersion } from './release-version.mjs';

const exec = promisify(execFile);
export const WEBSITE = 'Parcha-ai/agentrun-website';
const PAGE = 100;

/** The import's branch for `tag`: release/<tag>-content. Throws on anything that is not a release tag. */
export function importBranch(tag) {
  if (!/^v/.test(String(tag)) || !parseVersion(tag)) throw new Error(`${JSON.stringify(tag)} is not a release tag (v<version>)`);
  return `release/${tag}-content`;
}

/** The release tag an open pull request imports, when it is an import: release/<tag>-content in the website itself, against main. */
export function importTag(pull) {
  const tag = /^release\/(v.+)-content$/.exec(pull?.head?.ref ?? '')?.[1];
  return tag && parseVersion(tag) && pull.head.repo?.full_name === WEBSITE && pull.base?.ref === 'main' ? tag : undefined;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Returns the lines the job prints: a ::notice:: when there is nothing to do, else the pull request opened and what it superseded. Throws on a failure before that. */
export async function openImport({ tag, dir, token, appSlug, fetchImpl = fetch, wait = sleep }) {
  const branch = importBranch(tag);
  const git = async (...args) => (await exec('git', ['-c', 'gc.auto=0', ...args], { cwd: dir, maxBuffer: 64 * 1024 * 1024 })).stdout;
  if (!(await git('status', '--porcelain', '--untracked-files=all')).trim()) return `::notice::website already has ${tag}`;
  // The import overwrote content/release.json; HEAD still holds main's. A release that finished after a newer one would take main back.
  const current = await git('show', 'HEAD:content/release.json').then(text => JSON.parse(text).tag, () => undefined);
  if (typeof current === 'string' && parseVersion(current) && compareVersions(current, tag) > 0) return `::notice::website import skipped: the website's main has the newer ${current}`;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(appSlug))) throw new Error(`not an App slug: ${JSON.stringify(appSlug)}`);
  const bot = `${appSlug}[bot]`;
  const api = path => `https://api.github.com/${path}`;
  const read = path => getJson(api(path), { token, fetchImpl, wait });
  const send = async (method, path, body, what) => {
    const response = await fetchImpl(api(path), {
      method,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to ${what}: ${answer.message ?? 'no message'}`);
    return answer;
  };
  /** Every open pull request against the website's main, a page at a time. */
  const listOpen = async () => {
    const pulls = [];
    for (let page = 1; ; page += 1) {
      const batch = await read(`repos/${WEBSITE}/pulls?state=open&base=main&per_page=${PAGE}&page=${page}`);
      if (!Array.isArray(batch)) throw new Error('the website\'s open pull requests could not be read');
      pulls.push(...batch);
      if (batch.length < PAGE) return pulls;
    }
  };
  const botImports = pulls => pulls.filter(pull => pull.user?.login === bot).map(pull => ({ pull, tag: importTag(pull) })).filter(item => item.tag);
  const byTag = (a, b) => compareVersions(a.tag, b.tag);

  /**
   * Once `pull`, this release's import, is open: reads the open pull requests again and closes every import of the bot older
   * than the newest one open. Reading them again, not reusing the list read before opening, is what covers two release runs
   * that overlap: whichever opens second sees the other's import, and closes it or its own. An import holding a commit from
   * anyone else is left open and named. `own` is whether `pull` is the bot's: a person's pull request is never closed, even one
   * for this release's branch. Returns a line for each; a failure is a warning, never a throw: the import is open.
   */
  const supersede = async (pull, own) => {
    let open;
    try { open = botImports(await listOpen()); } catch (error) { return [`::warning::the superseded imports were not closed: ${error instanceof Error ? error.message : String(error)}`]; }
    const self = { pull, tag };
    if (own && !open.some(item => item.pull.number === pull.number)) open.push(self);
    const newest = [...open, self].reduce((a, b) => (byTag(b, a) > 0 ? b : a));
    const lines = [];
    for (const item of open.filter(item => byTag(item, newest) < 0).sort(byTag)) {
      const { number, html_url: url } = item.pull;
      try {
        const commits = await read(`repos/${WEBSITE}/pulls/${number}/commits?per_page=${PAGE}`);
        if (!Array.isArray(commits)) throw new Error('its commits could not be read');
        const others = commits.length >= PAGE || commits.some(commit => commit.author?.login !== bot || commit.committer?.login !== bot);
        if (others) { lines.push(`::notice::${url} imports the older ${item.tag} but holds commits from someone else, so it is left open: carry its fix forward, then close it`); continue; }
        await send('POST', `repos/${WEBSITE}/issues/${number}/comments`, {
          body: `Superseded by #${newest.pull.number}, which imports AgentRun ${newest.tag}. An import replaces the website's whole docs snapshot, so this older one is closed by the AgentRun release workflow. Its branch is kept.\n`,
        }, `the comment on #${number}`);
        await send('PATCH', `repos/${WEBSITE}/pulls/${number}`, { state: 'closed' }, `closing #${number}`);
        lines.push(`Closed ${url} (${item.tag}): superseded by #${newest.pull.number}`);
      } catch (error) {
        lines.push(`::warning::${url} (${item.tag}) was not closed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return lines;
  };

  const pulls = await listOpen();
  const newer = botImports(pulls).filter(item => byTag(item, { tag }) > 0).sort(byTag).at(-1);
  if (newer) return `::notice::website import skipped: ${newer.pull.html_url} imports the newer ${newer.tag}`;
  // A re-run finds the pull request its first run opened, and closes what that run left open.
  const existing = pulls.find(pull => pull.head?.ref === branch && pull.head.repo?.full_name === WEBSITE);
  if (existing) return [`::notice::website import skipped: ${existing.html_url} is open for it already`, ...await supersede(existing, existing.user?.login === bot)].join('\n');
  if ((await git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`)).trim()) return `::notice::website import skipped: the branch ${branch} exists already; with no pull request open for it, delete the branch and re-run this job to import again`;
  // The App's bot commits as GitHub shows it: <slug>[bot], with the bot user's id in its noreply address.
  const { id } = await read(`users/${encodeURIComponent(bot)}`);
  if (!Number.isInteger(id)) throw new Error(`the user id of ${bot} could not be read`);
  const identity = ['-c', `user.name=${bot}`, '-c', `user.email=${id}+${bot}@users.noreply.github.com`];
  const title = `content: import AgentRun ${tag}`;
  const command = `python3 scripts/import-content.py ${tag} --release-tag ${tag}`;
  await git('checkout', '-q', '-b', branch);
  await git('add', '-A');
  await git(...identity, 'commit', '-q', '-m', `${title}\n\nImported by the AgentRun release workflow: ${command}`);
  await git('push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  const answer = await send('POST', `repos/${WEBSITE}/pulls`, {
    title,
    head: branch,
    base: 'main',
    body: `The docs and runnable examples of [AgentRun ${tag}](https://github.com/Parcha-ai/agentrun/releases/tag/${tag}), imported by the release workflow with \`${command}\`.\n`,
  }, 'the pull request');
  return [`Opened ${answer.html_url}: ${title}`, ...await supersede(answer, true)].join('\n');
}

if (isMain(import.meta)) {
  const args = process.argv.slice(2);
  const option = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
  try {
    console.log(await openImport({ tag: option('--tag'), dir: option('--website'), token: process.env.GH_TOKEN, appSlug: process.env.APP_SLUG }));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
