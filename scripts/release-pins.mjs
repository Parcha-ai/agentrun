#!/usr/bin/env node
// Which release packages an install of one release package needs. Reads the release plan and the manifests; no registry, no network.
//
//   node scripts/release-pins.mjs <package> <file>
//
// prints the packages listed in <file> (one directory per line, as .release/publish/refused) that <package> pins, at any depth,
// on one line, and nothing when it pins none of them. The publish step asks it before it holds serve or the launcher back for a
// refused upload: only a refused package it pins can leave it naming a version npm does not have. workflow-ui, which npm refused
// in every release from beta.581 to beta.604 (no trusted publisher), is pinned by neither, and serve was held back for it in
// beta.603 and beta.604. It exits 1 when it can't read the plan or a manifest, and the step then holds the package back.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';

/** The plan's packages that an install of `selected` needs: the ones its manifest names in its dependencies, peers or optional
 *  dependencies, the ones their manifests name, and so on, `selected` itself left out. In the plan's order. */
export async function releasePins(root, selected) {
  const plan = JSON.parse(await readFile(join(root, '.release/release-plan.json'), 'utf8'));
  if (!Array.isArray(plan.packages)) throw new Error('the release plan lists no packages');
  const byName = new Map(plan.packages.map(pkg => [pkg.name, pkg]));
  const needed = new Set();
  for (const queue = [selected]; queue.length;) {
    const { dependencies, peerDependencies, optionalDependencies } = JSON.parse(await readFile(join(root, 'packages', queue.shift(), 'package.json'), 'utf8'));
    for (const name of Object.keys({ ...dependencies, ...peerDependencies, ...optionalDependencies })) {
      const pkg = byName.get(name);
      if (pkg && pkg.directory !== selected && !needed.has(pkg)) { needed.add(pkg); queue.push(pkg.directory); }
    }
  }
  return plan.packages.filter(pkg => needed.has(pkg));
}

/** The directories among `candidates` that `selected` pins, in the order given. */
export async function pinnedAmong(root, selected, candidates) {
  const pins = new Set((await releasePins(root, selected)).map(pkg => pkg.directory));
  return candidates.filter(directory => pins.has(directory));
}

if (isMain(import.meta)) {
  const [selected, file, ...rest] = process.argv.slice(2);
  try {
    if (!selected || !file || rest.length) throw new Error('Usage: node scripts/release-pins.mjs <package> <file of package directories>');
    const candidates = (await readFile(file, 'utf8')).split('\n').map(line => line.trim()).filter(Boolean);
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    console.log((await pinnedAmong(root, selected, candidates)).join(' '));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'release-pins failed');
    process.exitCode = 1;
  }
}
