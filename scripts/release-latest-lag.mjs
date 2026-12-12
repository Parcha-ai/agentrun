// `node scripts/release-latest-lag.mjs <directory>...`, for release.yml's launcher step: prints `<name>@<version>` for each package
// whose npm latest names an older version, so the step moves latest there. npm leaves latest alone for a version it lists while a
// newer upload waits (serve stayed on beta.617 through beta.623). An unread package is named on stderr, skipped, and the exit is 1.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDistTags, REGISTRY } from './publish-dist-tag.mjs';
import { compareVersions } from './release-version.mjs';
import { isMain } from './is-main.mjs';

/** `{ code, moves, unread }` for the package directories in `argv` (as process.argv). */
export async function main(argv, { root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), registry = REGISTRY, fetchImpl = fetch, wait } = {}) {
  const moves = [];
  const unread = [];
  for (const directory of argv.slice(2)) {
    const { name, version } = JSON.parse(await readFile(join(root, 'packages', directory, 'package.json'), 'utf8'));
    const read = await readDistTags(name, 'latest', { registry, fetchImpl, ...(wait ? { wait } : {}) });
    if (!read.tags) unread.push(`npm's dist-tags could not be read for ${name}: ${read.why}`);
    else if (read.tags.latest == null || compareVersions(read.tags.latest, version) < 0) moves.push(`${name}@${version}`);
  }
  return { code: unread.length ? 1 : 0, moves, unread };
}

if (isMain(import.meta)) {
  const { code, moves, unread } = await main(process.argv);
  for (const spec of moves) console.log(spec);
  for (const line of unread) console.error(line);
  process.exitCode = code;
}
