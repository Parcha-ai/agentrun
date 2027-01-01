// The daemon cache and the login home check every parent for ownership and other writers.
// On Linux, make a private directory directly under the sticky system temp directory:
// even a private directory under TMPDIR can have a group-writable parent.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

export function ownedDirectory() {
  const dir = realpathSync(mkdtempSync(join(process.platform === "linux" ? "/tmp" : tmpdir(), "agentrun-owned-")));
  dirs.push(dir);
  return dir;
}
