import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

/** A git checkout whose origin is `url`: its .git folder. */
export function checkout(dir, url) {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "remote", "add", "origin", url], { stdio: "ignore" });
  return join(repo, ".git");
}
