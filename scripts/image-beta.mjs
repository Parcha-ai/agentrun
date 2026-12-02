// Where the server image's beta tag goes: it follows npm's latest @parcha/agentrun-serve, which only moves forward
// (publish-dist-tag.mjs). release.yml's image-release job runs it once its release's image is tagged:
//
//   node scripts/image-beta.mjs --tag <release tag>
//
// It prints the release tag whose image beta should name: this release's, unless npm's latest serve is newer, then that version's
// (`v<version>`), and one line saying why on stderr. The job moves beta there and runs it again; an answer that changed means a newer
// release published in between, so it moves beta again, and the last job to write leaves beta on the newest release. The job has no
// concurrency group: GitHub keeps one job pending in a group and a newer one cancels it, which would skip that release's chart and
// GitHub release. npm's dist-tags that can't be read (publish-dist-tag.mjs's tries) exit 1, printing no tag: beta is not moved.
import { readDistTags, REGISTRY } from './publish-dist-tag.mjs';
import { compareVersions, NPM_PACKAGE, parseVersion } from './release-version.mjs';
import { isMain } from './is-main.mjs';

const USAGE = 'Usage: node scripts/image-beta.mjs --tag <release tag>';

/** `{ code: 0, tag, line }`: the release tag beta names; or `{ code, line }`, no tag. `argv` as process.argv. */
export async function main(argv, { registry = REGISTRY, fetchImpl, wait } = {}) {
  const args = argv.slice(2);
  const own = args.length === 2 && args[0] === '--tag' ? args[1] : null;
  if (!own || !/^v/.test(own) || !parseVersion(own)) return { code: 2, line: USAGE };
  const version = own.slice(1);
  const read = await readDistTags(NPM_PACKAGE, 'latest', { registry, fetchImpl, wait });
  if (!read.tags) return { code: 1, line: `npm's dist-tags for ${NPM_PACKAGE} could not be read (${read.why}): beta is not moved.` };
  const latest = read.tags.latest ?? null;
  if (latest !== null && compareVersions(latest, version) > 0) return { code: 0, tag: `v${latest}`, line: `npm's latest ${NPM_PACKAGE} is ${latest}, newer than ${version}: beta names v${latest}.` };
  return { code: 0, tag: own, line: `npm's latest ${NPM_PACKAGE} is ${latest ?? 'absent'}, not newer than ${version}: beta names ${own}.` };
}

if (isMain(import.meta)) {
  const { code, tag, line } = await main(process.argv);
  console.error(line);
  if (tag) console.log(tag);
  process.exitCode = code;
}
