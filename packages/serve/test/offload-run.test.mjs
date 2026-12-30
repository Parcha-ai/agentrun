// One command on the run's second computer (workspace/offload-run.ts), and the tool that asks for it (offload-tool.ts):
// what is copied and what stays behind, the command's results, and who may use it. Both computers are folders of this
// machine with real programs; none is rented, and no key or network is used.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";
import { queued, storeOn } from "./store-helpers.mjs";

const { offloadAsk, offloadRun, secretName } = await import("../dist/workspace/offload-run.js");
const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const { heldFor } = await import("../dist/runner/run-child-host.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { childDeps } = await import("../dist/runner/run-child-deps.js");
const { withinCarried } = await import("../dist/paid-calls.js");
const { OFFLOAD_DESCRIPTION } = await import("../dist/offload-names.js");
const { bindOffload, offloadRegistration } = await import("../dist/offload-tool.js");
const { setHeld } = await import("../dist/runner/held.js");
const { toolsView } = await import("../dist/tools.js");
const { saveToolSettings } = await import("../dist/tool-plane.js");
const { heldRoute } = await import("../dist/computer-held-routes.js");

const HELD = "held-value-0123456789abcdef";
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
const put = (dir, files) => {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
};

/** A computer whose disk is `dir`, every program real, its TMPDIR there. */
function machine(dir, more) {
  const computer = fakeComputer(dir, { folders: { [dir]: dir, "/work": join(dir, "work") }, exec: ({ argv, cwd = dir }) => {
    const ran = spawnSync(argv[0], argv.slice(1), { cwd, env: { PATH: process.env.PATH, TMPDIR: join(dir, "tmp") }, maxBuffer: 64 * 1024 * 1024 });
    return { exitCode: ran.status, stdout: ran.stdout, stderr: ran.stderr, timedOut: false, truncated: false };
  } });
  mkdirSync(join(dir, "tmp"), { recursive: true });
  realProcesses(computer, dir, more);
  // A program's output is on its own stream beside its log, as computerd keeps it.
  const read = computer.overrides["process.read"];
  computer.overrides["process.read"] = (params) => read({ ...params, stream: params.stream === "stdout" ? "log" : params.stream });
  return computer;
}

/** Lets a program's output through only a while after its exit (realProcesses' `late`). */
const afterExit = { late: (child) => new Promise((resolve) => child.once("exit", () => setTimeout(resolve, 300))) };

/** The run's folder with one repository in it, its own computer and a second one to take. */
function world(t, files = { "a.txt": "a\n" }, more) {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "offload-run-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "own", "work");
  const far = join(base, "second");
  mkdirSync(root, { recursive: true });
  mkdirSync(far);
  const own = machine(join(base, "own"));
  const second = machine(far, more);
  git(root, "init", "-q", "-b", "main");
  put(root, files);
  git(root, "add", "-A", "-f");
  git(root, "commit", "-qm", "first");
  const gone = new AbortController();
  const state = { sizes: [], letGo: 0, gone, refuse: undefined };
  const computers = {
    take: async (size, _signal, check) => (state.sizes.push(size), (state.check = check), state.refuse ? { ok: false, words: state.refuse } : { ok: true, computer: { client: second.client, gone: gone.signal } }),
    letGo: async () => ((state.letGo += 1), true),
  };
  const run = (ask, more = {}) => offloadRun({ own: own.client, root, second: computers, redact: heldRedactor(secretRedactor([HELD])), there: join(far, "work", "repo"), ...more }, { size: 4, files: [], ...ask });
  return { base, root, own, second, state, computers, run, copy: join(far, "work", "repo"), tmp: join(base, "own", "tmp") };
}

test("the copy has the tracked and the new files and git's history; settings, secrets, held values and links out stay behind, each named, never the value", async (t) => {
  const one = world(t, { "a.txt": "a\n", "src/b.sh": "echo b\n", "went.txt": "x", ".env.local": "KEY=1", "certs/site.pem": "x", "home/id_rsa": "x", ".npmrc": "x", ".netrc": "x", "notes.txt": `${"x".repeat(700_000)}${HELD}`, ".gitignore": "node_modules\n" });
  chmodSync(join(one.root, "src/b.sh"), 0o755);
  put(one.root, { "new.txt": "new\n", "a.txt": "changed\n", "node_modules/m/index.js": "x", ".git/hooks/pre-commit": "#!/bin/sh\n" });
  rmSync(join(one.root, "went.txt"));
  git(one.root, "config", "remote.origin.url", ["https://user", "a-key@example.com/repo.git"].join(":"));
  git(one.root, "config", "credential.helper", "store");
  symlinkSync("src/b.sh", join(one.root, "near"));
  symlinkSync("../../../etc/passwd", join(one.root, "out"));
  symlinkSync("/etc/passwd", join(one.root, "root"));
  // What git lists under a folder that is now a link is read through the link.
  put(one.root, { "docs/x.txt": "x" });
  git(one.root, "add", "docs/x.txt");
  rmSync(join(one.root, "docs"), { recursive: true });
  put(one.base, { "own/else/x.txt": "of another folder" });
  symlinkSync("../else", join(one.root, "docs"));

  const said = await one.run({ command: "git status --short a.txt new.txt; git log --oneline | wc -l; ./near", size: 16 });
  assert.equal(said.isError, undefined, said.text);
  assert.deepEqual(one.state.sizes, [16]);
  assert.match(said.text, /^Exit code 0 after \d+ s\./);
  assert.match(said.text, /M a\.txt\n\?\? new\.txt\n\s*1\nb$/, "git's history is there, the changes too, and the program kept its mode");
  assert.deepEqual(readdirSync(one.copy).sort(), [".git", ".gitignore", "a.txt", "home", "near", "new.txt", "src"].filter((name) => name !== "home"));
  assert.equal(readFileSync(join(one.copy, "a.txt"), "utf8"), "changed\n");
  const settings = readFileSync(join(one.copy, ".git/config"), "utf8");
  assert.doesNotMatch(settings, /remote|credential|a-key/);
  assert.equal(existsSync(join(one.copy, ".git/hooks")), false);
  assert.match(said.text, /it may hold a secret: .*\.env\.local/);
  for (const name of ["certs/site.pem", "home/id_rsa", ".npmrc", ".netrc"]) assert.ok(said.text.includes(name), name);
  assert.match(said.text, /it holds a value this server keeps secret: notes\.txt/);
  assert.match(said.text, /leads out of the repository: .*out/);
  assert.match(said.text, /reached through a link: docs\/x\.txt/);
  assert.equal(said.text.includes(HELD), false);
  assert.equal(JSON.stringify(one.second.calls).includes("a-key"), false, "no byte of the settings was sent");
  assert.deepEqual(readdirSync(one.tmp), [], "nothing is left on the run's own computer");
  assert.equal(one.state.letGo, 1);
});

test("the whole log and the files asked for come back into offload/ as plain files, nothing executable, no link; the folder is kept out of the next copy", async (t) => {
  const one = world(t);
  const command = "seq 1 9000; mkdir -p out/deep; echo r > out/deep/report.xml; chmod 755 out/deep/report.xml; ln -s /etc/passwd out/link; mkdir -p out/.git; echo x > out/.git/config; exit 3";
  const said = await one.run({ command, files: ["out", "none.txt"] });
  assert.equal(said.isError, true, "a command that failed is an error result, with all it left");
  assert.match(said.text, /^Exit code 3 after/);
  assert.match(said.text, /The end of its output:\n[\s\S]*\n9000$/);
  assert.match(readFileSync(join(one.root, "offload/1/log.txt"), "utf8"), /(?:^|\n)1\n2\n[\s\S]*\n9000\n$/);
  const report = join(one.root, "offload/1/files/out/deep/report.xml");
  assert.equal(readFileSync(report, "utf8"), "r\n");
  assert.equal(lstatSync(report).mode & 0o111, 0);
  assert.deepEqual(readdirSync(join(one.root, "offload/1/files/out")), ["deep"]);
  assert.match(said.text, /only plain files are: .*out\/link/);
  assert.match(said.text, /Not there: none\.txt/);
  const again = await one.run({ command: "ls -A" });
  assert.match(again.text, /Log: offload\/2\/log\.txt/);
  assert.equal(existsSync(join(one.copy, "offload")), false);
});

test("past a limit: refused in words before anything is rented; a history that doesn't fit stays behind and is said; too much to bring back brings none", async (t) => {
  const one = world(t, { "a.txt": "a", "b.txt": "b", "c.txt": "c" });
  for (const [limits, words] of [[{ files: 2 }, /more than 2 files/], [{ bytes: 2048 }, /more than 0 MB/]]) {
    const said = await one.run({ command: "true" }, { limits });
    assert.equal(said.isError, true);
    assert.match(said.text, words);
  }
  assert.deepEqual(one.state.sizes, [], "nothing was rented for them");
  assert.deepEqual(readdirSync(one.tmp), []);
  const without = await one.run({ command: "ls -A" }, { limits: { files: 4 } });
  assert.match(without.text, /Git's history was too large/);
  assert.match(without.text, /a\.txt\nb\.txt\nc\.txt$/);
  const back = await one.run({ command: "head -c 400000 /dev/zero > big", files: ["big"] }, { limits: { back: 200_000 } });
  assert.match(back.text, /so none was brought back/);
  assert.equal(existsSync(join(one.root, "offload/2/files")), false);
});

test("offload/ itself a link is refused, before anything is rented and again when the results come", async (t) => {
  const one = world(t);
  const other = join(one.base, "own", "other");
  mkdirSync(other);
  symlinkSync(other, join(one.root, "offload"));
  const said = await one.run({ command: "true" });
  assert.match(said.text, /offload in your folder is not a folder/);
  assert.deepEqual(one.state.sizes, []);
  rmSync(join(one.root, "offload"));
  const late = await one.run({ command: `ln -s ${other} ${join(one.root, "offload")}` });
  assert.match(late.text, /^The command ended \(exit code 0\), but its results were lost: .*It was not run again/);
  assert.deepEqual(readdirSync(other), []);
});

test("a computer lost under the command is said to be lost with why, and the command is never started again", async (t) => {
  for (const [lose, why] of [
    [(one) => (one.second.overrides["process.wait"] = { result: { ok: false, error: { code: "unreachable", message: "the connection closed" } } }) && (one.second.client.call = ((call) => async (method, params) => method === "process.wait" ? { ok: false, error: { code: "unreachable", message: "the connection closed" } } : call(method, params))(one.second.client.call)), /the connection closed/],
    [(one) => setTimeout(() => one.state.gone.abort(new Error("the run's spend cap has no room for more of its time")), 300), /the run's spend cap has no room/],
  ]) {
    const one = world(t);
    const wait = one.second.overrides["process.wait"];
    one.second.overrides["process.wait"] = async (params) => {
      const ended = await wait({ ...params, timeoutMs: 200 });
      if (one.state.gone.signal.aborted) throw new Error("gone");
      return ended;
    };
    lose(one);
    const said = await one.run({ command: "sleep 30" });
    assert.equal(said.isError, true);
    assert.match(said.text, /^The second computer was lost before the command ended: /);
    assert.match(said.text, why);
    assert.match(said.text, /it was not run again/);
    assert.equal(one.second.methods().filter((method) => method === "process.start").length, 1);
    assert.equal(one.state.letGo, 1);
  }
});

test("a command past the computer's life is stopped with its log kept; no computer to have, a stop and a folder that is no repository are each said", async (t) => {
  const one = world(t);
  const slow = await one.run({ command: "echo begun; sleep 30" }, { limits: { runMs: 1500 } });
  assert.match(slow.text, /^Stopped after \d+ s: a second computer lives 60 minutes at most/);
  assert.match(slow.text, /begun$/);
  one.state.refuse = "This server's host says no.";
  assert.match((await one.run({ command: "true" })).text, /^This server's host says no/);
  one.state.refuse = undefined;
  const stopped = await one.run({ command: "true" }, { signal: AbortSignal.abort() });
  assert.match(stopped.text, /^Not run: the call was stopped/);
  // A repository whose top is above the run's folder is not the run's to copy.
  mkdirSync(join(one.root, "sub"));
  assert.match((await one.run({ command: "true" }, { root: join(one.root, "sub") })).text, /outside your folder/);
  rmSync(join(one.root, ".git"), { recursive: true });
  assert.match((await one.run({ command: "true" })).text, /only a git repository can be copied/);
});

test("a program whose exit comes before its last output is read: its end waits for that output, in the answer and in the log", async (t) => {
  const one = world(t, undefined, afterExit);
  const said = await one.run({ command: "echo the last words" });
  assert.match(said.text, /^Exit code 0 after \d+ s\./);
  assert.match(said.text, /\nthe last words$/);
  assert.match(readFileSync(join(one.root, "offload/1/log.txt"), "utf8"), /(?:^|\n)the last words\n$/);
});

test("a command stopped at its limit is read once its end is seen, its last output with it; with no end seen, the answer says that output may be missing", async (t) => {
  const missing = /The end of its output may be missing: the command was not seen to end within 3 s of its stop\./;
  const one = world(t, undefined, afterExit);
  const said = await one.run({ command: "echo the last words; sleep 30" }, { limits: { runMs: 700 } });
  assert.match(said.text, /^Stopped after \d+ s/);
  assert.doesNotMatch(said.text, /may be missing/);
  assert.match(said.text, /the last words$/);
  assert.match(readFileSync(join(one.root, "offload/1/log.txt"), "utf8"), /(?:^|\n)the last words\n$/);

  const unseen = world(t);
  const ended = unseen.second.overrides["process.wait"];
  unseen.second.overrides["process.wait"] = async ({ timeoutMs }) => (await new Promise((resolve) => setTimeout(resolve, timeoutMs)), { running: true, exitCode: null, signal: null });
  const unsure = await unseen.run({ command: "echo the last words; sleep 30" }, { limits: { runMs: 700, stoppedMs: 3000 } });
  assert.ok(Number(/^Stopped after (\d+) s/.exec(unsure.text)?.[1]) < 4, "the 3 s of waiting for its end are not the command's");
  assert.match(unsure.text, missing);
  assert.equal((await ended({ id: "p1", timeoutMs: 10_000 })).signal, "KILL");
});

test("the call's arguments: a size of the three, paths inside alone; the names that may hold a secret", () => {
  const words = (args) => offloadAsk({ command: "true", size: 8, ...args });
  assert.deepEqual(words({ folder: "./app/", files: ["out//a"] }), { command: "true", size: 8, folder: "app", files: ["out/a"] });
  for (const args of [{ size: 32 }, { size: "8" }, { command: " " }, { folder: "../x" }, { folder: "/etc" }, { files: ["../x"] }, { files: ["/etc/passwd"] }, { files: ["."] }, { files: "x" }, { files: Array(21).fill("a") }]) assert.equal(typeof words(args), "string", JSON.stringify(args));
  for (const name of [".env", "app/.env.test", "x.PEM", "id_ed25519", "a/.npmrc", ".netrc", ".aws/credentials", ".ssh/config", "tls.key"]) assert.equal(secretName(name), true, name);
  for (const name of ["env.ts", "src/keys.ts", "README.md", "idea.txt"]) assert.equal(secretName(name), false, name);
});

/** A runner's held side for a run granted the tool, its process's deps over a channel. */
async function served(t, one, { env = {}, tools = ["offload", "bash"], computer, body = {}, server, claimed = {} } = {}) {
  const { store } = await storeOn(t);
  if (server) await saveToolSettings(store, server);
  const own = computer === null ? undefined : computer ?? { kind: "sandbox", computer: { id: "own", client: one.own.client }, machine: { folder: one.root, files: `${one.root}-files` } };
  const deps = { store, sealKey: Buffer.alloc(32, 1), env, data: one.base, computerForClaim: async () => ({ computer: own, ...claimed, offload: one.computers, release: async () => {} }) };
  const reads = { claim: { runId: "run-own", epoch: 1 }, run: { agentId: "agent-own", revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Hello." } }, revision: { kind: "agentic", body: { tools, ...body } }, claimed: {} };
  const { held } = heldFor(deps, reads, heldRedactor(secretRedactor([HELD])), () => {});
  const [a, b] = duplexPair();
  const runner = new Channel(a, { within: withinCarried });
  const child = new Channel(b);
  t.after(() => (runner.close(), child.close()));
  runner.expose("held", (method, args) => held[method](...args));
  const ours = childDeps({ claim: reads.claim, data: one.base, signal: new AbortController().signal }, {}, {}, child.remote("held"), child);
  return { held, claim: () => ours.computerForClaim({}, {}, { hadComputer: async () => false }) };
}
const ON = { AGENTRUN_OFFLOAD: "1" };

test("off by default: with no switch or no grant, the tool is not offered and a call by name is refused", async (t) => {
  const one = world(t);
  assert.equal(toolsView({}).find((tool) => tool.name === "offload").available, false);
  assert.equal(toolsView(ON).find((tool) => tool.name === "offload").available, true);
  for (const more of [{}, { env: { AGENTRUN_OFFLOAD: "ws-1" } }, { env: ON, tools: ["bash"] }]) {
    const { held, claim } = await served(t, one, more);
    assert.equal("offload" in (await claim()), false, "nor does the run's process have a way to one");
    assert.equal(await held.offloadOffered(), false);
    setHeld(held);
    assert.deepEqual(await bindOffload({ env: ON, install: () => assert.fail("nothing to install") }), { tools: [], extensions: [] }, "a run's process with the switch in its own environment has no tool");
    await assert.rejects(async () => offloadRegistration().execute({ command: "true", size: 4 }, { callId: "call-2" }), /isn't available to this run/);
    setHeld(undefined);
    await assert.rejects(held.offloadCall({ command: "true", size: 4 }, "call-1"), /isn't available to this run/);
  }
  assert.deepEqual(one.state.sizes, []);
  assert.deepEqual(await bindOffload({ env: ON, install: () => assert.fail("nothing to install") }), { tools: [], extensions: [] }, "off a runner nothing is offered");
});

test("switched on: the runner does the whole call, its answer cut of held values, and the run's process never holds the second computers", async (t) => {
  const one = world(t);
  const { held, claim } = await served(t, one, { env: ON });
  const handed = await claim();
  assert.equal("offload" in handed, false, "the run's process is handed its own computer alone");
  assert.equal(await held.offloadOffered(), true);
  const text = (answer) => answer.output.map((block) => block.text).join("");
  const said = await held.offloadCall({ command: `echo ${HELD.slice(0, 10)}""${HELD.slice(10)}`, size: 8 }, "call-1");
  assert.match(text(said), /^Exit code 0/);
  assert.equal(text(said).includes(HELD), false);
  assert.equal(readFileSync(join(one.root, "offload/1/log.txt"), "utf8").includes(HELD), false);
  assert.deepEqual(one.state.sizes, [8]);
  assert.equal(typeof one.state.check?.ask, "function", "with the host's say to ask just before it is made");
  assert.match(text(await held.offloadCall({ command: "true", size: 5 }, "call-2")), /size is 4, 8, 16/);
  // In the run's process the tool is bound where its runner offers it, and its call goes there.
  setHeld(held);
  t.after(() => setHeld(undefined));
  const installed = [];
  const { tools } = await bindOffload({ env: {}, install: (extension) => installed.push(extension) });
  assert.deepEqual([tools.map((tool) => tool.name), tools[0].replay, installed.length], [["offload"], "unsafe", 1]);
  assert.match(text(await tools[0].execute({ command: "echo by the tool", size: 4 }, { callId: "call-3" })), /by the tool$/);
  const rows = [];
  const api = { callId: "call-4", conversationId: 1, commit: async (write) => write({ appendEntry: async (id, entry) => void rows.push([id, entry.kind, entry.data.summary]) }) };
  assert.match(text(await tools[0].execute({ command: "true", size: 16 }, api, {})), /^Exit code 0/);
  assert.deepEqual(rows, [
    [1, "agentrun.phase", "Waiting for a second computer of 16 processors to start…"],
    [1, "agentrun.phase", "The second computer is there. Copying the repository to it…"],
    [1, "agentrun.phase", "Waiting for the command on the second computer to end…"],
  ], "the run says what it waits for");
  const none = await served(t, one, { env: ON, computer: null });
  await none.claim();
  assert.match(text(await none.held.offloadCall({ command: "true", size: 4 }, "call-1")), /no computer with a folder/);
});

const said = (answer) => answer.output.map((block) => block.text).join("");
for (const [what, more] of [
  ["a run not given bash", { tools: ["offload"] }],
  ["bash denied by the agent", { body: { toolSettings: { bash: { permission: "deny" } } } }],
  ["bash denied by the server", { server: { bash: { permission: "deny" } } }],
  ["bash that asks", { body: { toolSettings: { bash: { permission: "ask" } } } }],
  ["bash that asks by the server's settings", { server: { bash: { permission: "ask" } } }],
  ["bash with a rule on its commands", { body: { toolSettings: { bash: { policy: "read-only" } } } }],
]) test(`${what}: a second computer is refused in words, nothing read and none made`, async (t) => {
  const one = world(t);
  let calls = 0;
  const call = one.own.client.call;
  one.own.client.call = (...args) => ((calls += 1), call.apply(one.own.client, args));
  const { held, claim } = await served(t, one, { env: ON, ...more });
  await claim();
  const answer = await held.offloadCall({ command: "true", size: 4 }, "call-1");
  assert.match(said(answer), /needs bash allowed for this run with no approval and no rule on its commands\. Nothing was copied/);
  assert.deepEqual([answer.isError, calls, one.state.sizes], [true, 0, []]);
});

test("a run on a person's own paired computer is refused in words, nothing read and none made; the agent's own computer, kept as that one is, is not", async (t) => {
  const one = world(t);
  let calls = 0;
  const call = one.own.client.call;
  one.own.client.call = (...args) => ((calls += 1), call.apply(one.own.client, args));
  const theirs = await served(t, one, { env: ON, claimed: { paired: true, outlives: true } });
  await theirs.claim();
  assert.match(said(await theirs.held.offloadCall({ command: "true", size: 4 }, "call-1")), /a person's own computer, and nothing of it is copied/);
  assert.deepEqual([calls, one.state.sizes], [0, []]);
  const agents = await served(t, one, { env: ON, claimed: { outlives: true } });
  await agents.claim();
  assert.match(said(await agents.held.offloadCall({ command: "true", size: 4 }, "call-1")), /^Exit code 0/);
});

test("the tool's own words and the README say git's history goes along", () => {
  for (const text of [OFFLOAD_DESCRIPTION, readFileSync(new URL("../README.md", import.meta.url), "utf8")]) assert.match(text, /git's history goes along, with whatever was ever committed/i);
});

test("the computer routes reach no second computer: they take no computer's id, and one named in a run's place is no run", async (t) => {
  const { store } = await storeOn(t);
  await queued(store, "run-1");
  await store.computerIntervals.opened({ runId: "run-1", provider: "modal", providerId: "sb-second", kind: "offload", cpus: 4, memoryMb: 16384, gpuType: null, gpuCount: null, diskGb: null, startedAt: Date.now() });
  const route = (name, id, body) => heldRoute(name, id, body, store, { pollMs: 10, takeMs: 50 }).then(() => assert.fail("it answered"), (error) => error);
  for (const field of ["computer", "id", "provider_id"]) assert.deepEqual((await route("callRunComputer", "run-1", { method: "ping", [field]: "sb-second" })).extra?.fields?.map((one) => [one.field, one.reason]), [[field, "not_allowed"]]);
  assert.equal((await route("callRunComputer", "sb-second", { method: "ping" })).status, 404);
  assert.equal((await route("releaseRunComputer", "sb-second", {})).status, 404);
  assert.equal((await route("releaseRunComputer", "run-1", {})).status, 404, "nor does the run's own route let it go");
});
