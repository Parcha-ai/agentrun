// `npm run seed -- OWNER/REPOSITORY` puts the Mug Shop on GitHub, bugs included, and files its nine issues.
// Run it again to start over: the shop gets its bugs back, and the issues are filed anew.
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "./board/exec.mjs";
import { LABEL } from "./board/github.mjs";

const EMAIL = "backlog@example.com"; // of the shop's first commit, so that nothing else is taken for it
const SHOP = new URL("./shop/", import.meta.url);
const TICKETS = JSON.parse(readFileSync(new URL("./tickets.json", import.meta.url), "utf8"));

async function seed(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error("usage: npm run seed -- OWNER/REPOSITORY");
  const gh = (...args) => exec("gh", [...args, "--repo", repo]);
  const list = async (...args) => JSON.parse(await gh(...args, "--limit", "200"));

  const exists = await exec("gh", ["repo", "view", repo]).then(() => true, () => false);
  if (!exists) await exec("gh", ["repo", "create", repo, "--public"]);

  const dir = mkdtempSync(join(tmpdir(), "mug-shop-"));
  try {
    await pushShop(repo, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  await gh("label", "create", LABEL, "--color", "fbca04", "--force");
  for (const { number, headRefName } of await list("pr", "list", "--json", "number,headRefName")) {
    if (/^\w+\/issue-\d+-[0-9a-f]{8}$/.test(headRefName)) await gh("pr", "close", String(number));
  }
  for (const { number } of await list("issue", "list", "--label", LABEL, "--json", "number")) {
    await gh("issue", "close", String(number), "--reason", "not planned");
  }
  for (const { title, about } of TICKETS) {
    const url = await gh("issue", "create", "--title", title, "--body", about, "--label", LABEL);
    console.log(url.trim());
  }
}

/** Makes the shop the repository's main, in a commit on top of what is there. */
async function pushShop(repo, dir) {
  const settings = [
    "user.name=Backlog", `user.email=${EMAIL}`, "commit.gpgsign=false",
    "credential.helper=", "credential.helper=!gh auth git-credential",
  ].flatMap((setting) => ["-c", setting]);
  const git = (...args) => exec("git", ["-C", dir, ...settings, ...args]);

  await git("clone", "-q", `https://github.com/${repo}.git`, ".");
  const files = readdirSync(dir).filter((name) => name !== ".git");
  const isShop = files.length && (await git("log", "--max-parents=0", "--format=%ae")).trim() === EMAIL;
  if (files.length && !isShop) {
    throw new Error(`${repo} has something else in it: name a new repository, and this makes it`);
  }
  if (!files.length) await git("symbolic-ref", "HEAD", "refs/heads/main");
  for (const name of files) rmSync(join(dir, name), { recursive: true });
  cpSync(SHOP, dir, { recursive: true });
  await git("add", "--all");
  if (!(await git("status", "--porcelain"))) return;
  const message = files.length ? "Start the shop over" : "The Mug Shop";
  await git("commit", "-q", `--author=Backlog <${EMAIL}>`, "-m", message);
  await git("push", "-q", "origin", "HEAD:main");
}

seed(process.argv[2]).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
