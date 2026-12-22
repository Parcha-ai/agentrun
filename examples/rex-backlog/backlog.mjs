// The shop's side of the demo: checks an agent's fix on a branch of its own, and merges it once it is approved.
import { spawnSync } from "node:child_process";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function git(shop, ...args) {
  const run = spawnSync("git", ["-C", shop, "-c", "user.name=Backlog", "-c", "user.email=backlog@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ${args[0]}: ${run.stderr.trim()}`);
  return run.stdout;
}

/** A copy of the shop at `to`, bugs included, as a git repository of its own. */
export function openShop(from, to) {
  cpSync(from, to, { recursive: true });
  git(to, "init", "-q", "-b", "main");
  git(to, "add", "-A");
  git(to, "commit", "-q", "-m", "The shop");
}

/** Runs a ticket's check on the shop in `shop`. The fix is an agent's code, so it may read the shop and nothing else. */
export function check(shop, file) {
  const run = spawnSync(process.execPath, ["--permission", `--allow-fs-read=${shop}`, join(shop, "check", `${file}.mjs`)], { encoding: "utf8", timeout: 10_000, env: {} });
  const said = /AssertionError[^:]*: (.*)/.exec(run.stderr)?.[1] ?? /^\w*Error.*$/m.exec(run.stderr)?.[0];
  return run.status === 0 ? { ok: true, line: "check passes" } : { ok: false, line: said ?? "the check did not finish" };
}

/** Puts a fix on the ticket's branch when its check passes there. Main keeps what it had either way. */
export function propose(shop, t, source) {
  const branch = `ticket-${t.id}`;
  git(shop, "checkout", "-q", "-B", branch, "main");
  try {
    writeFileSync(join(shop, "src", `${t.file}.mjs`), source);
    const result = check(shop, t.file);
    if (!result.ok) return result;
    const diff = git(shop, "diff", "--unified=1");
    if (!diff) return { ok: false, line: "nothing changed" };
    const [added, removed] = git(shop, "diff", "--numstat").split("\t");
    git(shop, "commit", "-q", "-a", "-m", `${t.title} (#${t.id})`);
    return { ok: true, line: `+${added} −${removed}, check passes`, diff };
  } finally { git(shop, "checkout", "-q", "-f", "main"); }
}

export const merge = (shop, t) => git(shop, "merge", "-q", "--no-ff", "-m", `Merge ticket ${t.id}: ${t.title}`, `ticket-${t.id}`);

export const prompt = (t) => `Ticket ${t.id}: ${t.title}.
${t.about}
The code is inputs/shop/src/${t.file}.mjs and its check is inputs/shop/check/${t.file}.mjs.${t.ask ? ` ${t.ask}` : ""}
Read both, fix the code in place, and run: node inputs/shop/check/${t.file}.mjs
Do not edit the check. Before each step say in under eight words what you are doing. End with one short sentence.`;
