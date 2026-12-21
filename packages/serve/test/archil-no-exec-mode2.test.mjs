// A Mode 2 server whose Archil region has no serverless exec (gcp-us-central1: https://docs.archil.com/reference/regions)
// gives a run with no computer no shell, so a new agent with bash and no computer is refused at its save, told to name a
// sandbox computer and why (the region), never saved with a shell that never runs: on the runner, Archil's every exec
// would answer "Exec is not enabled", and Docker's box can't mount Archil. capabilities' places.default_place, its bash
// and GET /v2/computers' no-computer shell say the same. A region with exec (aws-us-east-1) is untouched: the runner and
// Archil's exec, as before. Mode 2 comes from AGENTRUN_ARCHIL_REGION, as hosted servers set it; a fake `docker` first on
// PATH answers the start's probe or doesn't, so no Docker command runs here, and no Archil call is made.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { scratch, serve, withEnv } from "./support.mjs";
import { offlineOpenRouter } from "./fixtures/offline-openrouter.mjs";

// OpenRouter's public catalog, which a server started without --faux reads, is answered here, off the network.
const openrouter = offlineOpenRouter();

const UNSET = ["AGENTRUN_SEAL_KEY", "AGENTRUN_BOXES", "DOCKER_HOST", "DOCKER_CONTEXT", "ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "E2B_API_KEY", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "DAYTONA_API_KEY", "AGENT37_API_KEY"];
const NO_EXEC = /[Aa]gents without a computer have no shell on this server/;
/** Infrastructure a person can do nothing about: never in what a person or the run is told. */
const INFRA = /Archil|serverless|gcp-us-central1|docker box/;
const SANDBOX = /sandbox computer/;

/** A server in Mode 2 on Archil region `region` (its environment's), on a fake `docker` that answers or not. `data` and
 *  `seal` start it again on an earlier server's data, under that server's seal key (a restart's); `env` adds to its
 *  environment. */
async function started(t, { region, docker, data, seal = randomBytes(32).toString("base64"), env = {}, templates }) {
  const bin = join(await scratch(t), "bin");
  await mkdir(bin);
  const version = docker ? "echo 27.0.0-fake; exit 0" : "echo 'Cannot connect to the Docker daemon' >&2; exit 1";
  await writeFile(join(bin, "docker"), `#!/bin/sh\nif [ "$1" = version ]; then ${version}; fi\nexit 0\n`, { mode: 0o755 });
  await chmod(join(bin, "docker"), 0o755);
  withEnv(t, { AGENTRUN_SEAL_KEY: seal, PATH: [bin, process.env.PATH].join(delimiter), AGENTRUN_ARCHIL_REGION: region, ARCHIL_API_KEY: "fake-test-key", ...env }, UNSET);
  return { seal, ...(await serve(t, { faux: undefined, runner: false, accounts: true, openSetup: true, ...(data ? { data } : {}), ...(templates ? { templates } : {}) })) };
}

const server = async (t, options) => (await started(t, options)).api;

/** A new agent as `agentrun deploy` and the agent form send it: tools, no place, no computer. */
const fresh = (id, tools) => ({ definition: { id, version: 1, name: id, instructions: "Answer.", skills: [], ...(tools ? { tools } : {}) } });

const noComputer = async (api) => (await api("GET", "/computers")).body.kinds.find((kind) => kind.kind === "none");

for (const docker of [true, false]) {
  const label = docker ? "Docker answering" : "no Docker";

  test(`Mode 2 on gcp-us-central1, ${label}: a new agent with bash and no computer is refused, saying agents without a computer have no shell here and naming a sandbox computer, never the region, and nothing is saved`, async (t) => {
    const api = await server(t, { region: "gcp-us-central1", docker });
    const made = await api("POST", "/agents", fresh("gcp-bash", ["read", "write", "bash"]));
    t.diagnostic(`save refusal ${made.status} ${JSON.stringify(made.body)}`);
    assert.equal(made.status, 422, JSON.stringify(made.body));
    const fields = made.body.error.fields;
    assert.deepEqual(fields.map((one) => one.field), ["definition.computer"], JSON.stringify(fields));
    assert.match(fields[0].message, SANDBOX);
    assert.match(fields[0].message, NO_EXEC);
    assert.doesNotMatch(fields[0].message, INFRA);
    assert.doesNotMatch(JSON.stringify(made.body), /"box":"docker"/, "never told to take Docker's box");
    assert.equal((await api("GET", "/agents/gcp-bash")).status, 404, "not saved, on the runner or on Docker's box");
    // One with no shell tool runs on the runner, as before.
    const files = await api("POST", "/agents", fresh("gcp-files", ["read", "write"]));
    assert.equal(files.status, 201, JSON.stringify(files.body));
    assert.equal("place" in files.body.definition, false);
  });

  test(`Mode 2 on gcp-us-central1, ${label}: an agent that names no tools saves on the runner with none (Mode 2 gives it no bash), by POST /agents, a template apply that names none and its dry_run, never refused for bash`, async (t) => {
    const templates = join(await scratch(t), "templates");
    await mkdir(join(templates, "plain-reader"), { recursive: true });
    await writeFile(join(templates, "plain-reader", "agent.md"), "---\nname: plain-reader\nversion: 1.0.0\ndescription: Answers.\n---\nAnswer.\n");
    const { api } = await started(t, { region: "gcp-us-central1", docker, templates });
    const made = await api("POST", "/agents", fresh("gcp-unnamed"));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const saved = (await api("GET", "/agents/gcp-unnamed")).body.definition;
    assert.deepEqual([saved.place, saved.computer, (saved.tools ?? []).filter((tool) => tool.startsWith("bash"))], [undefined, undefined, []], JSON.stringify(saved));
    const planned = await api("POST", "/templates/plain-reader/apply", { dry_run: true });
    assert.equal(planned.status, 200, JSON.stringify(planned.body));
    assert.equal(planned.body.plan.action, "create", JSON.stringify(planned.body));
    const applied = await api("POST", "/templates/plain-reader/apply", {});
    assert.equal(applied.status, 201, JSON.stringify(applied.body));
    const fromTemplate = (await api("GET", `/agents/${applied.body.agent_id}`)).body.definition;
    assert.deepEqual([fromTemplate.place, fromTemplate.computer, fromTemplate.tools], [undefined, undefined, []], JSON.stringify(fromTemplate));
  });

  test(`Mode 2 on gcp-us-central1, ${label}: a new agent with several shell tools and no computer is refused once at definition.computer, not once per tool`, async (t) => {
    const api = await server(t, { region: "gcp-us-central1", docker });
    const made = await api("POST", "/agents", fresh("gcp-shells", ["read", "bash", "bash_background", "bash_output"]));
    assert.equal(made.status, 422, JSON.stringify(made.body));
    assert.deepEqual(made.body.error.fields.map((one) => one.field), ["definition.computer"], JSON.stringify(made.body.error.fields));
    assert.match(made.body.error.fields[0].message, NO_EXEC);
    assert.doesNotMatch(made.body.error.fields[0].message, INFRA);
  });

  test(`Mode 2 on gcp-us-central1, ${label}: an agent that names no computer and bash on the runner is refused for bash, in words that name a sandbox computer and never the region`, async (t) => {
    const api = await server(t, { region: "gcp-us-central1", docker });
    for (const setting of [{ computer: { kind: "none" } }, { place: { mode: "runner" } }]) {
      const made = await api("POST", "/agents", { definition: { ...fresh(`gcp-${Object.keys(setting)[0]}`, ["read", "bash"]).definition, ...setting } });
      assert.equal(made.status, 422, JSON.stringify(made.body));
      const bash = made.body.error.fields.find((one) => one.field === "definition.tools[1]");
      assert.ok(bash, JSON.stringify(made.body.error.fields));
      assert.match(bash.message, NO_EXEC);
      assert.doesNotMatch(bash.message, INFRA);
      assert.match(bash.message, SANDBOX);
      assert.doesNotMatch(bash.message, /docker box is unavailable|"box": ?"docker"/);
    }
  });

  test(`Mode 2 on gcp-us-central1, ${label}: capabilities give no default place and no bash, and GET /v2/computers' no computer has no shell, each saying why`, async (t) => {
    const api = await server(t, { region: "gcp-us-central1", docker });
    const caps = (await api("GET", "/capabilities")).body;
    assert.equal(caps.places.default_place, null, JSON.stringify(caps.places));
    assert.match(caps.places.default_reason, NO_EXEC);
    assert.doesNotMatch(caps.places.default_reason, INFRA);
    assert.match(caps.places.default_reason, SANDBOX);
    const bash = caps.tools.find((tool) => tool.name === "bash");
    assert.equal(bash.available, false, JSON.stringify(bash));
    assert.match(bash.reason, NO_EXEC);
    assert.doesNotMatch(bash.reason, INFRA);
    const none = await noComputer(api);
    // No serverless exec in the region, so no grep either: Archil's grep runs where its exec does.
    assert.deepEqual([none.shell, none.host_tools], ["none", ["read", "write", "edit"]], JSON.stringify(none));
    assert.match(none.shell_note, NO_EXEC);
    assert.doesNotMatch(none.shell_note, INFRA);
    assert.match(none.shell_note, SANDBOX);
  });

  test(`Mode 2 on aws-us-east-1, ${label}: untouched, a new agent with bash and no computer saves on the runner, whose shell is Archil's exec`, async (t) => {
    const api = await server(t, { region: "aws-us-east-1", docker });
    const caps = (await api("GET", "/capabilities")).body;
    assert.deepEqual(caps.places.default_place, { mode: "runner" }, JSON.stringify(caps.places));
    assert.equal("default_reason" in caps.places, false);
    assert.equal(caps.tools.find((tool) => tool.name === "bash").available, true);
    const none = await noComputer(api);
    assert.deepEqual([none.shell, none.host_tools], ["local", ["read", "write", "edit", "grep", "bash"]], JSON.stringify(none));
    assert.equal(none.shell_note, "No computer: bash runs in a fresh container on the folder's own storage; background commands need a computer.");
    const made = await api("POST", "/agents", fresh("aws-bash", ["read", "write", "bash"]));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal("place" in made.body.definition, false, "no place stamped: the runner");
    assert.equal("computer" in made.body.definition, false);
  });

  test(`Mode 2 on gcp-us-central1, ${label}: a template whose computer list asks for a shell first ([shell, none], as code-review and agent-scout ask, each with a checkout) gets a sandbox that mounts Archil where one is ready here, so its runs have a shell and their checkout; with none ready, no computer, saying why; aws-us-east-1 keeps Archil's exec`, async (t) => {
    const templates = join(await scratch(t), "templates");
    await mkdir(join(templates, "pr-reader"), { recursive: true });
    await writeFile(join(templates, "pr-reader", "agent.md"), "---\nname: pr-reader\nversion: 1.0.0\ndescription: Reads a pull request.\ncomputer: [shell, none]\ncheckout: pull_request\ntools: [read, bash]\n---\nRead the change in repo/.\n");
    const apply = async (api) => {
      const applied = await api("POST", "/templates/pr-reader/apply", {});
      assert.equal(applied.status, 201, JSON.stringify(applied.body));
      return { applied: applied.body, definition: (await api("GET", `/agents/${applied.body.agent_id}`)).body.definition };
    };
    // A sandbox provider that mounts Archil, its key set (E2B): the template's agent is made with it.
    const ready = await started(t, { region: "gcp-us-central1", docker, templates, env: { E2B_API_KEY: "fake-test-key" } });
    const listed = (await ready.api("GET", "/templates")).body.templates?.find((one) => one.name === "pr-reader");
    t.diagnostic(`computer_here ${JSON.stringify(listed?.computer_here)}`);
    const withSandbox = await apply(ready.api);
    assert.deepEqual(withSandbox.definition.computer, { kind: "sandbox", provider: "e2b" }, JSON.stringify(withSandbox));
    assert.equal(withSandbox.definition.checkout, "pull_request");
    assert.ok(withSandbox.definition.tools.includes("bash"), JSON.stringify(withSandbox.definition.tools));
    await ready.stop();
    // None ready: no computer, saying why and to give it a sandbox computer.
    const none = await apply(await server(t, { region: "gcp-us-central1", docker, templates }));
    assert.deepEqual(none.definition.computer, { kind: "none" }, JSON.stringify(none.definition));
    assert.ok(!none.definition.tools.includes("bash"), JSON.stringify(none.definition.tools));
    assert.match(JSON.stringify(none.applied), NO_EXEC);
    // A region with exec: the runner's shell, Archil's exec, as before, with the same key set.
    const aws = await apply(await server(t, { region: "aws-us-east-1", docker, templates, env: { E2B_API_KEY: "fake-test-key" } }));
    assert.deepEqual(aws.definition.computer, { kind: "none" }, JSON.stringify(aws.definition));
    assert.ok(aws.definition.tools.includes("bash"), "bash on Archil's exec");
  });

  test(`Mode 2, ${label}: an agent saved with bash and no computer on aws-us-east-1, its server started again on gcp-us-central1, is refused its run (409), naming a sandbox computer and never the region, and no run starts`, async (t) => {
    // A model key (a fake: no run starts), so the computer is the run's one blocker.
    const env = { OPENROUTER_API_KEY: "fake-test-key" };
    const first = await started(t, { region: "aws-us-east-1", docker, env });
    const saved = await first.api("POST", "/agents", fresh("moved-bash", ["read", "write", "bash"]));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    await first.stop();
    const { api } = await started(t, { region: "gcp-us-central1", docker, env, data: first.data, seal: first.seal });
    assert.equal((await api("GET", "/agents/moved-bash")).status, 200, "still saved");
    const run = await api("POST", "/agents/moved-bash/runs", { input: { content: "hi" } });
    t.diagnostic(`run refusal ${run.status} ${JSON.stringify(run.body)}`);
    assert.equal(run.status, 409, JSON.stringify(run.body));
    assert.equal(run.body.error.code, "agent_not_runnable", JSON.stringify(run.body));
    assert.match(run.body.error.message, NO_EXEC);
    assert.doesNotMatch(run.body.error.message, INFRA);
    assert.match(run.body.error.message, SANDBOX);
    assert.deepEqual(run.body.error.fields.map((one) => one.field), ["definition.computer"], JSON.stringify(run.body.error.fields));
    assert.match(run.body.error.fields[0].message, NO_EXEC);
    assert.doesNotMatch(run.body.error.fields[0].message, INFRA);
    assert.deepEqual((await api("GET", "/runs")).body.runs, [], "no run started");
  });
}

test("nothing above reached openrouter.ai: its catalog was answered here", () => {
  assert.deepEqual(openrouter.refused, []);
});
