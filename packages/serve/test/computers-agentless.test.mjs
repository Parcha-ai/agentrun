// A computer held with no agent (POST /v2/computers/held: run-launch.ts hold.agent false) holds no run folder, in
// either mode, on any provider, Docker included. So a vendor's sandbox serves one on a server whose run folders are on
// its own disk (Mode 1), and Docker's on one with Archil (Mode 2), where an agent's run of the same computer is refused
// for the folder in today's words, POST /runs with hold: true included. Its claim asks its computer for no folder
// (ComputerForClaimDeps.noFolder) and writes nothing in its Workspace, so its run's files are none; its start and every
// message are 409 agent_not_runnable in NO_AGENT's words; the run read says `computer.held.agent: false`.
//
// The real server path on the package's providers (no --faux): keys saved through the owner's routes, a fake `docker`
// first on PATH (no Docker command runs), and the runner beside the server claiming through its seam
// (computerForClaim), a fake sandbox over a scratch folder: nothing is rented and no vendor is called. A Mode 2 claim
// that took Archil would fail on the fake Archil address, so a computer up there is one whose claim took none.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { SANDBOX_HELLO } from "./computers-held-fixture.mjs";
import { asOwner, scratch, SECRET_WRITE_PATHS, serve, withEnv } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

const { NO_AGENT } = await import("../dist/computer-held.js");
const { runFolder } = await import("../dist/workspace/paths.js");

SECRET_WRITE_PATHS.push({ methods: ["PUT"], path: /^\/computers\/[^/]+\/keys$/ }, { methods: ["PUT"], path: /^\/workspace\/archil$/ });

const ARCHIL = { region: "aws-us-east-1", s3Url: "https://s3.archil.example", keys: { ARCHIL_API_KEY: "fake-test-key" } };
/** No provider key comes from this process's environment: each is the one saved here, or none. */
const UNSET = ["AGENTRUN_SEAL_KEY", "AGENTRUN_BOXES", "DOCKER_HOST", "DOCKER_CONTEXT", "E2B_API_KEY", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "DAYTONA_API_KEY", "DAYTONA_ARCHIL_EGRESS", "AGENTRUN_DAYTONA_SNAPSHOT", "AGENTRUN_E2B_TEMPLATE", "ARCHIL_API_KEY"];
const MODE1_WORDS = /^Mode 1 runs a sandbox only on Docker: a Modal sandbox can't reach the run's folder on this machine\./;
const MODE2_WORDS = /^Mode 2 keeps workspaces on Archil; a local Docker computer can't mount them\./;

/** A fake `docker` first on PATH: `docker version` answers when `answers`, else fails as a CLI with no daemon does. */
async function fakeDocker(t, answers) {
  const bin = join(await scratch(t), "bin");
  await mkdir(bin);
  const version = answers ? "echo 27.0.0-fake; exit 0" : "echo 'Cannot connect to the Docker daemon' >&2; exit 1";
  await writeFile(join(bin, "docker"), `#!/bin/sh\nif [ "$1" = version ]; then ${version}; fi\nexit 0\n`, { mode: 0o755 });
  await chmod(join(bin, "docker"), 0o755);
  return [bin, ...(process.env.PATH ?? "").split(delimiter)].join(delimiter);
}

/** A desktop's hello: its screen and input, and files and exec, as a Linux desktop's. */
const DESKTOP_HELLO = { ...SANDBOX_HELLO, kind: "desktop", groups: ["screen", "input.pointer", "input.keys", "files", "exec", "process"] };

/** The runner's claim-time computer: a fake sandbox (or desktop, as its setting asks) over a scratch folder, mounting no
 *  run's folder, with what each claim asked of it (its folder, its mode, whether it starts now) and what its Workspace
 *  held when it was asked. */
