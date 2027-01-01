// The sandbox provider a host names at a template's plan and apply (POST /templates/{template}/apply `default_sandbox`,
// serve/src/default-sandbox.ts): who may name it, which agents get it, what the plan says and the revision keeps, and what
// a refusal tells. On a Mode 2 server whose Archil region has no serverless exec, with the keys of two sandbox providers
// set (Daytona, which this server picks itself, and E2B) and not Modal's. A fake `docker` first on PATH answers no start
// probe, and no Archil or sandbox call is made.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { client, clientOwnerSession, scratch, serve, withEnv } from "./support.mjs";

const { wantsSandbox } = await import("../dist/default-sandbox.js");
const { NEW_AGENT_TOOLS } = await import("../dist/place.js");
const { shellTools } = await import("../dist/tools.js");

const UNSET = ["AGENTRUN_BOXES", "DOCKER_HOST", "DOCKER_CONTEXT", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "AGENT37_API_KEY"];
const PACKAGES = {
  bare: ["tools: [read, bash]"],
  shell: ["tools: [read, bash]", "computer: [shell]"],
  either: ["tools: [read, bash]", "computer: [shell, none]"],
  needy: ["tools: [read, bash]", "computer: [shell]", "needs: [ffmpeg]"],
  files: ["tools: [read]"],
  unnamed: [],
  without: ["tools: [read]", "computer: [none]"],
};
const PICKED = "daytona";
const NAMED = "e2b";
const UNREADY = "modal";
const sandbox = (provider) => ({ kind: "sandbox", provider });

async function world(t, { region = "gcp-us-central1", ...options } = {}) {
  await serverStoreOnTarget();
  const dir = await scratch(t);
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "docker"), "#!/bin/sh\nif [ \"$1\" = version ]; then echo 'Cannot connect to the Docker daemon' >&2; exit 1; fi\nexit 0\n");
  await chmod(join(bin, "docker"), 0o755);
  const templates = join(dir, "templates");
  for (const [name, front] of Object.entries(PACKAGES)) {
    await mkdir(join(templates, name), { recursive: true });
    await writeFile(join(templates, name, "agent.md"), `---\nname: ${name}\nversion: 1.0.0\ndescription: Runs a command.\n${front.map((line) => `${line}\n`).join("")}---\nRun the command.\n`);
  }
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), PATH: [bin, process.env.PATH].join(delimiter), AGENTRUN_ARCHIL_REGION: region, ARCHIL_API_KEY: "fake-test-key", E2B_API_KEY: "fake-test-key", DAYTONA_API_KEY: "fake-test-key", ANTHROPIC_API_KEY: "fake-test-key" }, UNSET);
  const server = await serve(t, { faux: undefined, runner: false, templates, ...options });
  const { api } = server;
  const apply = (name, body = {}, by = api) => by("POST", `/templates/${name}/apply`, body);
  const agentOf = async (id, by = api) => (await by("GET", `/agents/${id}`)).body;
  const count = async () => (await api("GET", "/agents")).body.agents.length;
  /** `name` applied, with `body`: the agent's id. */
  const made = async (name, body = {}, by = api) => {
    const answer = await apply(name, body, by);
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    return answer.body.agent_id;
  };
  return { ...server, templates, apply, agentOf, count, made };
}

const planOf = (answer) => (assert.equal(answer.status, 200, JSON.stringify(answer.body)), answer.body.plan);
const aboutComputer = (warnings) => warnings.filter((one) => one.field === "computer").map((one) => one.message);

