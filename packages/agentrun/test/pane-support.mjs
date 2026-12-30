import assert from "node:assert/strict";
import { test } from "node:test";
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

/** The same last lines whether a watching read finds the failure or the session closes first.
 *  A null run stands for a refused read. */
export function terminalEnds(name, label, finish) {
  const reason = "content_filter: the provider stopped this answer";
  const hostile = "boot\u001b]0;title\u0007\u001b[2J\u202eevil\nnext line\u200f " + "x".repeat(500);
  const stale = { message: "an earlier failure" };
  for (const [what, run, status, why, watch] of [
    ["failed on a watching read", { status: "failed", error: { message: reason } }, "failed", reason, true],
    ["failed with terminal controls", { status: "failed", error: { message: hostile } }, "failed", ("boot ]0;title [2J evil next line " + "x".repeat(500)).slice(0, 300)],
    ["failed without a message", { status: "failed", error: {} }, "failed"],
    ["completed", { status: "completed", error: stale }, "completed"],
    ["stopped", { status: "input_required", pending: { kind: "stopped" }, error: stale }, "stopped"],
    ["cancelled", { status: "cancelled", error: stale }, "cancelled"],
    ["read refused", null],
  ]) {
    test(`agentrun ${name} closing lines: ${what}`, { timeout: 45_000 }, async (t) => {
      const { code, err, base } = await finish(t, run, watch);
      assert.equal(code, 0, err);
      const prefix = `agentrun ${name}: run run-7 ended`;
      const back = status === "completed" || status === "stopped" ? `\n  To go on with it: agentrun ${name} --run run-7 --base-url ${base}` : "";
      const line = `${prefix}${status ? ` (${status})` : ""}: its ${label} session with it`;
      assert.equal(err.slice(err.indexOf(prefix)), `${line}${why ? `\n  Why: ${why}` : ""}${back}\n`);
      if (why) assert.equal(err.split(why).length, 2);
    });
  }
}
