// The daemon cache and the login home check every parent for ownership and other writers.
// On Linux, make a private directory directly under the sticky system temp directory:
// even a private directory under TMPDIR can have a group-writable parent.
// The folders above it are the machine's, and in a user namespace root's read as the overflow uid's, which those checks
// refuse. Where a folder above would be refused, this process's lstatSync answers it as root's with no other writer;
// every other path, and every folder that passes as it is, reads as the machine has it.
import fs, { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const refused = new Set();

function answerAsRoots(path) {
  if (refused.size === 0) {
    const { lstatSync } = fs;
    fs.lstatSync = (at, options) => {
      const stat = lstatSync(at, options);
      if (stat && !options?.bigint && refused.has(at)) Object.assign(stat, { uid: 0, mode: stat.mode & ~0o022 });
      return stat;
    };
    // The checks import lstatSync by name: this gives those imports the one above.
    syncBuiltinESMExports();
  }
  refused.add(path);
}

export function ownedDirectory() {
  const dir = realpathSync(mkdtempSync(join(process.platform === "linux" ? "/tmp" : tmpdir(), "agentrun-owned-")));
  dirs.push(dir);
  const uid = process.getuid?.();
  for (let at = dirname(dir); uid !== undefined; at = dirname(at)) {
    const stat = fs.lstatSync(at);
    const open = (stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0;
    if ((stat.uid !== 0 && stat.uid !== uid) || open) answerAsRoots(at);
    if (dirname(at) === at) break;
  }
  return dir;
}