/** A console key's client and the owner's session, neither a server token. */
async function others({ api: _api, ...server }) {
  const key = await client(server.baseUrl, server.token, { owner: true })("POST", "/settings/api-keys", { name: "member" });
  assert.equal(key.status, 201, JSON.stringify(key.body));
  const { cookie, origin } = await clientOwnerSession(server);
  const session = async (method, path, body) => {
    const res = await fetch(`${server.baseUrl}${path}`, { method, headers: { "content-type": "application/json", cookie, origin }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { key: client(server.baseUrl, key.body.api_key), session };
}

test("only a server token names a default sandbox: a console key and the owner's session are refused the plan and the apply, and nothing is made", async (t) => {
  const server = await world(t);
  for (const [who, by] of Object.entries(await others(server))) {
    for (const more of [{ dry_run: true }, {}]) {
      const refused = await server.apply("shell", { default_sandbox: NAMED, ...more }, by);
      assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.details], [403, "forbidden", { reason: "server_token_only", field: "default_sandbox" }], who);
    }
    assert.equal((await server.apply("shell", { dry_run: true }, by)).status, 200, `${who} plans without it`);
  }
  assert.equal(await server.count(), 0);
  assert.equal(planOf(await server.apply("shell", { default_sandbox: NAMED, dry_run: true })).computer.provider, NAMED);
});

test("a refused caller is told nothing of this server's providers: one answer, whatever provider it names", async (t) => {
  const server = await world(t);
  for (const by of Object.values(await others(server))) {
    const answers = [];
    for (const provider of [PICKED, NAMED, UNREADY, "nowhere", 7, null]) for (const name of ["shell", "files"]) answers.push(await server.apply(name, { default_sandbox: provider, agent_id: "no-agent", unknown: 1 }, by));
    const said = new Set(answers.map(({ status, body }) => JSON.stringify([status, body.error.code, body.error.message, body.error.details, body.error.fields])));
    assert.deepEqual([...said], [JSON.stringify([403, "forbidden", "Only a server token can set default_sandbox.", { reason: "server_token_only", field: "default_sandbox" }, undefined])]);
  }
});

test("it counts only where a package asks for a shell and the agent's definition names no computer: one that names a provider keeps it, ready or not", async (t) => {
  const { api, apply, agentOf, made } = await world(t);
  for (const name of ["files", "without", "unnamed"]) {
    const plain = planOf(await apply(name, { dry_run: true }));
    assert.deepEqual(planOf(await apply(name, { dry_run: true, default_sandbox: UNREADY })), plain, `${name} asks for no shell`);
  }
  for (const provider of [PICKED, UNREADY]) {
    const id = await made("bare", { default_sandbox: NAMED });
    const { definition } = await agentOf(id);
    const { id: _id, version: _version, place: _place, ...rest } = definition;
    const edited = await api("PUT", `/agents/${id}/definition`, { definition: { ...rest, computer: sandbox(provider) } });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    const plan = planOf(await apply("bare", { agent_id: id, default_sandbox: NAMED, dry_run: true }));
    assert.equal(plan.computer, null);
    assert.match(aboutComputer(plan.warnings)[0], new RegExp(`keeps it: default_sandbox is not used`));
    for (let times = 0; times < 2; times++) {
      const again = await apply("bare", { agent_id: id, default_sandbox: NAMED });
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.deepEqual((await agentOf(id)).definition.computer, sandbox(provider));
    }
  }
  const named = await api("POST", "/agents", { definition: { name: "own", instructions: "Answer.", tools: ["bash"], computer: sandbox(PICKED) }, default_sandbox: NAMED });
  assert.deepEqual([named.status, named.body.error.fields.map((one) => one.field)], [422, ["default_sandbox"]], "a definition names its provider itself");
});

test("the plan shows the named provider before the apply, the apply writes it into the revision, and a run reads it there", async (t) => {
  const { api, apply, agentOf, count, made } = await world(t);
  for (const name of ["bare", "shell", "either", "needy"]) {
    const before = await count();
    const plan = planOf(await apply(name, { default_sandbox: NAMED, dry_run: true }));
    assert.deepEqual([plan.action, plan.computer], ["create", sandbox(NAMED)], name);
    assert.equal(await count(), before, "a plan makes nothing");
    const { definition } = await agentOf(await made(name, { default_sandbox: NAMED }));
    assert.deepEqual(definition.computer, { ...sandbox(NAMED), ...(name === "needy" ? { needs: ["ffmpeg"] } : {}) }, name);
    assert.deepEqual(definition.tools, ["read", "bash"], name);
  }
  const id = await made("shell", { default_sandbox: NAMED });
  const run = await api("POST", `/agents/${id}/runs`, { input: { content: "Go." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.equal((await api("GET", `/runs/${run.body.run_id}`)).body.computer.provider, NAMED);
});

test("an agent applied before moves to the named provider only when it is applied again, and the plan says so", async (t) => {
  const { apply, agentOf, made } = await world(t);
  const id = await made("shell");
  assert.deepEqual((await agentOf(id)).definition.computer, sandbox(PICKED));
  await made("shell", { default_sandbox: NAMED });
  const was = await agentOf(id);
  assert.deepEqual(was.definition.computer, sandbox(PICKED), "another agent's apply leaves it");
  const plan = planOf(await apply("shell", { agent_id: id, default_sandbox: NAMED, dry_run: true }));
  assert.deepEqual([plan.action, plan.computer], ["revise", sandbox(NAMED)]);
  const words = [`This apply gives the agent the ${NAMED} sandbox, which default_sandbox names, in place of the ${PICKED} sandbox.`];
  assert.deepEqual(aboutComputer(plan.warnings), words);
  assert.equal((await agentOf(id)).revision, was.revision, "a plan writes nothing");
  const applied = await apply("shell", { agent_id: id, default_sandbox: NAMED });
  assert.deepEqual([applied.status, applied.body.agent_change, aboutComputer(applied.body.warnings)], [200, "updated", words]);
  assert.deepEqual((await agentOf(id)).definition.computer, sandbox(NAMED));
  // A package with no computer list: the one an earlier apply gave moves too.
  const bare = await made("bare", { default_sandbox: PICKED });
  assert.equal((await apply("bare", { agent_id: bare, default_sandbox: NAMED })).body.agent_change, "updated");
  assert.deepEqual((await agentOf(bare)).definition.computer, sandbox(NAMED));
});

for (const grants of [["mcp:fake/add"], []]) {
  test(`a Mode 2 update omitting computer and tools ${grants.length ? "keeps exactly the granted MCP tools" : "inherits the shell when no MCP tools are granted"}`, async (t) => {
    const first = await world(t);
    const id = await first.made("shell");
    await first.stop();

    await writeFile(join(first.templates, "shell", "agent.md"), "---\nname: shell\nversion: 2.0.0\ndescription: Uses tools.\nmcp:\n  - source: url\n    toolkit: fake\n    tools: [add, delete_thing]\n    required: false\n---\nUse the requested tool.\n");
    const { api } = await serve(t, { data: first.data, templates: first.templates, faux: undefined, runner: false });
    const fake = await startFakeMcp();
    t.after(() => fake.close());
    assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "none" }, toolkit: "fake" })).status, 200);

    const body = { agent_id: id, default_sandbox: NAMED, grants };
    const plan = planOf(await api("POST", "/templates/shell/apply", { ...body, dry_run: true }));
    const applied = await api("POST", "/templates/shell/apply", body);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const { definition } = (await api("GET", `/agents/${id}`)).body;
    if (grants.length) {
      assert.deepEqual(definition.tools, grants);
      assert.equal(plan.computer, null);
    } else {
      assert.deepEqual(plan.computer, sandbox(NAMED));
      assert.deepEqual(definition.computer, sandbox(NAMED));
      assert.ok(definition.tools.includes("bash"));
    }
  });
}

