// `node seed.mjs OWNER/REPOSITORY` puts the shop on that repository's main and opens its issues, for a board that works on
// GitHub. Run it again for another go: main becomes the shop with its bugs again, in a new commit, and new issues are opened.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LABEL } from "./github.mjs";

const here = dirname(fileURLToPath(import.meta.url)), repo = process.argv[2] ?? "";
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { console.error("usage: node seed.mjs OWNER/REPOSITORY"); process.exit(1); }
const dir = mkdtempSync(join(tmpdir(), "backlog-seed-")), url = `https://github.com/${repo}.git`;
const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=Backlog", "-c", "user.email=backlog@example.com", "-c", "commit.gpgsign=false", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", ...args], { encoding: "utf8" });
const api = (method, path, ...fields) => JSON.parse(execFileSync("gh", ["api", "-X", method, `repos/${repo}/${path}`, ...fields.flatMap((f) => ["-f", f])], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
try {
  git("clone", "-q", url, ".");
  const has = git("ls-files").trim().split("\n").filter(Boolean);
  // Only a repository that is empty, or whose main holds nothing but this script's commits and the team's merges, is written to.
  const other = has.length && git("log", "--first-parent", "--format=%ae%x09%s").trim().split("\n").map((l) => l.split("\t")).find(([by, said]) => !(by === "backlog@example.com" && ["The shop", "Start the shop over"].includes(said)) && !/^Merge pull request #\d+ from [\w.-]+\/[a-z]+\d*\/issue-\d+$/.test(said));
  if (other) throw new Error(`${repo} has something else in it, "${other[1]}": use an empty repository`);
  if (!has.length) git("symbolic-ref", "HEAD", "refs/heads/main");
  for (const name of readdirSync(dir)) if (name !== ".git") rmSync(join(dir, name), { recursive: true });
  cpSync(join(here, "shop"), dir, { recursive: true });
  git("add", "-A");
  if (git("status", "--porcelain")) { git("commit", "-q", "-m", has.length ? "Start the shop over" : "The shop"); git("push", "-q", "origin", "HEAD:main"); }
  for (const [name, color] of [[LABEL, "fbca04"], ["claude", "e08a6b"], ["codex", "a78bfa"], ["pi", "f472b6"]]) { try { api("POST", "labels", `name=${name}`, `color=${color}`); } catch { /* it is there */ } }
  for (const i of api("GET", `issues?state=open&labels=${LABEL}&per_page=100`)) if (!i.pull_request) api("PATCH", `issues/${i.number}`, "state=closed", "state_reason=not_planned");
  for (const p of api("GET", "pulls?state=open&per_page=100")) if (/^[a-z]+\d*\/issue-\d+$/.test(p.head.ref)) api("PATCH", `pulls/${p.number}`, "state=closed"); // what the last go left open
  const tickets = JSON.parse(readFileSync(join(here, "tickets.json"), "utf8"));
  for (const t of tickets) console.log(api("POST", "issues", `title=${t.title}`, `body=${t.about}`, `labels[]=${LABEL}`, `labels[]=${t.agent}`).html_url);
  // GitHub takes a moment to list what was just filed.
  for (let i = 0; i < 30 && api("GET", `issues?state=open&labels=${LABEL}&per_page=100`).length < tickets.length; i++) await new Promise((r) => setTimeout(r, 1000));
} catch (error) { console.error(error.stderr?.trim() || error.message); process.exitCode = 1; }
finally { rmSync(dir, { recursive: true, force: true }); }
