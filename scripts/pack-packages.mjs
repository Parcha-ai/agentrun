#!/usr/bin/env node
// The workspace packages the release packs: scripts/verify-packages.mjs packs and checks each, the publish job uploads the
// published ones, and the server's image lays each from its archive (packages/serve/docker/Dockerfile, its pack stage and
// lay-packages.mjs). One list, so the image never runs a package the release does not pack, nor one laid some other way.
//   node scripts/pack-packages.mjs OUT
//       packs each built package into OUT with `npm pack --ignore-scripts`, as verify-packages does, and prints each
//       archive's name. The release's image takes its verify job's archives instead (--build-context packed=...).
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';
import { npmExecFile } from './npm-command.mjs';

export const PACKED_DIRECTORIES = ['dsl', 'jev', 'pi-browser', 'import', 'web', 'serve', 'decisions', 'computer', 'client', 'eve', 'run-adapters', 'run-adapters-claude-agent', 'run-adapters-codex', 'run-adapters-acp', 'agentrun'];

/** Packs `directory` (under `root`/packages) into `out` with npm under `env`: npm's JSON for the archive (`name`, `version`,
 *  `filename`, `files`). */
export async function packPackage(root, directory, out, env = process.env) {
  const { stdout } = await npmExecFile(['pack', '--ignore-scripts', '--json', '--pack-destination', out], { cwd: join(root, 'packages', directory), env, maxBuffer: 16 * 1024 * 1024, timeout: 180_000 });
  const [packed] = JSON.parse(stdout);
  return packed;
}

if (isMain(import.meta)) {
  const [out] = process.argv.slice(2);
  if (!out) {
    console.error('usage: node scripts/pack-packages.mjs OUT');
    process.exit(2);
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  await mkdir(resolve(out), { recursive: true });
  for (const directory of PACKED_DIRECTORIES) console.log((await packPackage(root, directory, resolve(out))).filename);
}
