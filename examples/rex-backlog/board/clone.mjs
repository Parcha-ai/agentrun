// A bare clone of the repository. Agents' commits pass through it on their way to GitHub. None is ever
// checked out, so nothing an agent wrote runs on this machine.
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exec } from "./exec.mjs";
import { queue } from "./queue.mjs";

const SETTINGS = [
  "core.hooksPath=/dev/null",
  "user.name=Backlog",
  "user.email=backlog@example.com",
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
      changed = await this.git("diff", "--name-only", "--no-renames", "-z", `main...${branch}`);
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

  /** Merges main into the branch when main has moved. Returns the branch's commit, or nothing on a conflict. */
  catchUp(branch) {
    return this.inTurn(async () => {
      await this.fetchMain();
      const sha = (await this.git("rev-parse", branch)).trim();
      const behind = await this.git("rev-list", "--max-count=1", `${branch}..main`);
      if (!behind) return sha;
      let tree;
      try {
        tree = await this.git("merge-tree", "--write-tree", branch, "main");
      } catch (error) {
        if (error.code === 1) return undefined;
        throw error;
      }
      const merge = ["commit-tree", tree.trim(), "-p", branch, "-p", "main", "-m", "Merge main"];
      const merged = (await this.git(...merge)).trim();
      await this.git("update-ref", `refs/heads/${branch}`, merged);
      return merged;
    });
  }

  /** Puts the branch on GitHub. Its name is this board's alone, so what it replaces is an older go at the fix. */
  push(branch) {
    return this.git("push", "-q", "--force", this.url, `${branch}:refs/heads/${branch}`);
  }
}
