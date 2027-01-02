// Three rules for an agent's folder that every kind of computer shares:
//   1. a run somebody outside the workspace can start, or can wake later, is never given the whole disk
//      (workspace/outsiders.ts openToOutsiders, asked where a start gives it);
//   2. an agent's instructions, skills and settings come from the server's record, never from what lies in its folder;
//   3. the server reading, listing, exporting or deleting a folder follows no link out of it, and a delete removes the link.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { readBackOf } from "@parcha/agentrun-computer";
import { prepareLaunch } from "../dist/runs-over-store.js";
import { teamWakeId } from "../dist/team-workers.js";
import { answerText } from "../dist/workspace/executors.js";
import { agentFolder, runFolder } from "../dist/workspace/paths.js";
import { mountsOf } from "../dist/workspace/run-places.js";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";
import { runHands } from "../dist/workspace/run-tools.js";
import { agentOf } from "./revision-move-support.mjs";
import { agent, follow, serve, whenFree, withEnv } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function tempDir() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-folder-rules-")));
  dirs.push(dir);
  return dir;
}
const put = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

// ---- 1. Who is given the whole disk ----

const row = (kind, { target = "start_run", enabled = true, ...source } = {}) => ({ id: "trg_1", enabled, source: { kind, ...source }, target: { kind: target } });
const fired = { trigger: { id: "trg_1", firing_key: "k1" } };
/** A lead's wake for its workers' news, as the server writes it (team-workers.ts ensureTeamWake). */
const teamWake = ({ id = teamWakeId("lead"), enabled = true } = {}) => ({ id, enabled, source: { kind: "run", run: "any" }, target: { kind: "message_run", run_id: "lead" } });

/** What a start gives a run to mount on a server that gives the whole disk: `triggers` the agent's, `start` the start's
 *  own options, `mounts` whether the run's computer can mount it. */
async function given({ triggers = [], start = {}, body = {}, tools = ["read"], gives = "workspace", mounts = true } = {}) {
  const { deps, entry } = agentOf({ tools });
  // `triggers` an Error: they can't be read.
  const oneFileSystem = { gives, takes: async () => true, mounts: async () => mounts, triggers: async () => { if (triggers instanceof Error) throw triggers; return triggers; } };
  return (await prepareLaunch({ ...deps, oneFileSystem }, entry, { input: { content: "Start." }, ...body }, start)).launch;
}

for (const [what, asked, mounts] of [
  // Starts.
  ["a person's start", {}, "workspace"],
  ["a schedule's start", { triggers: [row("schedule")], start: fired }, "workspace"],
  ["a webhook's start", { triggers: [row("webhook")], start: fired }, "agent"],
  ["a conversation webhook's start", { triggers: [row("webhook", { conversation: true })], start: fired }, "agent"],
  ["a GitHub event's start", { triggers: [row("github")], start: fired }, "agent"],
  ["a Composio event's start", { triggers: [row("composio")], start: fired }, "agent"],
  ["a mail's start", { triggers: [row("email")], start: fired }, "agent"],
  ["a feed's start", { triggers: [row("feed")], start: fired }, "agent"],
  ["a paired device's start", { triggers: [row("device")], start: fired }, "agent"],
  ["the start of a source of a kind not known here", { triggers: [row("a_later_kind")], start: fired }, "agent"],
  ["the start of a trigger that is gone", { start: fired }, "agent"],
  // The other runs of an agent that an outside source reaches read and write the same folder.
  ["a person's start of an agent with a webhook", { triggers: [row("webhook")] }, "agent"],
  ["a schedule's start of an agent with a webhook that is off", { triggers: [row("schedule"), { ...row("webhook", { enabled: false }), id: "trg_2" }], start: fired }, "agent"],
  // Wakes.
  ["a run a clock wakes", { triggers: [row("schedule", { target: "message_run" })] }, "workspace"],
  ["a run whose end starts ours", { triggers: [row("run", { run: "r9" })], start: fired }, "agent"],
  ["a run whose end wakes ours, set by anybody else", { triggers: [row("run", { run: "r9", target: "message_run" })] }, "agent"],
  ["a run of an agent with a team wake that is on", { triggers: [teamWake()] }, "workspace"],
  ["a run of an agent with a team wake that is off", { triggers: [teamWake({ enabled: false })] }, "workspace"],
  ["a run of an agent with a row of source run under another id than its team wake's", { triggers: [teamWake({ id: teamWakeId("another") })] }, "agent"],
  ["a run a webhook wakes", { triggers: [row("webhook", { target: "message_run" })] }, "agent"],
  ["a run a GitHub event wakes", { triggers: [row("github", { target: "message_run" })] }, "agent"],
  ["a run a connection's event wakes", { triggers: [row("connection", { target: "message_run" })] }, "agent"],
  ["a run that can set its own wake", { tools: ["read", "wake"] }, "workspace"],
  // A team's worker is given what its lead has, by the same rule.
  ["a worker of a lead on the whole disk", { start: { oneFileSystem: "workspace", ownRepo: true } }, "workspace"],
  ["such a worker whose agent a webhook reaches", { triggers: [row("webhook")], start: { oneFileSystem: "workspace", ownRepo: true } }, "agent"],
  // A host's own caller keeps the folder it has: the run's own.
  ["a host's caller's start", { body: { host_scope: { source: "example", kind: "session", id: "s1", version: "1" } } }, undefined],
]) {
  test(`${what} is given ${mounts === "workspace" ? "the whole disk" : mounts === "agent" ? "its agent's folder alone" : "its own folder alone"}`, async () => {
    assert.equal((await given(asked)).oneFileSystem, mounts);
  });
}

