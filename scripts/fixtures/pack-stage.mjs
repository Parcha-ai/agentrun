// A package's scripts/pack-stage.mjs for the release tests, as serve's is: it lays what npm packs, its package.json, LICENSE and
// NOTICE as they are and dist/index.js rewritten, so a pack of the package's own folder is other bytes than the staged archive.
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function stage(root, out) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'dist'), { recursive: true });
  cpSync(join(root, 'package.json'), join(out, 'package.json'));
  for (const file of ['LICENSE', 'NOTICE']) if (existsSync(join(root, file))) cpSync(join(root, file), join(out, file));
  writeFileSync(join(out, 'dist', 'index.js'), 'export const fixture = "staged";\n');
  return { from: { 'dist/index.js': ['dist/index.js'] } };
}
