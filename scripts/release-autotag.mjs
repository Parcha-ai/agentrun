// Whether a push to main is a release pull request's merge, and the tag it gets: the root package.json's version moved to a
// beta version no tag names yet. release-tag.yml runs it on every push to main; anything else tags nothing.
//   node scripts/release-autotag.mjs <sha>   (prints tag=v<version> for $GITHUB_OUTPUT, or nothing; exits 1 when it can't tell)
import { execFileSync } from 'node:child_process';
import { isMain } from './is-main.mjs';

const BETA = /^\d+\.\d+\.\d+-beta\.\d+$/;

/**
 * The tag a commit whose root manifest says `version` gets, its first parent's saying `previous`, with `tags` already in the
 * repository: `v<version>` when the version moved, is a beta version, and no tag names it; else null. A version that moved
 * back, or anything that is not a version string, is never a release.
 */
export function releaseTag({ version, previous, tags }) {
  if (typeof version !== 'string' || !BETA.test(version) || version === previous) return null;
  if (!Array.isArray(tags)) throw new Error('the tags could not be read');
  const tag = `v${version}`;
  return tags.includes(tag) ? null : tag;
}

const git = args => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const versionAt = ref => {
  try { return JSON.parse(git(['show', `${ref}:package.json`])).version; } catch { return undefined; }
};

if (isMain(import.meta)) {
  const sha = process.argv[2];
  try {
    if (!/^[0-9a-f]{40}$/.test(String(sha))) throw new Error(`not a commit sha: ${JSON.stringify(sha)}`);
    const version = versionAt(sha);
    if (version === undefined) throw new Error(`package.json at ${sha} could not be read`);
    const tag = releaseTag({ version, previous: versionAt(`${sha}^1`), tags: git(['tag', '--list', 'v*']).split('\n').filter(Boolean) });
    if (tag) console.log(`tag=${tag}`);
    console.error(tag ? `${sha} moves the version to ${version}: tag ${tag}` : `${sha} is not a release pull request's merge (version ${version}); nothing to tag`);
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : 'the version could not be read'}`);
    process.exitCode = 1;
  }
}
