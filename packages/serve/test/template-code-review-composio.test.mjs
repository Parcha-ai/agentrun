// code-review-composio: a code review on a server that reaches GitHub through Composio alone (a hosted install: no GitHub
// App, no checkout, no shell). A package of its own, with its own rules, guides and findings schema.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readPackages } from "../dist/templates.js";

const TOOLS = [
  "GITHUB_GET_A_PULL_REQUEST",
  "GITHUB_LIST_PULL_REQUESTS_FILES",
  "GITHUB_GET_REPOSITORY_CONTENT",
  "GITHUB_LIST_REVIEW_COMMENTS_ON_A_PULL_REQUEST",
  "GITHUB_LIST_REVIEWS_FOR_A_PULL_REQUEST",
  "GITHUB_CREATE_A_REVIEW_FOR_A_PULL_REQUEST",
];
const SCOPE = { owner: "${parameters.owner}", repo: "${parameters.repo}" };
/** The GitHub App server's tool names, which code-review's skill calls and this package does not have. */
const APP_TOOLS = /pull_request_read|get_file_contents|pull_request_review_write|add_comment_to_pending_review|get_review_comments|submit_pending|delete_pending/;
const GUIDES = ["review/SKILL.md", "review/REVIEWER.md", "review/DEEP.md"];

test("its skill calls only the Composio tools the package lists, posts in one COMMENT review with inline comments, and keeps its guides under 8 KB", () => {
  const pkg = readPackages().find((p) => p.name === "code-review-composio");
  for (const [path, text] of Object.entries(pkg.skills).filter(([path]) => path.endsWith(".md"))) {
    assert.doesNotMatch(text, APP_TOOLS, `${path}: no GitHub App tool`);
    assert.ok(Buffer.byteLength(text) <= 8192, `${path}: at most 8 KB, read whole on every review`);
    for (const named of text.matchAll(/\bGITHUB_[A-Z_]+\b/g)) assert.ok(TOOLS.includes(named[0]), `${path}: ${named[0]} is a tool the package lists`);
  }
  const skill = pkg.skills["review/SKILL.md"];
  assert.match(skill, /One `GITHUB_CREATE_A_REVIEW_FOR_A_PULL_REQUEST`:\n`pull_number`, `commit_id: <head_sha>`, `event: COMMENT`, `comments` with one entry per merged finding/);
  assert.match(skill, /\(`path`, `line`, `side: RIGHT`, and `start_line` with `start_side: RIGHT`/);
  assert.match(skill, /There is none here: no shell, no `repo\/`/);
  assert.match(skill, /Their `tools`: `\["read", "mcp:github\/GITHUB_LIST_PULL_REQUESTS_FILES",\n"mcp:github\/GITHUB_GET_REPOSITORY_CONTENT"\]`/);
});

test("no step needs a shell, the changed files are read page by page, and a re-review applies its previous findings though last_reviewed_sha is always none here", () => {
  const pkg = readPackages().find((p) => p.name === "code-review-composio");
  // The three guides; CODEREVIEW.md's one `git grep` is an evidence rule a
  // read also meets ("only after a read or a `git grep` shows it"), not a step.
  for (const guide of GUIDES) {
    assert.doesNotMatch(pkg.skills[guide], /\bgit (show|diff|log|grep|ls-files)\b|\bcd repo\b|\bnl -ba\b|`grep -|`sed -n/, `${guide}: every read is a GitHub tool call; there is no shell`);
  }
  for (const guide of ["review/REVIEWER.md", "review/DEEP.md"]) {
    const text = pkg.skills[guide];
    assert.match(text, /`per_page` 100, then\n {2}`page` 2, 3 and on until a page holds fewer than 100/, `${guide}: a pull request past 100 files is read whole`);
    assert.match(text, /\*\*Re-review\*\* \(`previous_findings` given; `last_reviewed_sha` is none here, so review every hunk\): Never/, `${guide}: the previous findings apply on every re-review`);
  }
});

test("the package: no computer and no checkout, one required Composio GitHub need with every tool held to the repository and the review held to COMMENT, and a trigger on each new pull request there", () => {
  const pkg = readPackages().find((p) => p.name === "code-review-composio");
  const review = readPackages().find((p) => p.name === "code-review");
  assert.deepEqual([pkg.tools, pkg.computer, pkg.checkout, pkg.toolPolicy], [["read", "subagent"], ["none"], undefined, { web_fetch: "deny", web_search: "deny", browser: "deny" }]);
  assert.deepEqual(Object.keys(pkg.skills).sort(), ["review/CODEREVIEW.md", "review/DEEP.md", "review/REVIEWER.md", "review/SKILL.md", "review/findings.schema.json"]);
  assert.deepEqual([pkg.output, pkg.approvals, pkg.learning], [{ schema: "skills/review/findings.schema.json" }, "never", false]);
  assert.deepEqual([pkg.budget, pkg.parameters], [{ per_run_usd: 2 }, review.parameters], "its own cap, and code-review's parameters");
  assert.equal(pkg.mcp.length, 1);
  const [need] = pkg.mcp;
  assert.deepEqual([need.source, need.toolkit, need.tools, need.required], ["composio", "github", TOOLS, true]);
  assert.deepEqual(need.allow, TOOLS.filter((tool) => tool !== "GITHUB_CREATE_A_REVIEW_FOR_A_PULL_REQUEST"), "reads asked to be allowed; the post is the owner's tick");
  for (const tool of TOOLS) assert.deepEqual(need.pin[tool], tool === "GITHUB_CREATE_A_REVIEW_FOR_A_PULL_REQUEST" ? { ...SCOPE, event: ["COMMENT"] } : SCOPE, `${tool}: held to the one repository`);
  assert.equal(pkg.triggers.length, 1);
  const [trigger] = pkg.triggers;
  assert.deepEqual([trigger.source.kind, trigger.source.server, trigger.source.event, trigger.source.config], ["composio", "github", "GITHUB_PULL_REQUEST_CREATED", { repo: "${parameters.owner}/${parameters.repo}", state: "open" }]);
  assert.deepEqual(trigger.source.accept, [{ event: "GITHUB_PULL_REQUEST_CREATED" }]);
  assert.equal(trigger.target.kind, "start_run");
  assert.ok(pkg.evals.includes("inline-at-line"));
  assert.ok(pkg.evals.includes("re-review-force-push"));
});
