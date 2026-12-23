// The shop on GitHub: its issues are the tickets, and each fix is a pull request to main with the project's own checks.
// It uses the `gh` command, signed in as you. The agents never get that sign-in: the board pushes what they hand in.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { git } from "./backlog.mjs";

export const LABEL = "backlog"; // anybody can open an issue, and only who can triage can put a label on it
const run = promisify(execFile);
const said = async (...args) => { try { return (await run(args[0], args[1], { maxBuffer: 32e6 })).stdout; } catch (error) { throw new Error(`${args[0]} ${args[1][0]}: ${(error.stderr || error.message).trim().split("\n")[0]}`); } };
const signed = ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

const PULL = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
  number url title body state mergeable createdAt mergedAt baseRefName headRefName headRefOid
  commits(last:30){nodes{commit{abbreviatedOid messageHeadline author{name}}}}
  last:commits(last:1){nodes{commit{checkSuites(first:100){nodes{status workflowRun{databaseId}}} statusCheckRollup{contexts(first:100){nodes{__typename ... on CheckRun{name status conclusion startedAt completedAt detailsUrl} ... on StatusContext{context state targetUrl}}}}}}}
  comments(last:30){nodes{author{login} body createdAt}}}}}`;

/** What a person reads of a text on GitHub: its hidden comments, and the buttons other apps add, left out. */
const plain = (text) => (text ?? "").replace(/<!--[^]*?-->/g, "").replace(/<(a|picture|details|sup)\b[^]*?<\/\1>/g, "").replace(/<[^>\n]*>/g, "").replace(/(\n\s*-{3,}\s*)+$/, "").trim();

/** Whether GitHub Actions is through with a commit: "done", "running", or undefined before it starts. A job it has yet to list is in none of the commit's checks, but its workflow is not complete. */
const acted = (commit) => { const runs = (commit?.checkSuites?.nodes ?? []).filter((s) => s.workflowRun); return runs.length ? runs.every((s) => s.status === "COMPLETED") ? "done" : "running" : undefined; };

/** A check, or a commit status, as a view shows it. */
const checked = (c) => c.__typename === "StatusContext" ? { name: c.context, state: c.state === "SUCCESS" ? "pass" : ["PENDING", "EXPECTED"].includes(c.state) ? "running" : "fail", url: c.targetUrl } : ({ name: c.name, state: c.status !== "COMPLETED" ? "running" : ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion) ? "pass" : "fail", seconds: c.completedAt && Math.max(0, Math.round((Date.parse(c.completedAt) - Date.parse(c.startedAt)) / 1000)), url: c.detailsUrl });

export function openGitHub(shop, repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("BACKLOG_GITHUB is OWNER/REPOSITORY");
  const url = `https://github.com/${repo}.git`, [owner, name] = repo.split("/"), known = new Map();
  const api = async (method, path, fields = {}) => JSON.parse(await said("gh", ["api", "-X", method, `repos/${repo}/${path}`, ...Object.entries(fields).flatMap(([key, value]) => ["-f", `${key}=${value}`])]) || "null");
  const every = async (path) => { const all = []; for (let page = 1; ; page++) { const some = await api("GET", `${path}&per_page=100&page=${page}`); all.push(...some); if (some.length < 100) return all; } };
  const pull = async (number) => {
    const { data } = JSON.parse(await said("gh", ["api", "graphql", "-f", `query=${PULL}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`])), p = data.repository.pullRequest;
    const files = known.get(number)?.sha === p.headRefOid ? known.get(number).files : (await api("GET", `pulls/${number}/files?per_page=100`)).map((f) => ({ path: f.filename, plus: f.additions, minus: f.deletions, patch: f.patch ?? "" }));
    known.set(number, { sha: p.headRefOid, files });
    return {
      number, sha: p.headRefOid, url: p.url, title: p.title, body: plain(p.body), state: p.state.toLowerCase(), clash: p.mergeable === "CONFLICTING", at: Date.parse(p.createdAt), merged_at: p.mergedAt && Date.parse(p.mergedAt), base: p.baseRefName, branch: p.headRefName, files,
      commits: p.commits.nodes.map(({ commit: c }) => ({ sha: c.abbreviatedOid, by: c.author?.name, title: c.messageHeadline })),
      actions: acted(p.last.nodes[0]?.commit),
      checks: (p.last.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []).map(checked),
      comments: p.comments.nodes.map((c) => ({ by: c.author?.login ?? "ghost", text: plain(c.body), at: Date.parse(c.createdAt) })),
    };
  };
  return {
    repo, pull,
    /** Open issues that carry the label, oldest first. */
    issues: async () => (await every(`issues?state=open&labels=${LABEL}&sort=created&direction=asc`)).filter((i) => !i.pull_request).map((i) => ({ id: String(i.number), title: i.title, about: (i.body ?? "").trim(), url: i.html_url, agent: i.labels.map((l) => l.name).find((l) => ["claude", "codex", "pi"].includes(l)) })).sort((a, b) => a.id - b.id),
    clone: () => said("git", ["clone", "-q", ...signed, url, shop]),
    /** Brings the board's own main up to GitHub's. */
    async sync() {
      await said("git", ["-C", shop, ...signed, "fetch", "-q", url, "+refs/heads/main:refs/remotes/origin/main"]);
      git(shop, "reset", "-q", "--hard", "origin/main");
    },
    /** Pushes the card's branch, and opens its pull request if it has none. */
    async open(card) {
      await said("git", ["-C", shop, ...signed, "push", "-q", "--force", url, `ticket-${card.id}:refs/heads/${card.branch}`]);
      // GitHub can take a moment to see a branch that was just pushed.
      const had = card.pr?.number ?? (await api("GET", `pulls?state=open&head=${owner}:${card.branch}`))[0]?.number;
      const ask = () => api("POST", "pulls", { title: card.title, head: card.branch, base: "main", body: card.body_pr });
      return pull(had ?? (await ask().catch(() => new Promise((r) => setTimeout(r, 3000)).then(ask))).number);
    },
    comment: (card, text) => api("POST", `issues/${card.pr.number}/comments`, { body: text }),
    /** Merges the commit the board tested, or nothing. */
    merge: (card) => api("PUT", `pulls/${card.pr.number}/merge`, { merge_method: "merge", sha: card.head }),
  };
}
