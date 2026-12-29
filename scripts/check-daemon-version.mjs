#!/usr/bin/env node
// The Linux daemon's version moves with its source: packages/computer/src/daemon-version.ts records the version, the source
// digest and the sha256 of both binaries, and servers and runners of different releases accept each other's daemon because
// one version is one set of bytes.
//   node scripts/check-daemon-version.mjs [--base <commit>]
// It fails when the daemon's source is not the one recorded, and, against a base, when the recorded source or sha256 changed
// and the version was not raised above the base's. That the binaries are the recorded bytes is verify-packages' check, which
// has them built.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sourceDigest } from '../packages/computer/scripts/daemon-source.mjs';
import { isMain } from './is-main.mjs';

export const RECORD_FILE = 'packages/computer/src/daemon-version.ts';

/** The record in the file's text: { version, source, sha256: { amd64, arm64 } }. */
export function recordOf(text) {
  const read = (pattern, what) => {
    const found = pattern.exec(text)?.[1];
    if (found === undefined) throw new Error(`${RECORD_FILE} names no ${what}`);
    return found;
  };
  return {
    version: read(/^export const DAEMON_VERSION = "([^"]+)";$/m, 'DAEMON_VERSION'),
    source: read(/^export const DAEMON_SOURCE = "(sha256:[0-9a-f]{64})";$/m, 'DAEMON_SOURCE'),
    sha256: { amd64: read(/^\tamd64: "([0-9a-f]{64})",$/m, 'sha256 for amd64'), arm64: read(/^\tarm64: "([0-9a-f]{64})",$/m, 'sha256 for arm64') },
  };
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)-beta\.(\d+)$/;
const partsOf = (version) => {
  const parts = VERSION.exec(version);
  if (parts === null) throw new Error(`the daemon version ${version} is not <major>.<minor>.<patch>-beta.<number>`);
  return parts.slice(1).map(Number);
};

/** Whether `version` is above `than`. */
export function raised(version, than) {
  const [now, was] = [partsOf(version), partsOf(than)];
  const at = now.findIndex((part, index) => part !== was[index]);
  return at !== -1 && now[at] > was[at];
}

/** What is wrong with `record` for a tree whose daemon source is `source`, given the base's record (undefined: none); undefined when nothing is. */
export function problemOf(record, source, base) {
  partsOf(record.version);
  if (record.source !== source) {
    return `the daemon's source is ${source}, and ${RECORD_FILE} records ${record.source} for ${record.version}: raise DAEMON_VERSION there, run pnpm --filter @parcha/agentrun-computer run build:daemon, and record the source and sha256 it prints`;
  }
  if (base === undefined) return undefined;
  const same = record.source === base.source && record.sha256.amd64 === base.sha256.amd64 && record.sha256.arm64 === base.sha256.arm64;
  if (same && record.version === base.version) return undefined;
  if (raised(record.version, base.version)) return undefined;
  return `${RECORD_FILE} records another daemon than the base, and its version went from ${base.version} to ${record.version}: raise DAEMON_VERSION above ${base.version}, so no two daemons share a version`;
}

/** The record at the commit HEAD and `base` share; undefined when that commit has no such file. */
export function baseRecord(root, base) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const shared = git('merge-base', 'HEAD', base).trim();
  if (git('ls-tree', '--name-only', shared, '--', RECORD_FILE).trim() === '') return undefined;
  return recordOf(git('show', `${shared}:${RECORD_FILE}`));
}

export function check(root, base) {
  const record = recordOf(readFileSync(join(root, RECORD_FILE), 'utf8'));
  const compared = base && !/^0+$/.test(base) ? baseRecord(root, base) : undefined;
  const problem = problemOf(record, sourceDigest(join(root, 'packages/computer/daemon')), compared);
  if (problem !== undefined) throw new Error(problem);
  return record;
}

function main() {
  const at = process.argv.indexOf('--base');
  const record = check(resolve(dirname(fileURLToPath(import.meta.url)), '..'), at === -1 ? undefined : process.argv[at + 1]);
  console.log(`Daemon version: ${record.version} is this tree's daemon source.`);
}
if (isMain(import.meta)) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
