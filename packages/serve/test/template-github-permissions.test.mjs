// A template whose GitHub MCP tools need a permission the GitHub App's installation does not hold is warned of at apply,
// in plain words, on a server whose github MCP server runs on the App's tokens (auth github_app): release-notes'
// issue_write needs Issues: write. The warning is worked out from the permissions map GitHub gives for each installation
// (GET /app/installations/{id}), never from what the App's manifest asks for, and says what is missing, per tool and per
// account. A map that cannot be read says the check could not be made: it never guesses either way. The warning is one of
// the grants.<tool> family, beside a tool the server denies.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { GitHubConnect } from "../dist/github-connection.js";
import { appPermissionWarnings, TOOL_PERMISSIONS } from "../dist/template-github-permissions.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { scratch, serve, withEnv } from "./support.mjs";

const RELEASE_NOTES = { name: "release-notes", mcp: [{ server: "github", tools: ["list_releases", "pull_request_read", "issue_write"], required: false, allow: [], pin: {} }] };
const CODE_REVIEW = { name: "code-review", mcp: [{ server: "github", tools: ["pull_request_read", "pull_request_review_write", "add_comment_to_pending_review"], required: false, allow: [], pin: {} }] };
const READ_ISSUES = { installations: [{ account: "acme", permissions: { issues: "read", pull_requests: "write", metadata: "read" } }] };
const WRITE_ISSUES = { installations: [{ account: "acme", permissions: { issues: "write", pull_requests: "write", metadata: "read" } }] };
// GitHub's permission table is for private resources: on a public repository anyone who can read it may open an issue, App
// tokens included (an App with Issues: read opened one there), so the warning is about private repositories.
const WORDS = "mcp:github/issue_write needs Issues: write on a private repository, and this server's GitHub App has Issues: read on acme, so GitHub refuses it there: release-notes keeps its draft in its answer. On a public repository GitHub takes it without: anyone who can read one may open an issue there. The App's owner can add Issues: write to it on GitHub.";
const onApp = () => true;
const reads = (held) => async () => held;

test("a permissions map lacking issues: write warns for issue_write, by the template's name and the account; one that has it does not", async () => {
  assert.deepEqual(await appPermissionWarnings(RELEASE_NOTES, onApp, reads(READ_ISSUES)), [{ field: "grants.mcp:github/issue_write", reason: "not_allowed", message: WORDS }]);
  assert.equal((await appPermissionWarnings({ ...RELEASE_NOTES, name: "my-notes" }, onApp, reads(READ_ISSUES)))[0].message, WORDS.replace("release-notes", "my-notes"), "named from the template applied");
  assert.deepEqual(await appPermissionWarnings(RELEASE_NOTES, onApp, reads(WRITE_ISSUES)), [], "the installation holds Issues: write");
  // A permission the map has none of is said as none, and each short installation is named.
  const two = { installations: [{ account: "acme", permissions: { metadata: "read" } }, { account: "beta", permissions: { issues: "write" } }, { account: "gamma", permissions: { issues: "read" } }] };
  assert.match((await appPermissionWarnings(RELEASE_NOTES, onApp, reads(two)))[0].message, /has no Issues permission on acme, Issues: read on gamma, so GitHub refuses it there/);
  // A template with no tool that needs more is never warned of, and GitHub is not asked.
  let asked = 0;
  assert.deepEqual(await appPermissionWarnings(CODE_REVIEW, onApp, async () => (asked++, READ_ISSUES)), []);
  assert.equal(asked, 0);
  // Only where the github MCP server runs on the App's tokens: a saved token of the owner's own is theirs to scope.
  assert.deepEqual(await appPermissionWarnings(RELEASE_NOTES, () => false, async () => (asked++, READ_ISSUES)), []);
  assert.equal(asked, 0);
  for (const [tool, need] of Object.entries(TOOL_PERMISSIONS)) assert.ok(need.permission && need.level, `${tool} names what it needs`);
});