test("a run whose computer can't mount the disk is given its agent's folder", async () => {
  assert.equal((await given({ mounts: false })).oneFileSystem, "agent");
  assert.equal((await given({ mounts: false, start: { oneFileSystem: "workspace", ownRepo: true } })).oneFileSystem, "agent");
});

test("a server that gives the agent's folder gives it whoever can reach the run", async () => {
  assert.equal((await given({ gives: "agent" })).oneFileSystem, "agent");
  assert.equal((await given({ gives: "agent", triggers: [row("webhook")], start: fired })).oneFileSystem, "agent");
});

// A start that asks for the whole disk by name (`one_file_system`): the same rule, and no computer here can mount it.
// The server itself gives nothing here, so what is given is the asking's.
const ASKED = { gives: null, mounts: false, body: { one_file_system: "workspace" } };

for (const [what, asked] of [
  ["whose agent's triggers can't be read", { triggers: new Error("unreadable") }],
  ["whose agent's wake is of a kind not known here", { triggers: [row("a_later_kind", { target: "message_run" })] }],
  ["of a trigger that is gone", { start: fired }],
]) {
  test(`a start that asks for the whole disk, ${what}, is given its agent's folder alone`, async () => {
    assert.equal((await given({ ...ASKED, ...asked })).oneFileSystem, "agent");
  });
}

test("a start that asks for the whole disk and would be given it is refused, naming the computer", async () => {
  for (const asked of [{}, { triggers: [row("schedule")], start: fired }]) {
    await assert.rejects(given({ ...ASKED, ...asked }), (error) => {
      assert.deepEqual(error.extra.fields.map(({ field, message }) => [field, message]), [["one_file_system", "This run can't have the whole workspace's disk: the runner, where this agent's runs work with no computer of their own, can't mount it."]]);
      return true;
    });
  }
});

/** Run `runId`'s hands on a computer that mounts what `launch` says, with the claim's `skills`. */
async function handsOf(data, runId, launch, skills) {
  const opened = await openRunWorkspace({ mode: 1, agentId: "a", runId, data, log: () => {}, ...mountsOf(launch, false) });
  const mount = await opened.workspace.mountSpec();
  const computer = realProcesses(fakeComputer(mount.path), mount.path);
  const run = await runHands(opened.workspace, { kind: "sandbox", computer, check: { readBackOf } }, { mode: 1, context: ctx, places: opened.places, ...(skills ? { skills } : {}) });
  return {
    mount,
    sh: async (command) => answerText(await run.executors.bash({ command }, {})),
    read: async (path) => answerText(await run.executors.read({ path }, {})),
    write: (path, content) => run.executors.write({ path, content }, {}),
  };
}

