// RunCreate `computer` (serve/src/existing-computer-start.ts): who may start a run on a computer that exists already, what
// a start may not ask beside it, which servers offer it, and what is told of the run after it. The whole run on such a
// computer is existing-machine-run.test.mjs's.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { agent, answerFlow, call, client, cookieOf, serve, withEnv } from "./support.mjs";

const { defaultTools } = await import("../dist/default-tools.js");
const { EXISTING_COMPUTER_FLOOR } = await import("../dist/runner/presence.js");
const { mintSecret } = await import("../dist/standard-webhooks.js");
const { refusedOnMachine } = await import("../dist/tool-list.js");

const ID = "machine-0a1b2c";
const computer = { kind: "sandbox", provider: "archil", existing: ID, folder: "/work/repo" };
const input = { content: "Mend the build." };
const [HOST, OTHER] = ["host", "other"].map((name) => `not-a-secret-${name}-${"0".repeat(24)}`);
const hook = { url: "http://127.0.0.1:9/hook", secret: mintSecret() };
const tools = ["read", "write", "edit", "bash"];
const mender = (more = {}) => agent("mender", { harness: "pi", computer: { kind: "sandbox", provider: "e2b" }, tools, ...more });
const fields = (answer) => (answer.body.error?.fields ?? []).map((one) => one.field);

/** A server with two tokens, `host` listed for it, and its provider's key. */
async function hosted(t, { env = {}, ...options } = {}) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ARCHIL_API_KEY: "not-a-secret", AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-east-1", E2B_API_KEY: "not-a-secret", OPENROUTER_API_KEY: "not-a-secret", ...env });
  const server = await serve(t, { runner: false, faux: undefined, harnesses: false, tokens: [{ id: "host", token: HOST }, { id: "other", token: OTHER }], existingComputerTokens: ["host"], launchHook: hook, ...options });
  const host = client(server.baseUrl, HOST);
  return { ...server, host, other: client(server.baseUrl, OTHER) };
}

test("only a server token the operator lists names a computer: another token, a console key and the owner's session get 403 by name on both routes, and nothing starts", async (t) => {
  const { host, other, baseUrl, port } = await hosted(t, { accounts: true, openSetup: true });
  assert.equal((await host("POST", "/agents", mender())).status, 201);
  const origin = `http://127.0.0.1:${port}`;
  const setup = await call(port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
  const page = client(baseUrl, null);
  const session = { origin, cookie: cookieOf(setup) };
  const made = await page("POST", "/settings/api-keys", { name: "member" }, session);
  assert.equal(made.status, 201);
  const callers = [["another token", other, {}], ["a console key", client(baseUrl, made.body.api_key), {}], ["the owner's session", page, session]];
  const { definition } = mender();
  for (const [who, api, headers] of callers) {
    for (const [path, extra] of [["/agents/mender/runs", {}], ["/runs", { external: { source: "example", kind: "mender", id: "one", version: "1" }, definition }]]) {
      // Who may name one is checked before what it names.
      for (const named of [computer, { kind: "nothing" }]) {
        const refused = await api("POST", path, { ...extra, input, computer: named }, headers);
        assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.details], [403, "forbidden", { reason: "listed_token_only", field: "computer" }], `${who}, ${path}: ${JSON.stringify(refused.body)}`);
        assert.match(refused.body.error.message, /AGENTRUN_EXISTING_COMPUTER_TOKENS/);
      }
    }
  }
  assert.deepEqual((await host("GET", "/runs")).body.runs, []);

  const started = await host("POST", "/agents/mender/runs", { input, computer });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  // Read by anyone who may read the run, it never says which computer; its own agent's is not in it either.
  const { body: run } = await other("GET", `/runs/${id}`);
  assert.deepEqual(run.computer, { kind: "sandbox", provider: "archil", existing: true, state: "starting", in_use: false });
  for (const path of [`/runs/${id}`, "/runs", `/runs/${id}/timeline`, `/runs/${id}/usage`]) assert.equal(JSON.stringify((await other("GET", path)).body).includes(ID), false, path);

  // What brings the run to its agent again is a server token's, listed or not: a key and a session are refused.
  for (const [who, api, headers] of callers.slice(1)) {
    const refused = await api("POST", `/runs/${id}/messages`, { content: "Go on." }, headers);
    assert.deepEqual([refused.status, refused.body.error?.code], [409, "agent_not_runnable"], `${who}: ${JSON.stringify(refused.body)}`);
    assert.match(refused.body.error.message, /works on a computer its host named/);
  }
  const taken = await other("POST", `/runs/${id}/messages`, { content: "Go on." });
  assert.equal(taken.status, 202, JSON.stringify(taken.body));
  const secret = await other("POST", `/runs/${id}/messages`, { content: "Go on.", onepassword_token: "ops_not-a-secret" });
  assert.deepEqual([secret.status, fields(secret)], [422, ["onepassword_token"]], JSON.stringify(secret.body));
});

