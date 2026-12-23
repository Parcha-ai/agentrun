// Issues and pull requests, through the `gh` command signed in as you. The agents never get that sign-in.
import { exec } from "./exec.mjs";

/** Anybody can open an issue, but only who can triage can label one, so only labelled issues are worked on. */
export const LABEL = "backlog";

const PULL_FIELDS = [
  "number", "url", "title", "body", "state", "mergeable", "createdAt",
  "headRefOid", "headRefName", "baseRefName", "commits", "comments",
];
const PASSED = ["success", "neutral", "skipped"];

export class GitHub {
  constructor(repo) {
    this.repo = repo;
    this.diffs = new Map(); // pull request number -> { sha, files }
  }

  gh(...args) {
    return exec("gh", [...args, "--repo", this.repo]);
  }

  async json(...args) {
    return JSON.parse(await this.gh(...args));
  }

  /** The open issues that carry the label, oldest first. */
  async issues() {
    const fields = "number,title,body,url";
    const issues = await this.json("issue", "list", "--label", LABEL, "--limit", "200", "--json", fields);
    return issues
      .sort((a, b) => a.number - b.number)
      .map(({ number, title, body, url }) => ({ id: String(number), title, about: body.trim(), url }));
  }

  /** Opens a pull request for a branch, or finds the one it has. Returns its number. */
  async open({ branch, title, body }) {
    const [had] = await this.json("pr", "list", "--head", branch, "--json", "number");
    if (had) return had.number;
    const url = await this.gh(
      "pr", "create", "--base", "main", "--head", branch, "--title", title, "--body", body,
    );
    return Number(url.trim().split("/").pop());
  }

  /** A pull request as the views show it. */
  async pull(number) {
    const pull = await this.json("pr", "view", String(number), "--json", PULL_FIELDS.join(","));
    const sha = pull.headRefOid;
    const checks = await this.checks(sha);
    return {
      number,
      sha,
      url: pull.url,
      title: pull.title,
      body: withoutComments(pull.body),
      state: pull.state.toLowerCase(),
      conflicts: pull.mergeable === "CONFLICTING",
      branch: pull.headRefName,
      base: pull.baseRefName,
      opened_at: Date.parse(pull.createdAt),
      checks,
      verdict: verdict(checks),
      files: await this.files(number, sha),
      commits: pull.commits.map((commit) => ({
        sha: commit.oid.slice(0, 7),
        title: commit.messageHeadline,
      })),
      comments: pull.comments.map((comment) => ({
        by: comment.author?.login ?? "ghost",
        text: withoutComments(comment.body),
        at: Date.parse(comment.createdAt),
      })),
    };
  }

  /** The workflows GitHub Actions ran for a commit, the latest run of each. */
  async checks(sha) {
    const fields = "workflowName,status,conclusion,url,startedAt,updatedAt";
    const runs = await this.json("run", "list", "--commit", sha, "--json", fields);
    const latest = new Map();
    for (const run of runs) {
      if (!latest.has(run.workflowName)) latest.set(run.workflowName, run);
    }
    return [...latest.values()].map((run) => {
      const check = { name: run.workflowName, url: run.url };
      if (run.status !== "completed") return { ...check, state: "running" };
      const took = Date.parse(run.updatedAt) - Date.parse(run.startedAt);
      return {
        ...check,
        state: PASSED.includes(run.conclusion) ? "pass" : "fail",
        seconds: Math.round(took / 1000),
      };
    });
  }

  /** The files a pull request changes. They are read once for each commit. */
  async files(number, sha) {
    const known = this.diffs.get(number);
    if (known?.sha === sha) return known.files;
    const files = parseDiff(await this.gh("pr", "diff", String(number)));
    this.diffs.set(number, { sha, files });
    return files;
  }

  comment(number, text) {
    return this.gh("pr", "comment", String(number), "--body", text);
  }

  /** Merges the commit that was reviewed, or nothing. */
  merge({ number, sha }) {
    return this.gh("pr", "merge", String(number), "--merge", "--match-head-commit", sha);
  }

  close(number) {
    return this.gh("pr", "close", String(number));
  }
}

/** All checks in one word: "none" before GitHub has started any. */
export function verdict(checks) {
  if (!checks.length) return "none";
  if (checks.some((check) => check.state === "fail")) return "fail";
  if (checks.some((check) => check.state === "running")) return "running";
  return "pass";
}

/** Splits a diff into its files: { path, plus, minus, patch }, each patch from its first @@ line on. */
export function parseDiff(diff) {
  const parts = diff.split(/^diff --git /m).slice(1);
  return parts.map((part) => {
    const lines = part.trimEnd().split("\n");
    const start = lines.findIndex((line) => line.startsWith("@@"));
    const head = start < 0 ? lines : lines.slice(0, start);
    const patch = start < 0 ? [] : lines.slice(start);
    return {
      path: pathOf(head),
      plus: patch.filter((line) => line.startsWith("+")).length,
      minus: patch.filter((line) => line.startsWith("-")).length,
      patch: patch.join("\n"),
    };
  });
}

function pathOf(head) {
  const named = (prefix) => head.find((line) => line.startsWith(prefix))?.slice(prefix.length);
  return named("+++ b/") ?? named("--- a/") ?? named("rename to ") ?? head[0].split(" b/").pop();
}

function withoutComments(markdown) {
  return markdown.replace(/<!--[^]*?-->/g, "").trim();
}