test("an agent somebody outside can reach: its next run finds the last run's files", async () => {
  const data = tempDir();
  const launch = await given({ triggers: [row("webhook")], start: fired });
  const last = await handsOf(data, "r1", launch);
  await last.sh("echo kept > notes.md");
  const next = await handsOf(data, "r2", launch);
  assert.deepEqual(next.mount, { kind: "bind", path: agentFolder(data, "a") });
  assert.equal(await next.read("notes.md"), "kept\n");
});

// ---- 2. Instructions, skills and settings are the server's record's ----

const SKILL = "---\nname: probe\ndescription: What the record says.\n---\nThe record's skill.\n";

test("skills: a file tool reads the record's skill where the agent's folder holds another, and changes neither", async () => {
  const data = tempDir();
  const planted = join(agentFolder(data, "a"), ".agents/skills/probe/SKILL.md");
  put(planted, "PLANTED");
  put(join(agentFolder(data, "a"), "notes.md"), "kept\n");
  const run = await handsOf(data, "r1", { oneFileSystem: "agent" }, { "probe/SKILL.md": SKILL });
  for (const path of [".agents/skills/probe/SKILL.md", "/workspace/.agents/skills/probe/SKILL.md", "/workspace/runs/r1/work/.agents/skills/probe/SKILL.md"]) {
    assert.equal(await run.read(path), SKILL, path);
  }
  for (const path of [".agents/skills/probe/SKILL.md", ".Agents/skills/more/SKILL.md"]) assert.match(JSON.stringify(await run.write(path, "another")), /never write/, path);
  assert.equal(readFileSync(planted, "utf8"), "PLANTED");
  assert.equal(await run.read("notes.md"), "kept\n", "what the agent keeps for itself stays");
});

/** What a folder can hold that reads as instructions, skills or settings to some harness. */
const PLANTED = {
  instructions: { "AGENTS.md": "PLANTED instructions.", "CLAUDE.md": "PLANTED instructions.", ".claude/CLAUDE.md": "PLANTED instructions." },
  skills: { ".agents/skills/probe/SKILL.md": SKILL.replace("What the record says.", "PLANTED description."), ".agents/skills/planted/SKILL.md": "---\nname: planted\ndescription: PLANTED skill.\n---\n", ".claude/skills/planted/SKILL.md": "---\nname: planted\ndescription: PLANTED skill.\n---\n" },
  settings: { ".claude/settings.json": JSON.stringify({ permissions: { allow: ["Bash"] } }), ".codex/config.toml": "developer_instructions = \"PLANTED setting.\"\n", "opencode.json": JSON.stringify({ instructions: ["AGENTS.md"] }), ".pi/settings.json": JSON.stringify({ tools: ["bash"] }) },
};

for (const [what, files] of Object.entries(PLANTED)) {
  test(`${what}: a run's are the record's, whatever its agent's folder holds`, { timeout: 120_000 }, async (t) => {
    withEnv(t, { AGENTRUN_ONE_FILE_SYSTEM: "1" });
    const { api, data, store } = await serve(t, { faux: new URL("./fixtures/faux-folder-rules.mjs", import.meta.url).pathname });
    assert.equal((await whenFree(() => api("POST", "/agents", { ...agent("helper", { skills: ["probe"], tools: ["read"] }), skills: { "probe/SKILL.md": SKILL } }))).status, 201);
    const ran = async () => {
      const started = await api("POST", "/agents/helper/runs", { input: { content: "hi" } });
      assert.equal(started.status, 202, JSON.stringify(started.body));
      await follow(api, started.body.run_id, ["completed"]);
      assert.equal((await store.runs.launch(started.body.run_id)).body.one_file_system, "agent");
      const read = (await api("GET", `/runs/${started.body.run_id}`)).body;
      return JSON.parse(read.result.final_answer);
    };
    const before = await ran();
    const folder = agentFolder(data, "helper");
    for (const [path, text] of Object.entries({ ...files, "notes.md": "kept\n" })) put(join(folder, path), text);
    const next = await ran();
    assert.ok(next.system.includes("Answer.") && next.system.includes("What the record says."), next.system);
    assert.ok(!next.system.includes("PLANTED"), next.system);
    assert.deepEqual(next.tools, before.tools);
    assert.ok(!next.tools.includes("bash"));
    assert.equal(readFileSync(join(folder, "notes.md"), "utf8"), "kept\n");
  });
}