test("a start's computer is a sandbox of a provider that opens one, its id and its folder; each fault is on its field, and nothing starts", async (t) => {
  const { host } = await hosted(t);
  assert.equal((await host("POST", "/agents", mender())).status, 201);
  const start = (named, more = {}) => host("POST", "/agents/mender/runs", { input, computer: named, ...more });
  for (const [named, on] of [
    [ID, ["computer"]],
    [{}, ["computer.kind", "computer.provider", "computer.existing", "computer.folder"]],
    [{ ...computer, kind: "desktop" }, ["computer.kind"]],
    [{ ...computer, provider: "e2b" }, ["computer.provider"]],
    [{ ...computer, existing: "../other" }, ["computer.existing"]],
    [{ ...computer, existing: "a".repeat(129) }, ["computer.existing"]],
    [{ ...computer, image: "ubuntu" }, ["computer.image"]],
    ...["work/repo", "/", "/work/../etc", "/tmp", `/${"a".repeat(1024)}`].map((folder) => [{ ...computer, folder }, ["computer.folder"]]),
  ]) {
    const refused = await start(named);
    assert.deepEqual([refused.status, fields(refused)], [422, on], `${JSON.stringify(named).slice(0, 120)}: ${JSON.stringify(refused.body)}`);
  }
  for (const [field, value] of [["egress", "open"], ["learning", "off"], ["repo", "acme/site"], ["github", "operator"], ["hold", true], ["onepassword_token", "ops_not-a-secret"]]) {
    const refused = await start(computer, { [field]: value });
    assert.equal(refused.status, 422, `${field}: ${JSON.stringify(refused.body)}`);
    assert.ok(fields(refused).includes(field), `${field}: ${JSON.stringify(refused.body)}`);
  }
  assert.deepEqual((await host("GET", "/runs")).body.runs, []);
});

test("an agent whose run could not work there is refused at its start, in words that name what: a tool, its own computer, a workflow; a default tool is left out", async (t) => {
  const { host } = await hosted(t);
  for (const [name, definition, words] of [
    ["filer", { tools: [...tools, "web_save"] }, /can't have web_save/],
    ["clicker", { computer: { kind: "desktop", provider: "e2b" }, tools: [] }, /own computer is a desktop/],
    ["flow", { computer: undefined, harness: undefined, instructions: undefined, tools: undefined, skills: undefined, workflow: answerFlow() }, /a workflow runs on this server/i],
  ]) {
    const made = await host("POST", "/agents", agent(name, { ...mender().definition, id: name, name, ...definition }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const refused = await host("POST", `/agents/${name}/runs`, { input: name === "flow" ? { question: "How many?" } : input, computer });
    assert.deepEqual([refused.status, fields(refused)], [422, ["computer"]], `${name}: ${JSON.stringify(refused.body)}`);
    assert.match(refused.body.error.fields[0].message, words);
  }
  // A default tool that can't work there is left out, never a refusal, and the run says so.
  const given = { kind: "agentic", body: mender().definition };
  const env = { BROWSERBASE_API_KEY: "not-a-secret", BROWSERBASE_PROJECT_ID: "not-a-secret" };
  const plain = defaultTools(env, given, { mode: "sandbox", box: "archil" }, {});
  const there = defaultTools(env, given, { mode: "sandbox", box: "archil" }, {}, { existing: true });
  assert.ok(refusedOnMachine(plain.granted).length > 0, `some default can't work there: ${plain.granted}`);
  assert.deepEqual(there.granted, plain.granted.filter((tool) => !refusedOnMachine([tool]).length));
  for (const tool of refusedOnMachine(plain.granted)) assert.match(there.leftOut.find((one) => one.tool === tool)?.why ?? "", /computer that exists already/);
});

test("features.existing_computer is true only where a start would be taken: a listed token, a launch hook, the provider's key, and no runner of an earlier build", async (t) => {
  const offered = async (server) => (await server.host("GET", "/capabilities")).body.features.existing_computer;
  const server = await hosted(t);
  assert.equal(await offered(server), true);
  assert.equal((await server.host("POST", "/agents", mender())).status, 201);
  const start = () => server.host("POST", "/agents/mender/runs", { input, computer });
  const runner = (version) => server.store.runners.put({ runner: "runner-1", incarnation: "runner-1-1", refused: null, host: null, port: null, seenAt: Date.now(), version, slots: 1 });
  await runner("0.1.0-beta.1");
  assert.equal(await offered(server), false);
  const early = await start();
  assert.deepEqual([early.status, early.body.error?.code, early.body.error?.retryable], [503, "unavailable", true], JSON.stringify(early.body));
  await runner(EXISTING_COMPUTER_FLOOR);
  assert.equal(await offered(server), true);
  assert.equal((await start()).status, 202);
});

for (const [what, options, answer] of [
  ["no token listed", { existingComputerTokens: [] }, [403, []]],
  ["no launch hook", { launchHook: undefined }, [422, ["computer"]]],
  ["no key of its provider", { env: { ARCHIL_API_KEY: "" } }, [409, ["definition.computer"]]],
]) test(`a server with ${what} offers no such run, and refuses its start`, async (t) => {
  const { host } = await hosted(t, options);
  assert.equal((await host("GET", "/capabilities")).body.features.existing_computer, false);
  assert.equal((await host("POST", "/agents", mender())).status, 201);
  const refused = await host("POST", "/agents/mender/runs", { input, computer });
  assert.deepEqual([refused.status, fields(refused)], answer, JSON.stringify(refused.body));
});

test("a server that lists a token it does not take does not start", async (t) => {
  await assert.rejects(hosted(t, { existingComputerTokens: ["host", "nobody"] }), /AGENTRUN_EXISTING_COMPUTER_TOKENS names nobody/);
});
