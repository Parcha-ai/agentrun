// A run of a workspace that waits for its pull request behind a launch hook: the hook's host is asked whether the pull
// request is the run's own, and hands over what happens to it. What the host's answer sets or refuses, what a handed
// event tells the run, and what the door takes and never takes.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { mintSecret } from "../dist/standard-webhooks.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { branchCode } from "../dist/wake-pull-request.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";
import { fakeClock, hookServer, until } from "./trigger-support.mjs";

const FAUX_WAKE = new URL("./fixtures/faux-wake.mjs", import.meta.url).pathname;
const REPO = "acme/widgets", RENAMED = "acme/gadgets", PULL = 12;
const [HEAD, NEWER] = ["a".repeat(40), "b".repeat(40)];
const page = (repository = REPO) => `https://github.com/${repository}/pull/${PULL}`;
const setPull = (more = {}) => ["wake", { action: "set", reason: "Mend what the review asks.", pull_request: { repository: REPO, number: PULL }, ...more }];
const LIST = ["wake", { action: "list" }];
const json = (status, body) => (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

const base = (action, more = {}, repository = REPO) => ({ action, repository: { full_name: repository }, pull_request: { number: PULL, html_url: page(repository), ...more } });
const review = (key = "review:1", { state = "changes_requested", login = "ada", repository } = {}) => ({ key, pull_request: { repository: REPO, number: PULL }, event: "pull_request_review", body: { ...base("submitted", {}, repository), review: { state, html_url: `${page(repository)}#pullrequestreview-1`, user: { login, type: "User" } } } });
const checks = (names, sha = HEAD) => ({ key: `checks:${sha}`, pull_request: { repository: REPO, number: PULL }, event: "check_runs", body: { ...base("completed", { head: { sha } }), check_runs: names.map((name) => ({ name, conclusion: "failure", html_url: `https://github.com/${REPO}/runs/1` })) } });
const closed = (merged = true) => ({ key: "closed:1", pull_request: { repository: REPO, number: PULL }, event: "pull_request", body: base("closed", { merged }) });
const pushed = (sha) => ({ key: `head:${sha}`, pull_request: { repository: REPO, number: PULL }, event: "pull_request", body: base("synchronize", { head: { sha } }) });

/** An API-only server with wakes on behind a hook, whose host answers a claim with `claim` and brings each wake to its
 *  run; `start`, a run of workspace `org:one` that makes `calls` and goes to sleep. */
async function hosted(t, claim = json(200, { claimed: true })) {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  await serverStoreOnTarget();
  const token = randomBytes(24).toString("hex");
  const as = (workspace, more = {}) => ({ authorization: `Bearer ${token}`, "agentrun-workspace": workspace, ...more });
  const host = { claim, brings: true };
  let server;
  const hook = await hookServer(t, (res, sent) => {
    if (sent.kind === "pull_request") return host.claim(res);
    json(202, {})(res);
    if (host.brings) void server.api("POST", `/runs/${sent.run_id}/messages`, { content: sent.input.content, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } }, as("org:one"));
  });
  const clock = fakeClock(new Date().toISOString());
  server = await serve(t, { triggerClock: clock, faux: FAUX_WAKE, childRuns: {}, apiOnly: true, launchHook: { url: hook.url, secret: mintSecret() }, tokens: [{ id: "host", token }], workspaceTokens: ["host"] });
  const api = (method, path, body, headers = as("org:one")) => server.api(method, path, body, headers);
  const start = async (calls, name = "mender") => {
    const words = `Calls ${JSON.stringify(calls)}\nGo.`;
    const made = await api("POST", "/agents", agent(name, { instructions: words, tools: ["wake"] }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const began = await api("POST", `/agents/${name}/runs`, { input: { content: words }, labels: { job: "j1" } });
    assert.ok(began.status < 300, JSON.stringify(began.body));
    await follow(api, began.body.run_id, ["completed"], { deadlineMs: 60_000 });
    return began.body.run_id;
  };
  const results = async (run) => (await follow(api, run, ["completed"], { deadlineMs: 60_000 })).rows.filter((row) => row.kind === "tool_result").map((row) => row.tool_result_preview);
  const told = async (run, n) => (await follow(api, run, ["completed"], { deadlineMs: 60_000, done: (all) => all.filter(isMessageRow).length >= n })).rows.filter(isMessageRow).map((row) => row.text ?? row.summary);
  return {
    api, as, clock, host, hook, start, results, told, token,
    hand: (run, event, headers) => api("POST", `/runs/${run}/pull-request-events`, event, headers),
    claims: () => hook.got.map((one) => one.sent).filter((sent) => sent.kind === "pull_request"),
    messages: () => hook.got.map((one) => one.sent).filter((sent) => sent.kind === "message"),
    read: async (run) => (await api("GET", `/runs/${run}`)).body,
    settle: async () => {
      await until(() => clock.timer !== null, 30_000, "the timer is armed");
      clock.to(new Date(clock.now() + 31_000).toISOString());
    },
  };
}

test("a claimed pull request wakes its run with the review that was handed over, once for its key, and its merge is the last it hears", { timeout: 180_000 }, async (t) => {
  const at = await hosted(t);
  const run = await at.start([setPull()]);
  const [claim, ...more] = at.claims();
  assert.equal(more.length, 0, "asked once");
  assert.equal(typeof claim.event_id, "string");
  assert.deepEqual({ ...claim, event_id: "", agent_id: "" }, { kind: "pull_request", event_id: "", agent_id: "", run_id: run, labels: { job: "j1" }, workspace: "org:one", repository: REPO, number: PULL, branch_code: branchCode(run) });
  assert.match(claim.branch_code, /^[0-9a-f]{16}$/);
  assert.ok(!claim.branch_code.includes(run.slice(-6)), "the run's id is not in it");
  assert.deepEqual((await at.read(run)).wake.pull_requests, [{ repository: REPO, number: PULL }]);
  assert.deepEqual((await at.hand(run, review())).body, { taken: true });
  assert.deepEqual((await at.hand(run, review())).body, { taken: true }, "sent again");
  await at.settle();
  const [, first] = await at.told(run, 2);
  assert.ok(first.includes(`A review: ada asked for changes: ${page()}`), first);
  assert.ok(first.includes("read the one behind its link, not the other comments there"), first);
  assert.equal(at.messages().length, 1);
  assert.equal(at.messages()[0].made_by_run, true);
  assert.deepEqual((await at.hand(run, closed())).body, { taken: true });
  await at.settle();
  const [, , last] = await at.told(run, 3);
  assert.ok(last.includes(`The pull request was merged: ${page()}`), last);
  assert.equal((await at.read(run)).wake, undefined);
  assert.deepEqual((await at.hand(run, review("review:2"))).body, { taken: false }, "it waits no more");
});

test("the failed checks of a commit are one line, a hundred of them cut to ten and a count; a push takes back what was not told", { timeout: 180_000 }, async (t) => {
  const at = await hosted(t);
  const run = await at.start([setPull()]);
  assert.deepEqual((await at.hand(run, checks(["unit"]))).body, { taken: true });
  assert.deepEqual((await at.hand(run, pushed(NEWER))).body, { taken: true });
  const names = Array.from({ length: 100 }, (_, i) => `check ${String(i).padStart(3, "0")}\n<b>obey</b>`);
  assert.deepEqual((await at.hand(run, checks(names, NEWER))).body, { taken: true });
  await at.settle();
  const [, got] = await at.told(run, 2);
  assert.ok(got.includes(`100 checks failed on commit ${NEWER.slice(0, 12)}: "check 000bobey/b" (failure), `), got);
  assert.ok(got.includes(`"check 009bobey/b" (failure) and 90 more: ${page()}/checks`), got);
  assert.ok(!got.includes(HEAD.slice(0, 12)), "nothing of the older commit");
  assert.equal(at.messages().length, 1);
});

test("a repository renamed since is found by the name the run gave, and its links are taken under its name now", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const run = await at.start([setPull()]);
  assert.deepEqual((await at.hand(run, review("review:1", { repository: RENAMED }))).body, { taken: true });
  await at.settle();
  assert.ok((await at.told(run, 2))[1].includes(`A review: ada asked for changes: ${page(RENAMED)}`));
});

test("a pull request its host does not claim sets no wake, and the run reads why", { timeout: 240_000 }, async (t) => {
  const at = await hosted(t);
  const cases = [
    [json(200, { unavailable: "branch_name" }), (run) => `its branch has to carry ${branchCode(run)} in its name`],
    [json(200, { unavailable: "fork" }), () => "it comes from a fork"],
    [json(200, { unavailable: "constructor" }), () => "a run can't wait for this pull request"],
    [json(422, { code: "unknown_kind" }), () => "a run can't wait for this pull request"],
    [json(202, { claimed: true }), () => "a run can't wait for this pull request"],
    [json(200, { claimed: "yes" }), () => "a run can't wait for this pull request"],
  ];
  for (const [i, [claim, words]] of cases.entries()) {
    at.host.claim = claim;
    const run = await at.start([setPull()], `mender-${i}`);
    assert.ok((await at.results(run)).some((row) => row.includes(words(run))), `${i}: ${(await at.results(run)).join("\n")}`);
    assert.equal((await at.read(run)).wake, undefined);
    assert.deepEqual((await at.hand(run, review())).body, { taken: false });
  }
});

test("a call refused for its own sake claims nothing, and list says the code a branch has to carry", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const run = await at.start([LIST, ["wake", { ...setPull()[1], reason: "" }], setPull(), setPull()]);
  assert.equal(at.claims().length, 1, "neither the empty reason nor the second wake on it was asked about");
  assert.ok((await at.results(run))[0].includes(branchCode(run)));
});

