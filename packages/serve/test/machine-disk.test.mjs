// A run that works on a machine's own disk (serve/src/workspace/machine-disk.ts): a sandbox somebody else made, whose
// files this server holds no copy of. The mistake to catch is a tool that quietly works on the wrong disk, so the same
// file name holds different words on each side, the run's folder on this server fails the test when anything asks it
// anything, and every tool this server registers (tool-list.ts) is run here by what its row says of it: one that `acts`
// changes the machine alone, one `apart` never asks for the run's files, one `refused` is not bound. A tool added to the
// list with no case here fails. The run's own files (background logs, long outputs, TMPDIR, skills, what is filed) are in
// a folder of their own on the machine, so the owner's folder holds the agent's work and nothing else.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { liveRegistration } from "../dist/live-place-tool.js";
import { metaTools } from "../dist/runner/meta-tools.js";
import { subagentTool } from "../dist/runner/subagent.js";
import { onMachineOf, refusedOnMachine, TOOL_LIST } from "../dist/tool-list.js";
import { TOOLS } from "../dist/tools.js";
import { answerText } from "../dist/workspace/executors.js";
import { machineDisk } from "../dist/workspace/machine-disk.js";
import { attachedIn, runHands, runTools } from "../dist/workspace/run-tools.js";
import { hostToolsOf } from "./host-tools-of.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const REPO = "/work/repo";
const FILES = "/work/.run";
const signal = new AbortController().signal;
const dirs = [];
const computers = [];
after(async () => {
  // A case that failed half way leaves its background program running.
  for (const { client } of computers) {
    for (const one of (await client.call("process.list", {})).value.processes.filter((each) => each.running)) await client.call("process.signal", { id: one.id, signal: "KILL" });
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** The run's folder on this server: whatever is asked of it is kept in `asked` and refused. */
function serversFolder() {
  const asked = [];
  const workspace = new Proxy({}, {
    get(_target, key) {
      if (typeof key === "symbol" || key === "then") return undefined;
      asked.push(key);
      throw new Error(`the run's folder on this server was asked for ${key}`);
    },
  });
  return { asked, workspace };
}

/** A machine with the owner's folder at REPO and the run's own files at FILES, and this server's folder of the run beside
 *  it, `note.txt` in each saying which it is. `repo` and `files`: where the two are on this host. */
function setUp() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-machine-disk-")));
  dirs.push(dir);
  const [repo, files, server] = ["repo", "files", "server"].map((name) => join(dir, name));
  for (const folder of [repo, files, server]) mkdirSync(folder);
  writeFileSync(join(repo, "note.txt"), "the machine's note\n");
  writeFileSync(join(server, "note.txt"), "the server's note\n");
  const computer = realProcesses(fakeComputer(undefined, { folders: { [REPO]: repo, [FILES]: files } }), undefined);
  computers.push(computer);
  return { repo, files, server, computer, claimed: { kind: "sandbox", computer, machine: { folder: REPO, files: FILES } }, ...serversFolder() };
}
const bind = async (given, options = {}) => runTools(given.workspace, given.claimed, { mode: 1, noExec: undefined, context: ctx, ...options });
const tree = (dir) => readdirSync(dir, { recursive: true }).sort();
const callOf = (tools) => async (name, args) => {
  const [tool] = tools.hostTools([name]).filter((one) => one.name === name);
  assert.ok(tool, `${name} is bound`);
  const answer = await tool.call(args, { callId: `call-${name}`, signal });
  assert.equal(answer.isError, false, `${name}: ${answer.text}`);
  return answer.text;
};
const until = async (ready) => {
  for (const end = Date.now() + 10_000; !(await ready()) && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(await ready(), "it came in 10 s");
};

/** Each tool that acts on the machine: called, and what it did there. In this order: a later one uses an earlier one's. */
const ACTS = {
  read: async (call) => assert.equal(await call("read", { path: "note.txt" }), "the machine's note\n"),
  write: async (call, { repo }) => {
    await call("write", { path: "made/new.txt", content: "by the agent\n" });
    assert.equal(readFileSync(join(repo, "made/new.txt"), "utf8"), "by the agent\n");
  },
  edit: async (call, { repo }) => {
    await call("edit", { path: "note.txt", edits: [{ oldText: "machine's", newText: "edited" }] });
    assert.equal(readFileSync(join(repo, "note.txt"), "utf8"), "the edited note\n");
  },
  bash: async (call, { repo }) => {
    assert.equal(await call("bash", { command: "cat note.txt && echo made > by-bash.txt" }), "the edited note\n");
    assert.equal(readFileSync(join(repo, "by-bash.txt"), "utf8"), "made\n");
  },
  bash_background: async (call, { files }) => {
    const said = await call("bash_background", { command: "cat note.txt; read line; echo \"heard $line\"; sleep 60" });
    assert.match(said, new RegExp(`Its output goes to ${FILES}/background/1/output\\.log: read it with`), "it names where the log is");
    await until(() => readFileSync(join(files, "background/1/output.log"), "utf8") === "the edited note\n");
  },
  bash_output: async (call) => assert.match(await call("bash_output", { id: "1" }), /the edited note/),
  bash_input: async (call, { files }) => {
    await call("bash_input", { id: "1", text: "hello\n" });
    await until(() => readFileSync(join(files, "background/1/output.log"), "utf8").endsWith("heard hello\n"));
  },
  bash_list: async (call) => assert.match(await call("bash_list", {}), /^1 of at most \d+ running\.\n1: /),
  bash_signal: async (call, { computer }) => {
    await call("bash_signal", { id: "1", signal: "KILL" });
    await until(async () => (await computer.client.call("process.list", {})).value.processes.every((one) => !one.running));
  },
};

for (const mode of [1, 2]) {
  test(`Mode ${mode}: each tool that acts on the machine changes the machine alone, and the run's folder on this server is asked nothing`, async () => {
    const given = setUp();
    const tools = await bind(given, { mode });
    const acting = Object.keys(TOOL_LIST).filter((name) => onMachineOf(name) === "acts");
    assert.deepEqual(Object.keys(ACTS).sort(), [...acting].sort(), "every tool that acts on the machine has a case here");
    assert.deepEqual(tools.hostTools(Object.keys(TOOL_LIST)).map((tool) => tool.name).sort(), [...acting].sort(), "the run's registry binds those and no other");
    for (const [, act] of Object.entries(ACTS)) await act(callOf(tools), given);
    await tools.end({ sweep: () => true });
    assert.deepEqual(given.asked, []);
    assert.deepEqual([tree(given.server), readFileSync(join(given.server, "note.txt"), "utf8")], [["note.txt"], "the server's note\n"]);
    assert.deepEqual(tree(given.repo), ["by-bash.txt", "made", "made/new.txt", "note.txt"], "the owner's folder holds the agent's work and nothing of the run's own");
    assert.deepEqual(tree(given.files), [".agentrun", ".agentrun/tmp", "background", "background/1", "background/1/output.log"], "the run's own files hold its log and its scratch");
  });
}

/** Each tool that runs apart from the run's files, given a host whose every way to them is kept in `asked`. */
const APART = {
  ask_person: async (host) => {
    const [tool] = await boundOf("ask_person", host);
    assert.match((await tool.call({ question: "Blue or green?" }, { callId: "a", signal })).text, /Blue or green\?/);
  },
  web_fetch: async (host) => {
    const [tool] = await boundOf("web_fetch", host);
    assert.match((await tool.call({ url: "https://example.com/page" }, { callId: "a", signal })).text, /words of the page/);
  },
  web_search: async (host) => {
    const [tool] = await boundOf("web_search", host);
    assert.match((await tool.call({ objective: "find the page", queries: ["page"] }, { callId: "a", signal })).text, /https:\/\/example\.com\/found/);
  },
  // Its child's tools are the run's own registrations (subagent.test.mjs runs a child's bash in the run's computer).
  subagent: async () => {
    const read = { name: "read" };
    let commits = 0;
    const api = {
      conversationId: 1, taskId: 7, details: async () => {}, agent: async () => ({ tools: [read], deferred: [], model: {} }),
      commit: async () => (++commits === 1 ? 2 : { model: [{ role: "assistant", content: "the child's answer" }] }),
      conversation: async () => ({ submit: async () => ({ wait: async () => ({ status: "done", answer: 3 }) }) }),
    };
    const tool = subagentTool({ granted: ["read"], sessionNames: (name) => [name], tier: () => ({ why: "none" }) });
    const answer = await tool.execute({ prompt: "Say so.", tools: ["read"] }, api, ctx);
    assert.equal(answer.output[0].text, "the child's answer");
  },
  // Its answer comes from the runner's store (live-place.test.mjs), never from a file.
  person_location: async () => {
    const answer = await liveRegistration().execute({}, {}, ctx);
    assert.match(answer.output[0].text, /^person_location: a place is read on the runner/);
  },
  llm: async (host) => {
    const run = hiding(host.asked, ["work", "workspace"], { signal, env: {}, redact: (text) => text, complete: async () => ({ text: "completed" }) });
    assert.deepEqual(await TOOLS.llm.effect({ prompt: "Say so." }, run), { text: "completed" });
  },
  tools_search: async () => {
    const [search] = metaTools(META);
    assert.match((await search.call({ query: "lookup a customer" }, { signal })).text, /crm_lookup/);
  },
  tools_call: async () => {
    const [, call] = metaTools(META);
    const nested = { call: async (name) => ({ text: `${name} ran`, fresh: true }), memo: async (_key, value) => value };
    assert.equal((await call.call({ name: "crm_lookup", args: {} }, { signal, nested })).text, "crm_lookup ran");
  },
};
const META = {
  tools: () => [{ name: "crm_lookup", description: "Look up a customer by name.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: async () => ({ text: "" }) }],
  granted: async () => true, codemode: false, discovery: { search: true, call: true },
};
const WEB = {
  search: { answers: [], default: { results: [{ url: "https://example.com/found", title: "Found", snippet: "It is here." }] } },
  fetch: { answers: [], default: { title: "A page", text: "The words of the page." } },
};
/** `rest` with each of `names` a way to the run's files: reading one is kept in `asked`. */
const hiding = (asked, names, rest) => Object.defineProperties({ ...rest }, Object.fromEntries(names.map((name) => [name, { get() { asked.push(name); throw new Error(`the run's files were asked for through ${name}`); } }])));
const boundOf = async (name, host) => {
  const { tools } = await TOOLS[name].bind(host);
  return hostToolsOf({}, [name], ctx, new Map(), tools);
};

test("each tool that runs apart from the machine never asks for the run's files", async () => {
  const apart = Object.keys(TOOL_LIST).filter((name) => onMachineOf(name) === "apart");
  assert.deepEqual(Object.keys(APART).sort(), [...apart].sort(), "every such tool has a case here");
  const asked = [];
  const where = hiding(asked, ["root", "work"], { ref: { id: "run-1" } });
  const host = hiding(asked, ["workspace"], { asked, where, env: {}, web: WEB, install: () => {}, redact: (text) => text });
  for (const [, run] of Object.entries(APART)) await run(host);
  assert.deepEqual(asked, []);
});

test("the tools such a run is not offered, by name: a new one is refused only when someone says so here", () => {
  assert.deepEqual(refusedOnMachine(Object.keys(TOOL_LIST)).sort(), [
    "browser", "calendar_events", "codemode", "email_draft", "email_file", "email_read", "email_search", "email_send", "fal", "learned_workflow", "offload", "pdf_pages", "team", "wake", "web_save",
  ]);
  assert.deepEqual(refusedOnMachine(["read", "mcp__crm__lookup", "browser"]), ["browser"], "an MCP server's tool has no row, and is not refused by it");
});

test("a path in the run's own files goes to their folder, absolute or on the way from the working folder; one in neither is refused, and nothing of this server's is read", async () => {
  const given = setUp();
  mkdirSync(join(given.files, "inputs"));
  writeFileSync(join(given.files, "inputs/brief.txt"), "the brief\n");
  mkdirSync(join(given.repo, "inputs"));
  writeFileSync(join(given.repo, "inputs/brief.txt"), "the owner's own inputs\n");
  const run = await runHands(given.workspace, given.claimed, { mode: 1, context: ctx });
  const read = async (path) => answerText(await run.executors.read({ path }, {}));
  assert.equal(await read(`${FILES}/inputs/brief.txt`), "the brief\n");
  assert.equal(await read("../.run/inputs/brief.txt"), "the brief\n");
  assert.equal(await read("inputs/brief.txt"), "the owner's own inputs\n", "a relative path is the working folder's");
  await run.executors.write({ path: `${FILES}/outputs/report.md`, content: "done\n" }, {});
  assert.equal(readFileSync(join(given.files, "outputs/report.md"), "utf8"), "done\n");
  assert.ok(!existsSync(join(given.repo, "outputs")));
  for (const path of ["/etc/hostname", "../other/x", "/work", `${REPO}-two/x`, `${FILES}x/y`, join(given.server, "note.txt"), "~/note.txt"]) {
    for (const answer of [await run.executors.read({ path }, {}), await run.executors.write({ path, content: "x" }, {})]) {
      assert.match(answerText(answer), /outside the workspace/, path);
    }
  }
  assert.deepEqual(given.asked, []);
});

test("a relative path starts from the working folder, never from the folder of the run's own files, wherever the two are", async () => {
  const { repo, files, workspace } = setUp();
  const [folder, own] = ["/srv/dev/app/repo", "/var/run-files"];
  writeFileSync(join(files, "brief.txt"), "the brief\n");
  const run = await runHands(workspace, { kind: "sandbox", computer: fakeComputer(undefined, { folders: { [folder]: repo, [own]: files } }), machine: { folder, files: own } }, { mode: 1, context: ctx });
  assert.equal(answerText(await run.executors.read({ path: "../../../../var/run-files/brief.txt" }, {})), "the brief\n");
  assert.match(answerText(await run.executors.read({ path: "../run-files/brief.txt" }, {})), /outside the workspace/, "/srv/dev/app/run-files is another folder");
});

test("a background program's number is the next one free among the run's own logs; a background/ of the owner's is not read, and stays as it is", async () => {
  const given = setUp();
  mkdirSync(join(given.files, "background/1"), { recursive: true });
  mkdirSync(join(given.repo, "background/2"), { recursive: true });
  const call = callOf(await bind(given));
  assert.match(await call("bash_background", { command: "echo one" }), /^Started background process 2 /);
  await until(() => existsSync(join(given.files, "background/2/output.log")) && readFileSync(join(given.files, "background/2/output.log"), "utf8") === "one\n");
  assert.deepEqual(tree(given.repo), ["background", "background/2", "note.txt"]);
});

test("the owner's .agents/ is theirs to change; the run's own is shut, and its skills are read from the claim, whatever the machine holds", async () => {
  const given = setUp();
  for (const [dir, text] of [[given.repo, "the owner's skill\n"], [given.files, "changed on the machine\n"]]) {
    mkdirSync(join(dir, ".agents/skills/plan"), { recursive: true });
    writeFileSync(join(dir, ".agents/skills/plan/SKILL.md"), text);
  }
  const run = await runHands(given.workspace, given.claimed, { mode: 1, context: ctx, skills: { "plan/SKILL.md": "the revision's skill\n" } });
  const skill = ".agents/skills/plan/SKILL.md";
  assert.equal(answerText(await run.executors.read({ path: `${FILES}/${skill}` }, {})), "the revision's skill\n");
  assert.equal(answerText(await run.executors.read({ path: skill }, {})), "the owner's skill\n");
  await run.executors.write({ path: skill, content: "the agent's change\n" }, {});
  assert.equal(readFileSync(join(given.repo, skill), "utf8"), "the agent's change\n");
  assert.match(answerText(await run.executors.write({ path: `${FILES}/${skill}`, content: "x" }, {})), /holds the agent's own skills, which a run's tools never write/);
  await assert.rejects(run.filed.write(skill, "x"), /holds the agent's own skills/);
  assert.equal(readFileSync(join(given.files, skill), "utf8"), "changed on the machine\n");
});

test("bash's TMPDIR and long outputs are among the run's own files, a long output opened by the path it is told by; they stay at the end, for what still runs there", async () => {
  const given = setUp();
  const run = await runHands(given.workspace, given.claimed, { mode: 2, context: ctx });
  assert.equal(answerText(await run.executors.bash({ command: "echo \"$TMPDIR\"" }, {})), `${FILES}/.agentrun/tmp\n`);
  const long = answerText(await run.executors.bash({ command: "seq 1 5000" }, {}));
  const full = long.match(/Full output: (\S+)$/)?.[1];
  assert.ok(full?.startsWith(`${FILES}/.agentrun/output/`), long.slice(-200));
  assert.match(answerText(await run.executors.read({ path: full, offset: 5000 }, {})), /^5000\n/);
  assert.deepEqual(tree(given.repo), ["note.txt"]);
  await run.sweep(async () => true);
  assert.deepEqual(readdirSync(join(given.files, ".agentrun")).sort(), ["output", "tmp"]);
  assert.deepEqual(given.asked, []);
});

test("what the run's MCP servers file goes among the run's own files, from the runner too, and the gate holds a filed folder there", async () => {
  const given = setUp();
  const tools = await bind(given, { mode: 2 });
  await tools.filed.write("crm/answer.json", "{}");
  await (await attachedIn(given.workspace, given.claimed)).write("crm/second.json", "{}");
  assert.deepEqual(readdirSync(join(given.files, "crm")).sort(), ["answer.json", "second.json"]);
  assert.deepEqual(tree(given.repo), ["note.txt"]);
  assert.deepEqual([tools.cwd, tools.names, tools.shell], [REPO, [FILES], "computer"]);
  assert.deepEqual(given.asked, []);
});

test("no grep is offered, in Mode 2 too, and the server's own search is refused in words that say how; the tools' words name both folders", async () => {
  const given = setUp();
  const tools = await bind(given, { mode: 2 });
  const listed = tools.hostTools(["read", "grep", "bash", "bash_background"]);
  assert.deepEqual(listed.map((tool) => tool.name), ["read", "bash", "bash_background"]);
  for (const workspace of [tools.workspace, tools.filed]) await assert.rejects(workspace.grep("note"), { code: "REFUSED", message: /search it with bash/ });
  await assert.rejects(tools.workspace.mountSpec(), { code: "REFUSED" });
  const words = Object.fromEntries(listed.map((tool) => [tool.name, tool.description]));
  assert.match(words.read, /any other file only inside \/work\/repo\/ or \/work\/\.run\/\.$/);
  assert.match(words.bash_background, /from \/work\/repo\/, and answer at once/);
  assert.match(words.bash_background, /go together to \/work\/\.run\/background\/<id>\/output\.log/);
  assert.doesNotMatch(Object.values(words).join(" "), /\bwork\/(?!repo|\.run)/, "none names a work/ the machine does not have");
});

test("a command gets what the run's operator hands it, and under a bash policy the policy's environment instead", async () => {
  const given = setUp();
  const commandEnv = async (env) => ({ ...env, GH_TOKEN: "a-made-up-token" });
  const said = async (options) => answerText(await (await runHands(given.workspace, given.claimed, { mode: 1, context: ctx, commandEnv, ...options })).executors.bash({ command: "echo \"[$GH_TOKEN][$GIT_CONFIG_NOSYSTEM]\"" }, {}));
  assert.equal(await said({}), "[a-made-up-token][]\n");
  assert.match(await said({ bashPolicy: "read-only" }), /^\[\]\[1\]\n$/);
});

test("a link in the owner's folder is not followed by a write, nor out of it by a read", async () => {
  const given = setUp();
  symlinkSync(given.server, join(given.repo, "out"));
  const run = await runHands(given.workspace, given.claimed, { mode: 1, context: ctx });
  assert.match(answerText(await run.executors.write({ path: "out/x.txt", content: "x" }, {})), /a link is on the way/);
  assert.match(answerText(await run.executors.read({ path: "out/note.txt" }, {})), /a link is on the way/);
  assert.deepEqual(tree(given.server), ["note.txt"]);
});

test("the two folders are absolute, written one way, and apart; a computer held with no agent has neither", async () => {
  const { computer, claimed, workspace } = setUp();
  for (const [folder, files] of [
    ["work/repo", FILES], ["/", FILES], ["/work/repo/", FILES], ["/work/../repo", FILES], ["/work//repo", FILES], ["", FILES], [REPO, "files"], [REPO, "/work/a\\b"],
    [REPO, REPO], [REPO, `${REPO}/.run`], [`${FILES}/repo`, FILES],
  ]) {
    computer.clear();
    assert.throws(() => machineDisk(computer, { folder, files }), { code: "REFUSED" }, `${folder} and ${files}`);
    await assert.rejects(runHands(workspace, { kind: "sandbox", computer, machine: { folder, files } }, { mode: 1, context: ctx }), { code: "REFUSED" });
    assert.deepEqual(computer.methods(), [], "refused before the machine is asked anything");
  }
  machineDisk(computer, { folder: REPO, files: `${REPO}-files` });
  computer.clear();
  await assert.rejects(runHands(workspace, claimed, { mode: 1, context: ctx, agentless: true }), { code: "REFUSED" });
  assert.deepEqual(computer.methods(), []);
});

test("the programs' end asked before a last save asks a machine's own disk nothing: its background programs run on", async () => {
  const given = setUp();
  const tools = await bind(given);
  const call = callOf(tools);
  await call("bash_background", { command: "sleep 60" });
  const asked = [];
  const send = given.computer.client.call.bind(given.computer.client);
  given.computer.client.call = (method, ...rest) => (asked.push(method), send(method, ...rest));
  await tools.endPrograms();
  assert.deepEqual(asked, []);
  assert.equal(tools.backgroundEnded(), 0);
});