function seamOf(root) {
  const seam = { seen: [], released: [] };
  seam.computerForClaim = async (launch, store, deps) => {
    const revision = await store.agents.revision(launch.revisionId);
    const [setting] = revision.body.computers;
    seam.seen.push({ runId: launch.runId, provider: setting.provider, noFolder: deps.noFolder === true, startNow: deps.startNow === true, mode: deps.mode, listed: (await deps.workspace.list("")).map((one) => one.name) });
    const box = fakeComputer(root, { exec: ({ argv }) => ({ exitCode: 0, stdout: Buffer.from(`ran ${argv.join(" ")}\n`), stderr: new Uint8Array(0), timedOut: false, truncated: false }) });
    return { computer: { kind: setting.kind, computer: box, hello: setting.kind === "desktop" ? DESKTOP_HELLO : SANDBOX_HELLO }, release: async () => void seam.released.push(launch.runId) };
  };
  return seam;
}

/** A server on the package's providers with its runner beside it on `seam`, Docker answering or not, in Mode 2 when
 *  `archil`, `keys` saved by provider; its token's client and the owner's. */
async function server(t, { archil = false, docker = false, keys = {}, table = [] } = {}) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), PATH: await fakeDocker(t, docker) }, UNSET);
  const seam = seamOf(await scratch(t));
  // The runner's Archil disk: a claim that made one would be told here (no held computer with no agent makes one).
  const disks = [];
  const makeDisk = () => { disks.push("made"); throw new Error("a computer held with no agent claims no Archil disk"); };
  const started = await serve(t, { faux: undefined, accounts: true, openSetup: true, computerForClaim: seam.computerForClaim, mcpRouteTable: table, archil: { makeDisk } });
  seam.disks = disks;
  const owner = asOwner(started);
  for (const [provider, values] of Object.entries(keys)) assert.equal((await owner("PUT", `/computers/${provider}/keys`, values)).status, 200, provider);
  if (archil) assert.equal((await owner("PUT", "/workspace/archil", ARCHIL)).status, 200);
  return { api: started.api, data: started.data, seam };
}

/** An agent's own held run of a sandbox on `provider` (POST /runs with hold: true), the benchmark's way. */
const heldRun = (api, provider) => api("POST", "/runs", { external: { source: "test", kind: "job", id: `held-${provider}`, version: "1" }, definition: { name: "Held", instructions: "Hold a sandbox.", tools: [], computers: [{ kind: "sandbox", provider }] }, input: { content: "hold it" }, hold: true });

/** What is in run `runId`'s local folder: nothing when it is not there. */
const localFiles = async (api, data, runId) => {
  const run = (await api("GET", `/runs/${runId}`)).body;
  const folder = runFolder(data, run.agent_id, runId);
  return existsSync(folder) ? readdirSync(folder, { recursive: true }) : [];
};

/** A computer held with no agent, read and refused as one: its read says agent false, its files are none, its start and
 *  a message are 409 agent_not_runnable in NO_AGENT's words; it takes a call; DELETE lets it go, its run cancelled. */
async function heldWithNoAgent(api, data, id) {
  const run = (await api("GET", `/runs/${id}`)).body;
  assert.deepEqual([run.computer.held.agent, run.computer.held.state], [false, "waiting"], JSON.stringify(run.computer));
  const files = await api("GET", `/runs/${id}/files`);
  assert.deepEqual([files.status, files.body.files], [200, []], JSON.stringify(files.body));
  assert.deepEqual(await localFiles(api, data, id), [], "nothing was written in its folder");
  for (const [path, body] of [[`/runs/${id}/start`, {}], [`/runs/${id}/messages`, { content: "Go on." }]]) {
    const refused = await api("POST", path, body);
    assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.message], [409, "agent_not_runnable", NO_AGENT.message], `${path}: ${JSON.stringify(refused.body)}`);
  }
  const ran = await api("POST", `/computers/held/${id}/call`, { method: "exec.run", params: { argv: ["uname", "-a"], timeoutMs: 5_000 } });
  assert.deepEqual([ran.status, Buffer.from(ran.body.value?.stdout ?? "", "base64").toString()], [200, "ran uname -a\n"], JSON.stringify(ran.body));
  assert.deepEqual((await api("DELETE", `/computers/held/${id}`)).body, { id, released: true, run_status: "cancelled", processes: [] });
}

