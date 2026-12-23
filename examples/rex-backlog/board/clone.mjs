// A bare clone of the repository. Agents' commits pass through it on their way to GitHub. None is ever
// checked out, so nothing an agent wrote runs on this machine.
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exec } from "./exec.mjs";
import { queue } from "./queue.mjs";

const SETTINGS = [
  "core.hooksPath=/dev/null",
  "fetch.fsckObjects=true",
  "credential.helper=",
  "credential.helper=!gh auth git-credential",
];

export class Clone {
  constructor(repo, dir) {
    this.url = `https://github.com/${repo}.git`;
    this.dir = dir;
    this.inTurn = queue(); // git locks what it fetches into
  }

  git(...args) {
    const settings = SETTINGS.flatMap((setting) => ["-c", setting]);
    return exec("git", ["-C", this.dir, ...settings, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  }

  async open() {
    await exec("git", ["init", "-q", "--bare", this.dir]);
    await this.fetchMain();
  }

  fetchMain() {
    return this.git("fetch", "-q", this.url, "+refs/heads/main:refs/heads/main");
  }

  /** Reads the commits an agent handed in as a git bundle. Returns { sha }, or { refused } with the reason. */
  take(branch, bundle) {
    return this.inTurn(() => this.read(branch, bundle));
  }

  async read(branch, bundle) {
    const file = join(this.dir, "handed-in.bundle");
    await writeFile(file, bundle);
    try {
      await this.git("fetch", "-q", "--no-tags", file, `+HEAD:refs/heads/${branch}`);
    } catch {
      return { refused: "fix.bundle has no commits git can read" };
    } finally {
      await rm(file, { force: true });
    }

    await this.fetchMain();
    let changed;
    try {
      changed = await this.git("diff", "--name-only", "-z", `main...${branch}`);
    } catch {
      return { refused: "its commits do not start from main" };
    }
    const files = changed.split("\0").filter(Boolean);
    if (!files.length) return { refused: "nothing is committed" };
    // The checks are what a fix is held to, so a fix does not change them.
    if (files.some((path) => path.startsWith(".github/"))) {
      return { refused: ".github is not part of a ticket, so take your change to it out" };
    }
    return { sha: (await this.git("rev-parse", branch)).trim() };
  }

  /** Puts the branch on GitHub. It is the board's own branch, so an older go at it is replaced. */
  push(branch) {
    return this.git("push", "-q", "--force", this.url, `${branch}:refs/heads/${branch}`);
  }
}