for (const provider of [NAMED, UNREADY]) {
  test(`a Mode 2 update omitting computer and tools ${provider === NAMED ? "moves the inherited shell to the named sandbox" : "refuses an unavailable sandbox without writing"}`, async (t) => {
    const first = await world(t);
    const id = await first.made("shell");
    const before = await first.agentOf(id);
    assert.deepEqual(before.definition.computer, sandbox(PICKED));
    await first.stop();

    await writeFile(join(first.templates, "shell", "agent.md"), "---\nname: shell\nversion: 2.0.0\ndescription: Runs a command.\n---\nRun the command.\n");
    const { api } = await serve(t, { data: first.data, templates: first.templates, faux: undefined, runner: false });
    const apply = (dry_run) => api("POST", "/templates/shell/apply", { agent_id: id, default_sandbox: provider, dry_run });
    const plan = await apply(true);
    assert.equal((await api("GET", `/agents/${id}`)).body.revision, before.revision);
    const applied = await apply(false);
    const after = (await api("GET", `/agents/${id}`)).body;
    if (provider === NAMED) {
      assert.deepEqual(planOf(plan).computer, sandbox(NAMED));
      assert.equal(applied.status, 200, JSON.stringify(applied.body));
      assert.deepEqual(after.definition.computer, sandbox(NAMED));
      assert.ok(after.definition.tools.includes("bash"));
    } else {
      for (const { status, body } of [plan, applied]) {
        assert.deepEqual([status, body.error?.code, body.error?.fields?.[0]?.field], [409, "agent_not_runnable", "default_sandbox"]);
      }
      assert.equal(after.revision, before.revision);
    }
  });
}