test("Mode 1: a Modal or E2B sandbox held with no agent is ready, comes up and mounts no folder; an agent's held run of it is still refused in today's words, and Settings still says why", { timeout: 240_000 }, async (t) => {
  const at = new Date(Date.now() - 86_400_000).toISOString();
  const table = [{ provider: "e2b", kind: "sandbox", measuredFrom: "us", measuredAt: at, bootMs: 300, rttMs: 20, conformancePassedAt: at }, { provider: "modal", kind: "sandbox", measuredFrom: "us", measuredAt: at, bootMs: 900, rttMs: 30, conformancePassedAt: at }];
  const { api, data, seam } = await server(t, { keys: { modal: { MODAL_TOKEN_ID: "fake-test-id", MODAL_TOKEN_SECRET: "fake-test-key" }, e2b: { E2B_API_KEY: "fake-test-key" } }, table });

  // Settings → Computers describes an agent's run: a vendor's sandbox is not ready for one in Mode 1.
  const settings = (await api("GET", "/computers")).body.kinds.find((one) => one.kind === "sandbox").providers.find((one) => one.id === "modal");
  assert.equal(settings.ready, false, JSON.stringify(settings));
  // The providers a held computer is routed to: both, measured first; Docker skipped for its daemon.
  const routed = (await api("GET", "/computers/providers?kind=sandbox")).body;
  assert.deepEqual(routed.picks.slice(0, 2).map((one) => one.provider), ["e2b", "modal"], JSON.stringify(routed));
  assert.ok(routed.skipped.some((one) => one.provider === "docker"), "no daemon answers");

  // An agent's held run (POST /runs with hold: true) keeps the folder rule.
  const refused = await heldRun(api, "modal");
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(refused.body));
  assert.match(refused.body.error.message, MODE1_WORDS);
  assert.match(refused.body.error.fields.find((one) => one.field === "definition.computers")?.message ?? "", MODE1_WORDS);

  const named = await api("POST", "/computers/held", { kind: "sandbox", provider: "modal", hold_minutes: 5 });
  assert.equal(named.status, 201, JSON.stringify(named.body));
  assert.deepEqual(seam.seen.at(-1), { runId: named.body.id, provider: "modal", noFolder: true, startNow: true, mode: 1, listed: [] }, "no folder asked, nothing in its Workspace");
  await heldWithNoAgent(api, data, named.body.id);

  const auto = await api("POST", "/computers/held", { kind: "sandbox" });
  assert.deepEqual([auto.status, auto.body.provider, auto.body.why.provider], [201, "e2b", "e2b"], JSON.stringify(auto.body));
  assert.deepEqual(seam.seen.at(-1), { runId: auto.body.id, provider: "e2b", noFolder: true, startNow: true, mode: 1, listed: [] });
  await heldWithNoAgent(api, data, auto.body.id);

  // A desktop held with no agent: no folder asked, and its claim's run tools write nothing in its local folder either.
  const desk = await api("POST", "/computers/held", { kind: "desktop", provider: "e2b" });
  assert.equal(desk.status, 201, JSON.stringify(desk.body));
  assert.deepEqual(seam.seen.at(-1), { runId: desk.body.id, provider: "e2b", noFolder: true, startNow: true, mode: 1, listed: [] });
  await heldWithNoAgent(api, data, desk.body.id);
});

