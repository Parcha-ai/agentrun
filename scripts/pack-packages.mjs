#!/usr/bin/env node
// The workspace packages the release packs: scripts/verify-packages.mjs packs and checks each, the publish job uploads the
// published ones, and the server's image lays each from its archive (packages/serve/docker/Dockerfile, its pack stage and
// lay-packages.mjs). One list, so the image never runs a package the release does not pack, nor one laid some other way.
//   node scripts/pack-packages.mjs OUT
//       packs each built package into OUT with `npm pack --ignore-scripts`, as verify-packages does, and prints each
//       archive's name. The release's image takes its verify job's archives instead (--build-context packed=...).
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from './is-main.mjs';
import { npmExecFile } from './npm-command.mjs';

export const PACKED_DIRECTORIES = ['dsl', 'jev', 'pi-browser', 'import', 'web', 'serve', 'decisions', 'computer', 'client', 'wrapped', 'eve', 'workflow-ui', 'run-adapters', 'run-adapters-claude-agent', 'run-adapters-codex', 'run-adapters-acp', 'agentrun'];

/** Packs `directory` (under `root`/packages) into `out` with npm under `env`: packDirectory of the package's folder. */
export function packPackage(root, directory, out, env = process.env) {
  return packDirectory(join(root, 'packages', directory), out, env);
}

/** Packs the package at `cwd` into `out` with npm under `env`: npm's JSON for the archive (`name`, `version`, `filename`,
 *  `files`). A package with a scripts/pack-stage.mjs is packed from the folder that script lays (serve's: its dist bundled),
 *  not from its own; npm runs no script of either (--ignore-scripts), so the stage is this step's. Its archive's JSON adds
 *  `bundledFrom`: for each bundled file (a path in the package), the dist modules whose code it holds. Every pack of a
 *  workspace package goes through here (the verification, the release's match against the queue and its preflight repack,
 *  stranger), so each one lays the same bytes. */
export async function packDirectory(cwd, out, env = process.env) {
  const stager = join(cwd, 'scripts', 'pack-stage.mjs');
  if (!existsSync(stager)) return npmPack(cwd, out, env);
  const staged = await mkdtemp(join(tmpdir(), `agentrun-pack-${basename(cwd)}-`));
  try {
    const { stage } = await import(pathToFileURL(stager).href);
    const { from } = await stage(cwd, join(staged, 'package'));
    return { ...(await npmPack(join(staged, 'package'), out, env)), bundledFrom: from };
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

async function npmPack(cwd, out, env) {
  const { stdout } = await npmExecFile(['pack', '--ignore-scripts', '--json', '--pack-destination', out], { cwd, env, maxBuffer: 16 * 1024 * 1024, timeout: 180_000 });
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