test("a named provider that is not ready, or not offered here, refuses the plan and the apply in words, and none is taken in its place", async (t) => {
  const { apply, agentOf, count, made } = await world(t);
  const id = await made("shell");
  const was = (await agentOf(id)).revision;
  for (const [provider, reason, why] of [[UNREADY, "not_set_up_here", /Modal needs its keys MODAL_TOKEN_ID, MODAL_TOKEN_SECRET saved/], ["nowhere", "not_an_option", /it is not a sandbox provider this server offers/], ["docker", "not_set_up_here", /Mode 2 keeps workspaces on Archil/]]) {
    for (const [name, more] of [["bare", {}], ["shell", {}], ["either", {}], ["needy", {}], ["shell", { agent_id: id }]]) {
      const [plan, applied] = [await apply(name, { ...more, default_sandbox: provider, dry_run: true }), await apply(name, { ...more, default_sandbox: provider })];
      for (const { status, body } of [plan, applied]) {
        assert.deepEqual([status, body.error?.code, body.error?.fields?.map((one) => [one.field, one.reason])], [409, "agent_not_runnable", [["default_sandbox", reason]]], `${name} on ${provider}: ${JSON.stringify(body)}`);
        assert.match(body.error.message, why);
        assert.ok(body.error.message.includes(JSON.stringify(provider)), "by its name");
      }
      assert.equal(plan.body.error.message, applied.body.error.message, "the plan says it as the apply does");
    }
  }
  assert.equal(await count(), 1);
  assert.equal((await agentOf(id)).revision, was);
  for (const wrong of [7, "", null]) assert.deepEqual((await apply("shell", { default_sandbox: wrong })).body.error.fields.map((one) => [one.field, one.reason]), [["default_sandbox", "wrong_type"]]);
});

test("on a region with serverless exec it takes the place of the exec", async (t) => {
  const { apply, agentOf, made } = await world(t, { region: "aws-us-east-1" });
  assert.deepEqual(planOf(await apply("shell", { dry_run: true })).computer, { kind: "none", provider: null });
  for (const name of ["shell", "bare"]) assert.deepEqual((await agentOf(await made(name, { default_sandbox: NAMED }))).definition.computer, sandbox(NAMED), name);
});

