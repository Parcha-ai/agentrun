// Issues and pull requests, through the `gh` command signed in as you. The agents never get that sign-in.
import { exec } from "./exec.mjs";

/** Anybody can open an issue, but only who can triage can label one, so only labelled issues are worked on. */
export const LABEL = "backlog";

const PULL_FIELDS = [
  "number", "url", "title", "body", "state", "mergeable", "createdAt",
  "headRefOid", "headRefName", "baseRefName", "commits", "comments", "statusCheckRollup",
];
const PASSED = ["SUCCESS", "NEUTRAL", "SKIPPED"];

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
    const checks = readChecks(pull.statusCheckRollup ?? []);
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

/** The checks of a commit, the latest of each: jobs of GitHub Actions, and what other services report. */
export function readChecks(rollup) {
  const latest = new Map();
  for (const check of rollup.toSorted((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) {
    latest.set(`${check.workflowName}/${check.name ?? check.context}`, check);
  }
  return [...latest.values()].map((check) => {
    const read = {
      name: check.name ?? check.context,
      url: check.detailsUrl ?? check.targetUrl,
      workflow: check.workflowName,
    };
    const result = check.conclusion || check.state;
    if (!result || ["PENDING", "EXPECTED"].includes(result)) return { ...read, state: "running" };
    const took = Date.parse(check.completedAt) - Date.parse(check.startedAt);
    return {
      ...read,
      state: PASSED.includes(result) ? "pass" : "fail",
      seconds: took ? Math.round(took / 1000) : undefined,
    };
  });
}

/** All checks in one word: "none" before the repository's own workflow has started. */
export function verdict(checks) {
  if (checks.some((check) => check.state === "fail")) return "fail";
  if (!checks.some((check) => check.workflow)) return "none";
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
