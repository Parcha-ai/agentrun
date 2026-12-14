// `node scripts/release-latest-lag.mjs <directory>`, for release.yml's launcher step: prints `<name>@<version>` when npm's latest for
// the package names an older version, so the step moves latest there. npm leaves latest alone for a version it lists while a newer
// upload waits (serve stayed on beta.617 through beta.623). A latest it can't read is said on stderr, and the exit is 1.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDistTags, REGISTRY } from './publish-dist-tag.mjs';
import { compareVersions } from './release-version.mjs';
import { isMain } from './is-main.mjs';

/** `{ code, line }` for the package directory argv[2]: the move (or '' when latest is that version or newer), or why latest was unread. */
export async function main(argv, { root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), registry = REGISTRY, fetchImpl = fetch, wait } = {}) {
  const { name, version } = JSON.parse(await readFile(join(root, 'packages', argv[2], 'package.json'), 'utf8'));
  const read = await readDistTags(name, 'latest', { registry, fetchImpl, ...(wait ? { wait } : {}) });
  if (!read.tags) return { code: 1, line: `npm's dist-tags could not be read for ${name}: ${read.why}` };
  return { code: 0, line: read.tags.latest == null || compareVersions(read.tags.latest, version) < 0 ? `${name}@${version}` : '' };
}

if (isMain(import.meta)) {
  const { code, line } = await main(process.argv);
  if (line) (code ? console.error : console.log)(line);
  process.exitCode = code;
}