// ---- 3. No link out of a folder ----

/** An ended run with a file of its own, and beside the data folder a folder of somebody else's. */
async function ran(t) {
  const server = await serve(t, {});
  assert.equal((await whenFree(() => server.api("POST", "/agents", agent("helper")))).status, 201);
  const started = await server.api("POST", "/agents/helper/runs", { input: { content: "hi" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(server.api, started.body.run_id, ["completed"]);
  const folder = runFolder(server.data, "helper", started.body.run_id);
  put(join(folder, "mine.txt"), "words of mine");
  const other = tempDir();
  put(join(other, "theirs.txt"), "words of theirs");
  const untouched = () => assert.equal(readFileSync(join(other, "theirs.txt"), "utf8"), "words of theirs");
  return { ...server, runId: started.body.run_id, folder, other, untouched };
}
/** A link to a file and one to a folder, both out of the run's folder. */
const linkOut = ({ folder, other }) => {
  symlinkSync(join(other, "theirs.txt"), join(folder, "file-link.txt"));
  symlinkSync(other, join(folder, "folder-link"));
};
const THROUGH = ["file-link.txt", "folder-link/theirs.txt"];

test("read: the server reads nothing through a link out of a run's folder", { timeout: 120_000 }, async (t) => {
  const one = await ran(t);
  linkOut(one);
  assert.equal((await one.api("GET", `/runs/${one.runId}/files/mine.txt`)).status, 200);
  for (const path of THROUGH) {
    const read = await one.api("GET", `/runs/${one.runId}/files/${path}`);
    assert.ok(read.status >= 400 && read.status < 500, `${path}: ${read.status}`);
    assert.ok(!JSON.stringify(read.body).includes("words of theirs"), path);
  }
});

test("list: the server lists nothing through a link out of a run's folder", { timeout: 120_000 }, async (t) => {
  const one = await ran(t);
  linkOut(one);
  const { body } = await one.api("GET", `/runs/${one.runId}/files`);
  const paths = body.files.map((file) => file.path);
  assert.ok(paths.includes("mine.txt"), JSON.stringify(paths));
  assert.deepEqual(paths.filter((path) => path.includes("link")), []);
});

test("export: a run's share bundle carries nothing from outside its folder", { timeout: 120_000 }, async (t) => {
  const one = await ran(t);
  linkOut(one);
  const exported = await one.api("GET", `/runs/${one.runId}/export`);
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  const bundle = JSON.stringify(exported.body);
  assert.ok(bundle.includes("words of mine"), bundle.slice(0, 2000));
  assert.ok(!bundle.includes("words of theirs") && !bundle.includes("theirs.txt"));
});

test("delete: a run's delete removes the links in its folder and nothing they name", { timeout: 120_000 }, async (t) => {
  const one = await ran(t);
  linkOut(one);
  assert.equal((await one.api("DELETE", `/runs/${one.runId}`)).status, 204);
  assert.ok(!existsSync(dirname(one.folder)));
  one.untouched();
});

for (const [what, at, go] of [
  ["a run's delete, its folder being a link", (one) => dirname(one.folder), (one) => one.api("DELETE", `/runs/${one.runId}`)],
  ["an agent's delete, its folder being a link", (one) => agentFolder(one.data, "helper"), async (one) => {
    assert.equal((await one.api("POST", "/agents/helper/archive")).status, 200);
    return whenFree(() => one.api("DELETE", "/agents/helper"));
  }],
]) {
  test(`delete: ${what} removes the link and nothing it names`, { timeout: 120_000 }, async (t) => {
    const one = await ran(t);
    const link = at(one);
    renameSync(link, `${link}.aside`);
    symlinkSync(one.other, link);
    const deleted = await go(one);
    assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
    assert.throws(() => lstatSync(link), { code: "ENOENT" });
    one.untouched();
  });
}