test("a permissions map that could not be read says the check could not be made, and warns of neither a lack nor a fit", async () => {
  const warned = await appPermissionWarnings(RELEASE_NOTES, onApp, reads({ unreadable: "GitHub gave no permissions for the installation on acme (HTTP 502)" }));
  assert.deepEqual(warned, [{ field: "grants.mcp:github/issue_write", reason: "not_set_up_here", message: "mcp:github/issue_write needs Issues: write of the GitHub App, and this server could not check whether it has it (GitHub gave no permissions for the installation on acme (HTTP 502)): if release-notes can't use it, it keeps its draft in its answer." }]);
  assert.ok(!warned[0].message.includes("refuses"), "never says GitHub refuses it");
  // No App to ask: at an apply only when GitHub was disconnected after the save listed the server (with no App the listing
  // itself refuses the apply), and said so, never guessed.
  const none = new GitHubConnect({ credentials: () => undefined, view: () => undefined }, { api: "http://127.0.0.1:9", say: () => {} });
  assert.deepEqual(await none.installationPermissions(), { unreadable: "this server has no GitHub App" });
  assert.match((await appPermissionWarnings(RELEASE_NOTES, onApp, () => none.installationPermissions()))[0].message, /could not check whether it has it \(this server has no GitHub App\): if release-notes can't use it/);
});

/** A GitHub whose GET /app/installations/{id} answers as `routes[id]` says: {status, body} at once, or {hang: true} never.
 *  The connection reads it as the App's installations `accounts` (id n is account `a<n>`). `together: n` holds every
 *  answer until n requests are open at once (or every installation was asked), then gives them all: a reader that asks
 *  fewer than n at a time never gets one, whatever the machine's speed. */
async function githubWith(t, routes, { together } = {}) {
  const seen = [];
  const held = [];
  let open = 0;
  let peak = 0;
  const answer = (res, route) => res.writeHead(route.status, { "content-type": "application/json" }).end(JSON.stringify(route.body));
  const server = createServer((req, res) => {
    const id = Number(/\/app\/installations\/(\d+)$/.exec(req.url ?? "")?.[1]);
    // Anything else on this loopback port (another program on the machine probing ports) is not the read: not counted.
    if (!Number.isInteger(id)) return void res.writeHead(404).end();
    seen.push(id);
    const route = routes[id];
    if (!route || route.hang || together) {
      open++;
      peak = Math.max(peak, open);
      res.on("close", () => open--);
    }
    if (!route || route.hang) return;
    if (!together) return answer(res, route);
    held.push([res, route]);
    if (open >= together || seen.length === Object.keys(routes).length) for (const [waiting, its] of held.splice(0)) answer(waiting, its);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const installations = Object.keys(routes).map((id) => ({ id: Number(id), account: `a${id}` }));
  const connect = new GitHubConnect({ credentials: () => ({ appId: "1", pem }), view: () => ({ installations }) }, { api: `http://127.0.0.1:${server.address().port}`, say: () => {} });
  const warned = (limits) => appPermissionWarnings(RELEASE_NOTES, onApp, () => connect.installationPermissions(undefined, limits));
  return { connect, warned, seen, peak: () => peak };
}
const ok = (permissions) => ({ status: 200, body: { permissions } });

test("many installations: the permissions read asks four at a time, and keeps reading as each answers: every account read or named, in order", { timeout: 60_000 }, async (t) => {
  const routes = {};
  for (let id = 1; id <= 20; id++) routes[id] = id <= 6 ? ok({ issues: "write" }) : { status: 404, body: { message: "Not Found" } };
  // Nothing is answered until four reads are open at once: a reader that asks fewer at a time waits out its limit and
  // reads nothing. The limit is far past what twenty loopback reads take, so it never decides the outcome here.
  const { connect, seen, peak } = await githubWith(t, routes, { together: 4 });
  const held = await connect.installationPermissions(undefined, { withinMs: 20_000 });
  assert.deepEqual(held.installations?.map((i) => i.account), ["a1", "a2", "a3", "a4", "a5", "a6"], JSON.stringify(held));
  assert.deepEqual(held.unread?.map((u) => u.account), Array.from({ length: 14 }, (_, at) => `a${at + 7}`));
  assert.equal(held.unread[0].why, "GitHub gave no permissions for the installation on a7 (HTTP 404)");
  assert.equal(seen.length, 20, "every installation asked once");
  assert.equal(peak(), 4, "four reads open at once, never more");
});

test("read and unread accounts together: the warning names every unread account and none that was read, one reason said once for all that share it", async () => {
  const writes = (n) => Array.from({ length: n }, (_, at) => ({ account: `a${at + 1}`, permissions: { issues: "write" } }));
  const cut = { installations: writes(6), unread: Array.from({ length: 14 }, (_, at) => ({ account: `a${at + 7}`, why: "no answer within 0.4 s" })) };
  assert.deepEqual(await appPermissionWarnings(RELEASE_NOTES, onApp, reads(cut)), [{ field: "grants.mcp:github/issue_write", reason: "not_set_up_here", message: "mcp:github/issue_write needs Issues: write of the GitHub App, and this server could not check whether it has it on a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17, a18, a19, a20 (no answer within 0.4 s): if release-notes can't use it there, it keeps its draft in its answer." }]);
  // Reasons that differ are said per account, in order, the read accounts still left out.
  const apart = { installations: writes(1), unread: [{ account: "a2", why: "no answer within 0.4 s" }, { account: "a3", why: "GitHub gave no permissions for the installation on a3 (HTTP 404)" }] };
  assert.match((await appPermissionWarnings(RELEASE_NOTES, onApp, reads(apart)))[0].message, /could not check whether it has it on a2 \(no answer within 0\.4 s\); a3 \(GitHub gave no permissions for the installation on a3 \(HTTP 404\)\): if release-notes can't use it there/);
});

test("installations that never answer: the permissions read answers at its limit, asks no more than four, and says the check could not be made", { timeout: 60_000 }, async (t) => {
  const routes = {};
  for (let id = 1; id <= 20; id++) routes[id] = { hang: true };
  // Every read hangs, so the read can only answer through its limit, and how fast this machine is changes nothing:
  // no account read, the reason the limit's.
  const { warned, seen, peak } = await githubWith(t, routes);
  const warnings = await warned({ withinMs: 400 });
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
  assert.equal(warnings[0].reason, "not_set_up_here");
  assert.match(warnings[0].message, /could not check whether it has it \(no answer within 0\.4 s\): if release-notes can't use it/);
  assert.ok(seen.every((id) => id <= 4), `the four reads open hold every slot, so no other installation is asked: asked ${JSON.stringify(seen)}`);
  assert.ok(peak() <= 4, `at most four reads open at once, saw ${peak()}`);
});

test("installation readers: a refusal, a missing map or an unknown level leaves that account unchecked, admin counts as write", async (t) => {
  const good = ok({ issues: "write" });
  const cases = [
    ["a non-200 (404)", { status: 404, body: { message: "Not Found" } }, /could not check whether it has it on a2 \(GitHub gave no permissions for the installation on a2 \(HTTP 404\)\)/],
    ["a 502 whose body still carries a map", { status: 502, body: { permissions: { issues: "write" } } }, /on a2 \(GitHub gave no permissions for the installation on a2 \(HTTP 502\)\)/],
    ["a 200 with no permissions map", { status: 200, body: { id: 2 } }, /on a2 \(GitHub gave no permissions for the installation on a2 \(HTTP 200\)\)/],
    ["a permissions map that is not an object", { status: 200, body: { permissions: "write" } }, /on a2 \(GitHub gave no permissions for the installation on a2 \(HTTP 200\)\)/],
    ["a level it does not know", ok({ issues: "triage" }), /on a2 \(GitHub gave a level this server does not know for issues on a2\)/],
  ];
  for (const [what, bad, said] of cases) {
    const { warned } = await githubWith(t, { 1: good, 2: bad });
    const warnings = await warned();
    assert.equal(warnings.length, 1, `${what}: ${JSON.stringify(warnings)}`);
    assert.equal(warnings[0].reason, "not_set_up_here", what);
    assert.match(warnings[0].message, said, what);
    assert.ok(!warnings[0].message.includes("refuses"), `${what}: never says GitHub refuses it`);
  }
  // Every installation unreadable: the whole check could not be made, with the reason.
  const none = await githubWith(t, { 1: { status: 500, body: null } });
  assert.match((await none.warned())[0].message, /could not check whether it has it \(GitHub gave no permissions for the installation on a1 \(HTTP 500\)\)/);
  // An unreadable account beside one short of the permission: both said, apart.
  const mixed = await githubWith(t, { 1: ok({ issues: "read" }), 2: { status: 404, body: {} } });
  const both = await mixed.warned();
  assert.deepEqual(both.map((w) => w.reason), ["not_allowed", "not_set_up_here"]);
  assert.match(both[0].message, /has Issues: read on a1, so GitHub refuses it there/);
  // GitHub's `admin` is write: it holds Issues: write, and is not named as short.
  const admin = await githubWith(t, { 1: ok({ issues: "admin" }), 2: good });
  assert.deepEqual(await admin.warned(), []);
  // A map with the permission missing says it has none.
  const bare = await githubWith(t, { 1: ok({ metadata: "read" }) });
  assert.match((await bare.warned())[0].message, /has no Issues permission on a1, so GitHub refuses it there/);
});

/** GitHub's hosted MCP as a test has it: a fake on loopback that lists the github tools the templates tick (each taking
 *  anything), never api.githubcopilot.com. Its origin is the one a github_app server may have (the server's
 *  githubMcpOrigin seam), so a template's apply lists and pins it as it would GitHub's. */
const GITHUB_TOOLS = ["list_releases", "get_latest_release", "get_release_by_tag", "list_tags", "get_tag", "list_commits", "get_commit", "list_pull_requests", "search_pull_requests", "pull_request_read", "get_file_contents", "search_issues", "list_issues", "get_label", "issue_write", "search_code", "pull_request_review_write", "add_comment_to_pending_review"];
async function githubMcp(t) {
  const fake = await startFakeMcp({ name: "github" });
  t.after(() => fake.close());
  for (const name of Object.keys(fake.tools)) delete fake.tools[name];
  for (const name of GITHUB_TOOLS) fake.tools[name] = { description: `GitHub's ${name}.`, input: { type: "object", properties: {}, additionalProperties: true }, run: () => ({ content: [{ type: "text", text: name }] }) };
  return fake;
}

/** A server whose MCP server `github` is saved as `auth` at the fake GitHub MCP (its row put in the store before the server
 *  starts: on the cutover a github_app server's save-time listing waits on the store registry's App token,
 *  github-tokens.test.mjs). */
async function savedGitHub(t, auth, options = {}) {
  const fake = await githubMcp(t);
  const data = join(await scratch(t), "agents");
  await mkdir(data, { recursive: true });
  const store = await openSqliteStore({ dataDir: data, role: "server" });
  try {
    const tools = GITHUB_TOOLS.map((name) => ({ name, description: `GitHub's ${name}.`, input_schema: { type: "object", properties: {}, additionalProperties: true } }));
    await store.mcp.put({ name: "github", url: fake.url, auth, tools });
  } finally {
    await store.close();
  }
  const server = await serve(t, { data, githubMcpOrigin: new URL(fake.url).origin, ...options });
  return { ...server, fake };
}

/** The apply's grants that tick release-notes' issue write. */
const ISSUE_WRITE = ["mcp:github/issue_write"];
/** The one repository each apply here is for. */
const WIDGETS = { owner: "acme", repo: "widgets" };

test("release-notes applied against an installation whose GitHub says Issues: read names it in the apply answer; with no App connected the apply is refused and nothing is made; code-review and the owner's own token are not warned", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { api, fake } = await savedGitHub(t, "github_app", { fauxGitHub: true });
  // Only a tool the owner ticks is the agent's, so only a ticked one is checked: unticked, issue_write is not said.
  const unticked = await api("POST", "/templates/release-notes/apply", { parameters: WIDGETS });
  assert.equal(unticked.status, 201, JSON.stringify(unticked.body));
  assert.deepEqual(unticked.body.warnings.filter((w) => w.field === "grants.mcp:github/issue_write"), [], "an unticked tool is not granted: nothing to check");
  const notes = await api("POST", "/templates/release-notes/apply", { parameters: WIDGETS, grants: ISSUE_WRITE });
  assert.equal(notes.status, 201, JSON.stringify(notes.body));
  assert.ok(fake.log.some((entry) => entry.method === "tools/list"), "the apply listed the local GitHub MCP to pin its tools");
  assert.deepEqual(notes.body.warnings.filter((w) => w.field === "grants.mcp:github/issue_write"), [{ field: "grants.mcp:github/issue_write", reason: "not_allowed", message: WORDS.replace("on acme", "on faux-org") }]);
  const review = await api("POST", "/templates/code-review/apply", { parameters: WIDGETS, grants: ["pull_request_read", "get_file_contents", "pull_request_review_write", "add_comment_to_pending_review"].map((tool) => `mcp:github/${tool}`) });
  assert.equal(review.status, 201, JSON.stringify(review.body));
  assert.ok(!review.body.warnings.some((w) => w.message.includes("GitHub App has")), JSON.stringify(review.body.warnings));
  // With no App connected, a github_app server can't be listed to pin its tools (no token to list it with), so the
  // apply is refused, as any save whose granted server can't be listed is, and nothing is made: an agent made then would
  // have every run refused at its claim. Connect GitHub, apply again, and its tools are pinned.
  const bare = await savedGitHub(t, "github_app");
  const unconnected = await bare.api("POST", "/templates/release-notes/apply", { parameters: WIDGETS, grants: ISSUE_WRITE });
  assert.equal(unconnected.status, 422, JSON.stringify(unconnected.body));
  assert.equal(unconnected.body.error.code, "input_invalid");
  assert.equal(unconnected.body.error.message, "The MCP server github could not be listed to pin its tools: This server has no GitHub App: Connect GitHub in Settings. Nothing was saved: save again once it answers.");
  assert.equal((await bare.api("GET", "/agents/release-notes")).status, 404, "no agent was made");
  assert.deepEqual([(await bare.api("GET", "/agents")).body.agents, (await bare.api("GET", "/triggers")).body.triggers], [[], []], "nothing was made");
  assert.ok(!bare.fake.log.length, "nothing reached the GitHub MCP");
  const own = await savedGitHub(t, "bearer");
  const mine = await own.api("POST", "/templates/release-notes/apply", { parameters: WIDGETS, grants: ISSUE_WRITE });
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  assert.ok(!mine.body.warnings.some((w) => /GitHub App/.test(w.message)), "the owner's own token is theirs to scope");
});