// A port opens through the provider's tunnel from its own exec (HostedProvider port), which a computer that dials this
// server has none of: such a computer opens no port, so its pick says ports null. Modal's and Daytona's desktops dial
// whatever the server's settings say (their configurations select dial); their sandboxes and E2B's desktop don't.
test("the providers view says ports only where a computer of the pick opens one: null for a desktop whose configuration dials this server", { timeout: 240_000 }, async (t) => {
  const at = new Date(Date.now() - 86_400_000).toISOString();
  const row = (provider, kind) => ({ provider, kind, measuredFrom: "us", measuredAt: at, bootMs: 300, rttMs: 20, conformancePassedAt: at });
  const table = ["modal", "daytona", "e2b"].flatMap((provider) => [row(provider, "sandbox"), row(provider, "desktop")]);
  const { api } = await server(t, { keys: { modal: { MODAL_TOKEN_ID: "fake-test-id", MODAL_TOKEN_SECRET: "fake-test-key" }, e2b: { E2B_API_KEY: "fake-test-key" }, daytona: { DAYTONA_API_KEY: "fake-test-key" } }, table });
  const portsOf = async (kind) => {
    const routed = (await api("GET", `/computers/providers?kind=${kind}`)).body;
    return Object.fromEntries(routed.picks.filter((one) => ["modal", "daytona", "e2b"].includes(one.provider)).map((one) => [one.provider, one.ports]));
  };
  assert.deepEqual(await portsOf("sandbox"), { modal: "provider_token", daytona: "provider_token", e2b: "provider_token" });
  const desktops = await portsOf("desktop");
  assert.equal(desktops.e2b, "provider_token", JSON.stringify(desktops));
  for (const provider of ["modal", "daytona"]) if (provider in desktops) assert.equal(desktops[provider], null, `${provider}'s desktop dials this server: ${JSON.stringify(desktops)}`);
  assert.ok("modal" in desktops || "daytona" in desktops, `a dialing desktop is a pick: ${JSON.stringify(desktops)}`);
});

test("Mode 2: Docker's sandbox held with no agent comes up with no Archil claim and no folder; an agent's held run of it is still refused in today's words", { timeout: 240_000 }, async (t) => {
  const { api, data, seam } = await server(t, { archil: true, docker: true });
  const refused = await heldRun(api, "docker");
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(refused.body));
  assert.match(refused.body.error.message, MODE2_WORDS);
  assert.match(refused.body.error.fields.find((one) => one.field === "definition.computers")?.message ?? "", MODE2_WORDS);

  const routed = (await api("GET", "/computers/providers?kind=sandbox")).body;
  assert.equal(routed.picks.find((one) => one.provider === "docker")?.provider, "docker", JSON.stringify(routed));
  const got = await api("POST", "/computers/held", { kind: "sandbox", provider: "docker" });
  assert.equal(got.status, 201, JSON.stringify(got.body));
  assert.deepEqual(seam.seen.at(-1), { runId: got.body.id, provider: "docker", noFolder: true, startNow: true, mode: 1, listed: [] }, "the local Workspace, no folder asked");
  assert.deepEqual(seam.disks, [], "no Archil disk claimed");
  await heldWithNoAgent(api, data, got.body.id);
});

test("a create body can't make a computer with no agent: hold: true is an agent's held run, labelled or not, its read has no agent field, the held routes don't take it, and no body field says agent",{ timeout: 120_000 }, async (t) => {
  const { api } = await server(t, { docker: true });
  const plain = await api("POST", "/runs", { external: { source: "test", kind: "job", id: "labelled", version: "1" }, definition: { name: "Held", instructions: "Hold a sandbox.", tools: [], computers: [{ kind: "sandbox", provider: "docker" }] }, input: { content: "hold it" }, hold: true, labels: { "agentrun.mcp": "computer" } });
  assert.equal(plain.status, 202, JSON.stringify(plain.body));
  const read = (await api("GET", `/runs/${plain.body.run_id}`)).body;
  assert.equal(read.computer.held.agent, undefined, JSON.stringify(read.computer));
  assert.equal((await api("GET", `/computers/held/${plain.body.run_id}`)).status, 404, "a labelled agent's hold is no held computer");
  for (const extra of [{ hold_agent: false }, { agent: false }]) {
    const odd = await api("POST", "/runs", { external: { source: "test", kind: "job", id: "odd", version: "1" }, definition: { name: "Held", instructions: "Hold a sandbox.", tools: [], computers: [{ kind: "sandbox", provider: "docker" }] }, input: { content: "hold it" }, hold: true, ...extra });
    assert.equal(odd.status, 422, `${JSON.stringify(extra)}: ${JSON.stringify(odd.body)}`);
  }
  await api("POST", `/runs/${plain.body.run_id}/cancel`);
});