test("a package asks for a sandbox by its computer list, else by its tools, and by naming none only where a new agent is given a box", () => {
  const [box, exec, neither] = [false, true, { noExec: "gcp-us-central1" }];
  for (const [pkg, asks] of [
    [{ computer: ["shell"], tools: ["read"] }, [true, true, true]],
    [{ computer: ["shell", "none"] }, [true, true, true]],
    [{ computer: ["none"] }, [false, false, false]],
    [{ tools: ["read", "bash"] }, [true, true, true]],
    [{ tools: ["read"] }, [false, false, false]],
    [{ tools: [] }, [false, false, false]],
    [{}, [true, false, false]],
    [{ workflow: {}, tools: ["bash"] }, [false, false, false]],
  ]) assert.deepEqual([box, exec, neither].map((shell) => wantsSandbox(pkg, shell)), asks, JSON.stringify(pkg));
  assert.deepEqual([...shellTools("computer")], [...NEW_AGENT_TOOLS], "one that names no tools gets the box's, whichever provider gives it");
});

test("without the field this server picks as it does, and capabilities say it knows the field", async (t) => {
  const { api, apply, agentOf, made } = await world(t);
  for (const name of ["shell", "either"]) {
    const plan = planOf(await apply(name, { dry_run: true }));
    assert.deepEqual([plan.computer, plan.warnings], [sandbox(PICKED), []], name);
    assert.deepEqual((await agentOf(await made(name))).definition.computer, sandbox(PICKED), name);
  }
  const bare = await apply("bare", {});
  assert.deepEqual([bare.status, bare.body.error.fields.map((one) => one.field)], [422, ["computer"]]);
  const id = await made("bare", { default_sandbox: NAMED });
  assert.equal((await apply("bare", { agent_id: id })).body.agent_change, "unchanged", "an update without it keeps the agent's computer");
  assert.equal((await api("GET", "/capabilities")).body.features.default_sandbox, true);
});

test("a server token held to workspaces names it for the agents of the workspace it sends, and for no other's", async (t) => {
  const scoped = "scoped-token-0123456789abcdef0123456789abcdef";
  const server = await world(t, { apiOnly: true, tokens: [{ id: "host", token: scoped }], workspaceTokens: ["host"] });
  const as = (workspace) => async (method, path, body) => {
    const res = await fetch(`${server.baseUrl}${path}`, { method, headers: { authorization: `Bearer ${scoped}`, "content-type": "application/json", ...(workspace ? { "agentrun-workspace": workspace } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  const [one, two] = [as("one"), as("two")];
  const id = await server.made("shell", { default_sandbox: PICKED }, one);
  const was = (await server.agentOf(id, one)).revision;
  for (const more of [{ dry_run: true }, {}]) {
    const theirs = await server.apply("shell", { agent_id: id, default_sandbox: NAMED, ...more }, two);
    assert.deepEqual([theirs.status, theirs.body.error.code], [404, "not_found"]);
    const none = await server.apply("shell", { agent_id: id, default_sandbox: NAMED, ...more }, as());
    assert.ok([400, 403].includes(none.status), JSON.stringify(none.body));
  }
  assert.equal((await server.agentOf(id, one)).revision, was);
  assert.equal((await server.apply("shell", { agent_id: id, default_sandbox: NAMED }, one)).status, 200);
  assert.deepEqual((await server.agentOf(id, one)).definition.computer, sandbox(NAMED));
});

test("the same package applied again with the same provider changes nothing", async (t) => {
  const { apply, agentOf, made } = await world(t);
  for (const name of ["bare", "shell", "needy"]) {
    const id = await made(name, { default_sandbox: NAMED });
    const was = (await agentOf(id)).revision;
    assert.deepEqual(aboutComputer(planOf(await apply(name, { agent_id: id, default_sandbox: NAMED, dry_run: true })).warnings), []);
    const again = await apply(name, { agent_id: id, default_sandbox: NAMED });
    assert.deepEqual([again.status, again.body.agent_change, again.body.revision_id, (await agentOf(id)).revision], [200, "unchanged", was, was], name);
  }
});
