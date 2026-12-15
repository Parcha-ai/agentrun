// A template package (agent.md) with bash and no computer, on a Mode 2 server whose Archil region has no serverless exec
// (gcp-us-central1, as hosted servers run), is refused in a package's words: add `computer: [shell]` to agent.md, the
// field a package names its computer in, never a definition's `{kind: sandbox, provider: ...}`, which agent.md's own
// check refuses. Its plan (dry_run), its apply, and its apply onto an agent it made say the same. POST /agents keeps a
// definition's words, and `computer: [shell]`, taken as told, applies onto a sandbox that mounts Archil. A fake `docker`
// first on PATH answers no start probe, and no Archil or sandbox call is made.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { scratch, serve, withEnv } from "./support.mjs";

const UNSET = ["AGENTRUN_SEAL_KEY", "AGENTRUN_BOXES", "DOCKER_HOST", "DOCKER_CONTEXT", "ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "E2B_API_KEY", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "DAYTONA_API_KEY", "AGENT37_API_KEY"];
const NO_EXEC = /[Aa]gents without a computer have no shell on this server/;
/** Infrastructure a person can do nothing about: never in what a person or the run is told. */
const INFRA = /Archil|serverless|gcp-us-central1|docker box/;
const PACKAGE_FIX = /Add computer: \[shell\] to agent\.md/;
const DEFINITION_SHAPE = /set computer to \{kind: sandbox, provider:/;

/** agent.md of a package named `name` at `version` with the front matter lines `front`. */
const agentMd = (name, version, front) => `---\nname: ${name}\nversion: ${version}\ndescription: Runs a command.\n${front.join("\n")}\n---\nRun the command.\n`;

/** A Mode 2 server on gcp-us-central1 (no exec) with no Docker and E2B's key set (a sandbox that mounts Archil is ready),
 *  serving `bash-bare` (bash, no computer) and `bash-shell` (bash, `computer: [shell]`). */
async function hostedShape(t) {
  const dir = await scratch(t);
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "docker"), "#!/bin/sh\nif [ \"$1\" = version ]; then echo 'Cannot connect to the Docker daemon' >&2; exit 1; fi\nexit 0\n", { mode: 0o755 });
  await chmod(join(bin, "docker"), 0o755);
  const templates = join(dir, "templates");
  for (const [name, front] of [["bash-bare", ["tools: [read, bash]"]], ["bash-shell", ["tools: [read, bash]", "computer: [shell]"]]]) {
    await mkdir(join(templates, name), { recursive: true });
    await writeFile(join(templates, name, "agent.md"), agentMd(name, "1.0.0", front));
  }
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), PATH: [bin, process.env.PATH].join(delimiter), AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: "fake-test-key", E2B_API_KEY: "fake-test-key" }, UNSET);
  return (await serve(t, { faux: undefined, runner: false, accounts: true, openSetup: true, templates })).api;
}

/** The one issue of a package refused for bash with no computer: at agent.md's `computer`, saying agents without a computer have no shell here (never the region), its fix
 *  the line to add to agent.md, and no definition's computer shape anywhere in the answer. */
function packageRefusal(answer, what) {
  assert.equal(answer.status, 422, `${what}: ${JSON.stringify(answer.body)}`);
  const fields = answer.body.error.fields;
  assert.deepEqual(fields.map((one) => one.field), ["computer"], `${what}: ${JSON.stringify(fields)}`);
  assert.match(fields[0].message, NO_EXEC, what);
  assert.doesNotMatch(fields[0].message, INFRA, what);
  assert.match(fields[0].message, PACKAGE_FIX, what);
  assert.match(fields[0].fix, PACKAGE_FIX, what);
  assert.match(answer.body.error.message, PACKAGE_FIX, what);
  assert.doesNotMatch(JSON.stringify(answer.body), DEFINITION_SHAPE, `${what}: a definition's shape, which agent.md refuses`);
}

test("a package with bash and no computer, on a region with no exec: its plan and its apply are refused with the line to add to agent.md, computer: [shell], and nothing is made", async (t) => {
  const api = await hostedShape(t);
  const before = (await api("GET", "/agents")).body.agents.length;
  packageRefusal(await api("POST", "/templates/bash-bare/apply", { dry_run: true }), "the plan");
  packageRefusal(await api("POST", "/templates/bash-bare/apply", {}), "the apply");
  assert.equal((await api("GET", "/agents")).body.agents.length, before, "no agent made");
});

test("a package that adds bash and no computer, applied onto the agent its earlier version made: refused in the same words, and the agent keeps its revision", async (t) => {
  const api = await hostedShape(t);
  const upload = (front, version) => api("POST", "/templates/import", { files: [{ path: "agent.md", encoding: "utf8", content: agentMd("bash-later", version, front) }] });
  const first = await upload(["tools: [read]"], "1.0.0");
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const id = first.body.template.id;
  const made = await api("POST", `/templates/${encodeURIComponent(id)}/apply`, {});
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const was = (await api("GET", `/agents/${made.body.agent_id}`)).body.current_revision_id;
  const second = await upload(["tools: [read, bash]"], "1.1.0");
  assert.ok([200, 201].includes(second.status), JSON.stringify(second.body));
  packageRefusal(await api("POST", `/templates/${encodeURIComponent(id)}/apply`, { agent_id: made.body.agent_id, dry_run: true }), "the plan onto the agent");
  packageRefusal(await api("POST", `/templates/${encodeURIComponent(id)}/apply`, { agent_id: made.body.agent_id }), "the apply onto the agent");
  assert.equal((await api("GET", `/agents/${made.body.agent_id}`)).body.current_revision_id, was, "the agent's revision is unchanged");
});

test("controls: POST /agents with bash and no computer keeps a definition's words; computer: [shell], the package's fix, applies onto a sandbox that mounts Archil", async (t) => {
  const api = await hostedShape(t);
  const definition = await api("POST", "/agents", { definition: { id: "gcp-bash", version: 1, name: "gcp-bash", instructions: "Answer.", skills: [], tools: ["read", "bash"] } });
  assert.equal(definition.status, 422, JSON.stringify(definition.body));
  assert.deepEqual(definition.body.error.fields.map((one) => one.field), ["definition.computer"]);
  assert.match(definition.body.error.fields[0].message, DEFINITION_SHAPE);
  assert.match(definition.body.error.fields[0].message, NO_EXEC);
  assert.doesNotMatch(definition.body.error.fields[0].message, INFRA);
  assert.doesNotMatch(JSON.stringify(definition.body), /agent\.md/, "a definition is not a package");
  const shell = await api("POST", "/templates/bash-shell/apply", {});
  assert.equal(shell.status, 201, JSON.stringify(shell.body));
  assert.deepEqual((await api("GET", `/agents/${shell.body.agent_id}`)).body.definition.computer, { kind: "sandbox", provider: "e2b" });
});