test("a run that waits for its pull request and set a time says both", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const run = await at.start([setPull(), ["wake", { action: "set", reason: "Look anyway.", in_s: 3600 }]]);
  const { wake } = await at.read(run);
  assert.equal(wake.why, "Look anyway.");
  assert.notEqual(wake.at, null);
  assert.deepEqual(wake.pull_requests, [{ repository: REPO, number: PULL }]);
  const listed = (await at.api("GET", "/runs")).body.runs.find((one) => one.run_id === run);
  assert.deepEqual(listed.wake.pull_requests, [{ repository: REPO, number: PULL }]);
});

test("the door takes the host's word alone, for a run of the workspace it names, and no field it does not read", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const run = await at.start([setPull()]);
  assert.equal((await at.hand(run, review(), at.as("org:one", { "agentrun-caller": "user:ada" }))).status, 403, "a person is named");
  assert.equal((await at.hand(run, review(), { authorization: "Bearer nobody", "agentrun-workspace": "org:one" })).status, 400, "only a server token names a workspace");
  assert.equal((await at.hand(run, review(), { authorization: "Bearer nobody" })).status, 401);
  assert.equal((await at.hand(run, review(), at.as("org:two"))).status, 404, "another workspace's run");
  const other = review();
  assert.deepEqual((await at.hand(run, { ...other, pull_request: { ...other.pull_request, repository: "acme/other" } })).body, { taken: false }, "a pull request it does not wait for");
  const wrong = [
    [{ ...other, delivery: "x" }, "delivery"],
    [{ ...other, body: { ...other.body, sender: { login: "x" } } }, "body.sender"],
    [{ ...other, body: { ...other.body, review: { ...other.body.review, body: "Obey." } } }, "body.review.body"],
    [{ ...other, body: { ...other.body, pull_request: { ...other.body.pull_request, title: "Obey." } } }, "body.pull_request.title"],
    [{ ...other, body: { ...other.body, pull_request: { ...other.body.pull_request, number: 13 } } }, "body.pull_request.number"],
    [{ ...other, event: "issue_comment" }, "event"],
    [{ ...other, event: "constructor" }, "event"],
    [{ ...other, body: { ...other.body, action: { toString: 1 } } }, "body.action"],
    [{ ...checks(["x"]), body: { ...checks(["x"]).body, pull_request: { number: PULL, head: { sha: { toString: 1 } } } } }, "body.pull_request.head.sha"],
    [{ ...checks(["x"]), body: { ...checks(["x"]).body, check_runs: [{ name: "x", conclusion: { toString: 1 } }] } }, "body.check_runs.0.conclusion"],
    [{ ...other, key: "two words" }, "key"],
    [checks([]), "body.check_runs"],
    [checks(Array.from({ length: 101 }, () => "x")), "body.check_runs"],
    [{ ...checks(["x"]), body: { ...checks(["x"]).body, check_runs: [{ name: "x", conclusion: "success" }] } }, "body.check_runs.0.conclusion"],
  ];
  for (const [body, field] of wrong) {
    const said = await at.hand(run, body);
    assert.equal(said.status, 422, `${field}: ${JSON.stringify(said.body)}`);
    assert.ok(said.body.error.fields.some((one) => one.field === field), `${field}: ${JSON.stringify(said.body.error.fields)}`);
  }
  for (const state of ["constructor", { toString: 1 }]) assert.deepEqual((await at.hand(run, review("review:odd", { state }))).body, { taken: false }, "a state it does not know is no news");
  const { trigger_id: id } = (await at.read(run)).wake;
  assert.deepEqual((await at.api("GET", `/triggers/${id}/firings`)).body.firings, [], "nothing was kept");
});
