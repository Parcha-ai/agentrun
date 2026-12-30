// A whole run on a machine somebody else made (serve/src/workspace/existing-for-claim.ts, machine-disk.ts): the server,
// a runner beside it and the agent's own loop, its model a script (fixtures/faux-turn-calls.mjs) and the machine a stand-in
// whose commands run for real (existing-machine.mjs), so a path the agent was told is one its shell opens. Each run's start
// names the machine (RunCreate `computer`); who may, and what a start may not ask beside it: existing-computer-start.test.mjs.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { API_KEY, ID, machineOf } from "./existing-machine.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { agent, follow, serve, startInProcessRunner, withEnv } from "./support.mjs";

const { computerDepsFrom } = await import("../dist/workspace/computer-deps.js");
const { mintSecret } = await import("../dist/standard-webhooks.js");
const { uuidv7 } = await import("../dist/ids.js");
const { EXISTING_COMPUTER_FLOOR } = await import("../dist/runner/presence.js");
const { existingComputerKey } = await import("../dist/workspace/existing-computer.js");
const { machineFilesOf } = await import("../dist/workspace/existing-for-claim.js");

const CALLS = fileURLToPath(new URL("./fixtures/faux-turn-calls.mjs", import.meta.url));
const until = async (ready, what) => {
  for (const end = Date.now() + 20_000; !(await ready()) && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(await ready(), what);
};

/** Archil's disks and its control plane in each region, which takes that region's account key alone. New agents' disks are
 *  in `region`; the server's own region is one with no sandboxes. */
function archilDisks(region) {
  const keys = { "gcp-us-central1": "the-servers-key", "aws-us-east-1": "the-east-key" };
  const controls = Object.fromEntries(Object.keys(keys).map((at) => [at, archilControlFetch({ region: at, strict: true })]));
  const disks = new Map();
  // Each region's fake counts its disks from one, so an id is one region's only.
  const makeDisk = ({ disk: id, region: at }) => {
    assert.ok(controls[at].disks.has(id), `${id} was opened in ${at}, where it is not`);
    const key = `${at}/${id}`;
    if (!disks.has(key)) disks.set(key, Object.assign(new FakeArchilDisk(), { id, noExec: at === "gcp-us-central1" }));
    return disks.get(key);
  };
  const fetch = async (input, init) => {
    const { host } = new URL(input instanceof Request ? input.url : input);
    const at = Object.keys(keys).find((one) => host.includes(one.replace(/^\w+-/, "")));
    const authorization = new Request(input, init).headers.get("authorization");
    assert.ok(authorization?.endsWith(keys[at]), `${host} was asked with another account's key`);
    return await controls[at].fetch(input, init);
  };
  const env = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: keys["gcp-us-central1"], ARCHIL_API_KEY_AWS_US_EAST_1: keys["aws-us-east-1"], ...(region === "aws-us-east-1" ? { AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1,agent=aws-us-east-1" } : {}) };
  return { env, fetch, makeDisk };
}

/** A server. `start(calls, body)` starts a run of a new agent (`definition`, `skills`) on the machine that makes those tool calls,
 *  given the id of its run and the folder of its own files there; `claims(n)` starts `n` runners, whose computers are the
 *  stand-in's. `host`: what the server's host answers of a machine that does not run, in turn, the last again and again;
 *  `asked`: its questions; `claimed`: each claim that asked for its computer; `copies()`: what the runners' log says of each
 *  copy of files to and from the machine, without how long it took; `made`: the region and account key of each provider made.
 *  `disks` (archilDisks): the runs' folders are on Archil's disks, not this machine's. */
async function world(t, { machine = machineOf({ real: true }), definition = {}, skills, host = ["waiting"], bounds = {}, timing = {}, disks } = {}) {
  withEnv(t, { AGENTRUN_MESSAGE_FILES: "1", ARCHIL_API_KEY: API_KEY, AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-east-1", E2B_API_KEY: "not-a-secret", DAYTONA_API_KEY: "not-a-secret", OPENROUTER_API_KEY: "not-a-secret", ...disks?.env });
  // The provider's own registry, not --faux's: only the runner's model is a script.
  const server = await serve(t, { runner: false, faux: undefined, harnesses: false, existingComputerTokens: ["default"], launchHook: { url: "http://127.0.0.1:9/hook", secret: mintSecret() }, ...(disks ? { archilControl: { fetch: disks.fetch, makeDisk: disks.makeDisk } } : {}) });
  t.after(() => machine.endAll());
  const [asked, claimed, lines, made] = [[], [], [], []];
  const copies = () => lines.flatMap((line) => line.match(/ step=computer\.(copy_\w+) ms=\d+ (.*)$/)?.slice(1).join(" ") ?? []);
  const { computerForClaim, computerDeps: { providers, keyOf } } = computerDepsFrom({ env: { ARCHIL_API_KEY: API_KEY, ...disks?.env }, store: server.store, load: async (id, { region, apiKey }) => (assert.equal(id, "archil", "no other computer is made"), made.push([region, apiKey]), machine.provider) });
  let [runners, agents] = [0, 0];
  const claims = async (count = 1) => {
    const closes = [];
    while (closes.length < count) {
      const n = ++runners;
      closes.push(await startInProcessRunner(server.data, {
        faux: CALLS, runnerTiming: { name: `runner-${n}`, incarnation: `runner-${n}-1`, ...timing }, runLog: (line) => lines.push(line), ...(disks ? { archil: { makeDisk: disks.makeDisk, control: { fetch: disks.fetch } } } : {}),
        computerForClaim: (launch, store, deps) => (claimed.push([launch.runId, launch.epoch]), computerForClaim(launch, store, {
          ...deps, providers, keyOf, existingBounds: { everyMs: 20, ...bounds },
          askComputer: async (question) => (asked.push(question), host.length > 1 ? host.shift() : host[0]),
        })),
      }));
    }
    let closed;
    const close = () => (closed ??= Promise.all(closes.map((one) => one())));
    t.after(close);
    return close;
  };
  const start = async (calls = () => [], body = {}) => {
    const name = `mender-${++agents}`;
    // A computer setting of its own, which none of these runs may open.
    const { tools = ["read", "write", "edit"], ...rest } = definition;
    const made = await server.api("POST", "/agents", { ...(skills ? { skills } : {}), ...agent(name, { harness: "pi", computer: { kind: "sandbox", provider: "e2b" }, tools: [...new Set([...tools, "bash", "bash_background"])], ...rest }) });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const id = uuidv7();
    const files = machineFilesOf(id);
    t.after(() => rmSync(files, { recursive: true, force: true }));
    const { body: sent, status } = await server.api("POST", `/agents/${name}/runs`, { run_id: id, input: { content: `Calls ${JSON.stringify(calls(files))}` }, computer: { kind: "sandbox", provider: "archil", existing: ID, folder: machine.repo }, ...body });
    assert.equal(status, 202, JSON.stringify(sent));
    return { id, files, name };
  };
  const upload = async (path, text) => {
    const answer = await fetch(`${server.baseUrl}/files?path=${encodeURIComponent(path)}`, { method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "text/plain" }, body: text });
    assert.equal(answer.status, 201);
    return (await answer.json()).file.file_id;
  };
  const fetchFile = (id, path) => fetch(`${server.baseUrl}/runs/${id}/files/${path}`, { headers: { authorization: `Bearer ${server.token}` } });
  /** Every runner says a version that takes what a message brings: this build's is a release's before files on messages, a
   *  run's move to a version of its agent, and a run's computer. */
  const known = async () => {
    for (const runner of await server.store.runners.live(30_000)) await server.store.runners.put({ ...runner, version: EXISTING_COMPUTER_FLOOR });
  };
  /** A message to the run that makes those tool calls, once a runner has taken the run for it. */
  const message = async (id, calls, body = {}) => {
    const before = claimed.length;
    await known();
    const { body: sent, status } = await server.api("POST", `/runs/${id}/messages`, { content: `Calls ${JSON.stringify(calls)}`, ...body });
    assert.equal(status, 202, JSON.stringify(sent));
    await until(() => claimed.length > before, "a runner takes the message");
  };
  /** The agent's next version, with `change`: its revision's id. */
  const edit = async (name, change) => {
    const { version: _version, place: _place, ...definition } = (await server.api("GET", `/agents/${name}`)).body.definition;
    const saved = await server.api("PUT", `/agents/${name}/definition`, { definition: { ...definition, ...change } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    return (await server.api("GET", `/agents/${name}`)).body.revision;
  };
  /** The run once it has ended `as`, with what its model was told and the answers of its last turn's calls. */
  const ended = async (id, as = "completed") => {
    await follow(server.api, id, ["completed", "failed", "cancelled"]);
    const { body: run } = await server.api("GET", `/runs/${id}`);
    assert.equal(run.status, as, JSON.stringify(run.error));
    return { run, ...(as === "completed" ? JSON.parse(run.result.final_answer) : {}) };
  };
  return { server, api: server.api, machine, asked, claimed, copies, made, claims, start, known, message, edit, upload, fetchFile, ended, row: () => server.store.settings.get(existingComputerKey("archil", ID)) };
}

test("a run works in its owner's folder and keeps its own files apart: what it was given is there, what it puts in outputs/ is saved, and its programs run on after it", async (t) => {
  const { api, machine, asked, claims, start, upload, fetchFile, ended, row } = await world(t);
  writeFileSync(join(machine.repo, "app.txt"), "the owner's\n");
  const given = await upload("notes/plan.md", "the plan\n");
  const { id, files } = await start((own) => [
    ["read", { path: `${own}/inputs/notes/plan.md` }],
    ["read", { path: "app.txt" }],
    ["write", { path: "made.txt", content: "made\n" }],
    ["bash", { command: `pwd; cat ${own}/inputs/notes/plan.md app.txt; mkdir -p ${own}/outputs && echo report > ${own}/outputs/report.md` }],
    ["bash_background", { command: "sleep 300" }],
  ], { file_ids: [given] });
  await claims();
  const { run, system, told, answers } = await ended(id);
  const { repo } = machine;

  // What it was told: its two folders, and each file it was given by the path its tools open.
  assert.ok(system.includes(`Its folder ${repo} is your working directory`), system);
  assert.ok(system.includes(`Put a file the user should get in ${files}/outputs`), system);
  assert.match(told[0], new RegExp(`Files for this run: "${files}/inputs/notes/plan.md"`));

  assert.deepEqual(answers.slice(0, 2), ["the plan\n", "the owner's\n"]);
  assert.match(answers[2], /^Successfully wrote/);
  assert.equal(answers[3], `${repo}\nthe plan\nthe owner's\n`);
  assert.equal(readFileSync(join(repo, "made.txt"), "utf8"), "made\n");
  assert.equal(existsSync(join(repo, "inputs")) || existsSync(join(repo, "outputs")) || existsSync(join(repo, "work")), false, "nothing of the run's own is in its owner's folder");

  // Its file is served by this server, whatever the machine does now. What stayed in the owner's folder is not.
  machine.state = "paused";
  const listed = (await api("GET", `/runs/${id}/files`)).body.files.map((file) => file.path);
  assert.deepEqual(listed.filter((path) => !path.startsWith("inputs/")), ["outputs/report.md"]);
  assert.equal(await (await fetchFile(id, "outputs/report.md")).text(), "report\n");

  // The program it left runs on, the machine is as its owner had it, and the run says it let go of it.
  assert.deepEqual((await machine.running()).map((one) => one.command ?? one.argv?.at(-1)).filter((command) => /sleep 300/.test(command)).length, 1);
  assert.deepEqual([machine.touched, machine.opens.length, machine.closed, asked], [[], 1, 1, []]);
  assert.equal((await row()).in_use, false);
  for (const path of ["", "/timeline", "/export", "/usage", "/files"]) assert.equal(JSON.stringify((await api("GET", `/runs/${id}${path}`)).body).includes(ID), false, `the machine's id is its owner's to tell, not ${path || "the run's"}`);
  assert.equal(JSON.stringify(run).includes(ID), false);
});

for (const region of ["gcp-us-central1", "aws-us-east-1"]) test(`a run whose own folder is on an Archil disk in ${region} works on a machine in the operator's region for computers, opened with that region's key`, async (t) => {
  const disks = archilDisks(region);
  const { api, server, machine, made, claims, start, message, edit, upload, fetchFile, ended } = await world(t, { disks });
  assert.equal((await api("GET", "/capabilities")).body.features.existing_computer, true);
  const { id, files, name } = await start((own) => [["bash", { command: `cat ${own}/inputs/plan.md; mkdir -p ${own}/outputs && echo report > ${own}/outputs/report.md` }]], { file_ids: [await upload("plan.md", "the plan\n")] });
  assert.equal((await server.store.settings.get(`archil.agent.${name}`)).region ?? "gcp-us-central1", region, "where its folder is");
  await claims();
  assert.deepEqual((await ended(id)).answers, ["the plan\n"]);
  assert.equal(await (await fetchFile(id, "outputs/report.md")).text(), "report\n");
  // The operator names another region, which has no key yet, for the runs to come: this one's machine is where it was, also
  // for a message that moves the run to another version of its agent.
  withEnv(t, { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-eu-west-1" });
  assert.equal((await api("GET", "/capabilities")).body.features.existing_computer, false);
  await message(id, [["bash", { command: `cat ${files}/outputs/report.md` }]], { revision: await edit(name, { instructions: "Mend it." }) });
  assert.deepEqual((await ended(id)).answers, ["report\n"]);
  assert.deepEqual([made, machine.opens.length, machine.touched], [[["aws-us-east-1", "the-east-key"], ["aws-us-east-1", "the-east-key"]], 2, []]);
});

test("a run's read says whether its turn works on the machine and when that last answered, so its owner knows when to pause it; nobody reaches the machine but the run's agent", async (t) => {
  const { api, machine, claims, start, ended, row } = await world(t);
  const from = Date.now();
  const { id } = await start(() => [["bash", { command: "sleep 30" }]]);
  const read = async () => (await api("GET", `/runs/${id}`)).body.computer;
  assert.deepEqual(await read(), { kind: "sandbox", provider: "archil", existing: true, state: "starting", in_use: false });
  await claims();
  await until(async () => (await read()).answered_at !== undefined && machine.sent.includes("process.start"), "its command runs there");
  const { answered_at, ...going } = await read();
  assert.deepEqual(going, { kind: "sandbox", provider: "archil", existing: true, state: "ready", in_use: true });
  assert.ok(Date.parse(answered_at) >= from && Date.parse(answered_at) <= Date.now(), answered_at);
  const [listed] = (await api("GET", "/runs?scope=active")).body.runs;
  assert.deepEqual([listed.run_id, listed.computer?.in_use], [id, true]);

  // Not even by this server's own token, which calls and lets go of the computers this server makes.
  const sent = machine.sent.length;
  for (const [path, body] of [["call", { method: "ping" }], ["release", {}]]) {
    const refused = await api("POST", `/runs/${id}/computer/${path}`, body);
    assert.ok([404, 409].includes(refused.status), `${path}: ${refused.status} ${JSON.stringify(refused.body)}`);
  }
  assert.equal(machine.sent.length, sent);

  assert.ok((await api("POST", `/runs/${id}/stop`, {})).status < 300);
  await until(async () => (await row()).in_use === false, "a stopped turn lets go of the machine");
  const waits = (await api("GET", `/runs/${id}`)).body;
  assert.equal(waits.status, "input_required");
  assert.deepEqual(waits.computer, { ...going, state: "released", in_use: false, answered_at: (await row()).answered_at });

  assert.ok((await api("POST", `/runs/${id}/cancel`, {})).status < 300);
  await ended(id, "cancelled");
  assert.deepEqual(await read(), { ...going, state: "ended", in_use: false, answered_at: (await row()).answered_at });
});

test("a message goes on where the run stopped: a new claim of the same machine, the files it brings beside the first ones, what the last turn left running ended and told", async (t) => {
  const { machine, claimed, claims, start, message, upload, ended } = await world(t);
  const { id, files } = await start((own) => [
    ["bash", { command: `echo changed >> ${own}/inputs/first.txt; echo kept > ${own}/note.txt` }],
    ["bash_background", { command: "sleep 301" }],
  ], { file_ids: [await upload("first.txt", "first\n")] });
  await claims();
  await ended(id);
  assert.equal((await machine.running()).length, 1);
  await message(id, [["bash", { command: "sleep 1" }], ["bash", { command: `cat ${files}/inputs/first.txt ${files}/inputs/*/second.txt ${files}/note.txt` }]], { file_ids: [await upload("second.txt", "second\n")] });
  const { told, answers } = await ended(id);
  assert.deepEqual(answers.slice(1), ["first\nchanged\nsecond\nkept\n"], "the agent's own change to a file it was given is still there");
  assert.match(told[1], new RegExp(`Files for this message: "${files}/inputs/[^/"]+/second.txt"`));
  assert.ok(told.some((one) => /sleep 301/.test(one) && /ended by signal TERM/.test(one)), `the model hears its program ended: ${JSON.stringify(told)}`);
  assert.deepEqual([await machine.running(), machine.touched], [[], []]);
  assert.deepEqual(claimed.map(([run]) => run), [id, id]);
  assert.ok(machine.opens[1].holder > machine.opens[0].holder);
});

test("a message that moves a run to another version of its agent leaves it on its machine, whatever computer that version has; a version that can't work there is refused", async (t) => {
  const { api, machine, claimed, claims, start, known, message, edit, ended } = await world(t);
  const { id, name } = await start(() => [["bash", { command: "echo one > made.txt" }]]);
  await claims();
  await ended(id);
  const barred = await edit(name, { tools: ["read", "bash", "web_save"] });
  await known();
  const refused = await api("POST", `/runs/${id}/messages`, { content: "Go on.", revision: barred });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.match(refused.body.error.fields[0].message, /can't have web_save/);
  const moved = await edit(name, { tools: ["read", "bash"], computer: { kind: "sandbox", provider: "daytona" } });
  await message(id, [["bash", { command: "cat made.txt" }]], { revision: moved });
  assert.deepEqual((await ended(id)).answers, ["one\n"]);
  assert.equal((await api("GET", `/runs/${id}`)).body.computer.provider, "archil");
  assert.deepEqual([claimed.length, machine.opens.length, machine.touched], [2, 2, []]);
});

test("a run cancelled while its machine is waited for stops at once; the machine is never opened after it", async (t) => {
  const { api, machine, asked, claims, start, ended, row } = await world(t, { bounds: { everyMs: 60_000 } });
  machine.state = "paused";
  const { id } = await start();
  await claims();
  await until(() => asked.length === 1, "its host is asked for the machine");
  assert.deepEqual((await api("GET", `/runs/${id}`)).body.computer, { kind: "sandbox", provider: "archil", existing: true, state: "starting", in_use: true });
  const [opens, from] = [machine.opens.length, Date.now()];
  const stopped = await api("POST", `/runs/${id}/cancel`, {});
  assert.ok(stopped.status < 300, JSON.stringify(stopped.body));
  machine.state = "running";
  await ended(id, "cancelled");
  assert.ok(Date.now() - from < 10_000, "not after the 60 seconds to the next question");
  await until(async () => (await row()).in_use === false, "the run lets go of the machine");
  assert.deepEqual([machine.opens.length, machine.sent, machine.touched, asked.length], [opens, [], [], 1]);
});

test("a run that waits for its machine stays its runner's for the whole wait, also past its claim's lease, with a second runner there to take it", async (t) => {
  const host = ["waiting"];
  const { machine, asked, claimed, claims, start, ended } = await world(t, { host, timing: { leaseMs: 1_200, stopMarginMs: 400, renewEveryMs: 200 }, bounds: { everyMs: 100 } });
  machine.state = "paused";
  const { id } = await start(() => [["bash", { command: "echo there" }]]);
  await claims(2);
  await until(() => asked.length >= 30, "it waits, for longer than two leases");
  machine.state = "running";
  host.push("ready");
  assert.deepEqual((await ended(id)).answers, ["there\n"]);
  assert.deepEqual(claimed, [[id, 1]]);
  assert.deepEqual(machine.touched, []);
});

test("a machine that is not back in time ends the run in words that name its state and who was asked; a later message goes on", async (t) => {
  const { machine, claims, start, message, ended } = await world(t, { bounds: { everyMs: 20, forMs: 200 } });
  machine.state = "stopped";
  const { id } = await start(() => [["bash", { command: "echo there" }]]);
  await claims();
  const { run } = await ended(id, "failed");
  assert.equal(run.error.code, "computer_unavailable");
  assert.match(run.error.message, /stopped/);
  assert.match(run.error.message, /host/);
  assert.equal(JSON.stringify(run).includes(ID), false);
  machine.state = "running";
  await message(id, [["bash", { command: "echo back" }]]);
  const { told, answers } = await ended(id);
  assert.deepEqual(answers, ["back\n"]);
  assert.match(told[0], /echo there/, "what it was started with, which it never came to, is told with the message");
  assert.deepEqual(machine.touched, []);
});

test("a run that waits for a person lets go of its machine and keeps it from other runs; the answer opens it again", async (t) => {
  const { api, machine, claims, start, message, ended, row } = await world(t, { definition: { tools: ["read", "write", "ask_person"] } });
  const { id } = await start(() => [["bash", { command: "echo first" }], ["ask_person", { question: "Shall I go on?" }]]);
  const close = await claims();
  await until(async () => (await api("GET", `/runs/${id}`)).body.status === "input_required", "it asks a person");
  await until(async () => (await row()).in_use === false, "it lets go of the machine");
  await close();
  // Its owner may pause it now: nothing more is sent to it, also for a second run that names it.
  const sent = machine.sent.length;
  const other = await start(() => [["bash", { command: "echo other" }]]);
  await claims();
  const { run: refused } = await ended(other.id, "failed");
  assert.equal(refused.error.code, "computer_unavailable");
  assert.match(refused.error.message, /in use by another run/);
  assert.deepEqual([machine.closed, machine.opens.length, machine.sent.length], [1, 1, sent]);

  await message(id, [["write", { path: "made.txt", content: "made\n" }]]);
  assert.match((await ended(id)).answers[0], /^Successfully wrote/);
  assert.equal(readFileSync(join(machine.repo, "made.txt"), "utf8"), "made\n");
  assert.equal(machine.opens.length, 2);
  assert.ok(machine.opens[1].holder > machine.opens[0].holder);

  // The one refused has it once this one has ended.
  await message(other.id, [["bash", { command: "echo other" }]]);
  assert.deepEqual((await ended(other.id)).answers, ["other\n"]);
  assert.deepEqual(machine.touched, []);
});

test("what outputs/ holds that a run does not keep is said on the run, once a turn", async (t) => {
  const { api, claims, start, message, ended, copies } = await world(t);
  const said = async (id) => (await api("GET", `/runs/${id}/timeline`)).body.rows.filter((row) => /Not saved in the run's files/.test(row.summary)).length;
  const { id, files } = await start((own) => [["bash", { command: `mkdir -p ${own}/outputs && cd ${own}/outputs && echo kept > kept.txt && ln -s /etc/hostname link.txt` }]]);
  await claims();
  const { run } = await ended(id);
  assert.equal(run.folder_sync_failed.reason, "failed");
  assert.match(run.folder_sync_failed.message, /"outputs\/link.txt" is a link/);
  assert.equal(await said(id), 1);
  assert.ok(copies().includes("copy_out files=1 bytes=5 left=1"), JSON.stringify(copies()));
  assert.match(copies()[0], /^copy_in files=1 bytes=\d+$/, "its first message");
  assert.deepEqual((await api("GET", `/runs/${id}/files`)).body.files.map((file) => file.path), ["inputs/message.md", "outputs/kept.txt"]);
  await message(id, [["bash", { command: `rm ${files}/outputs/link.txt` }]]);
  await ended(id);
  assert.equal(await said(id), 1, "a turn that leaves nothing out says nothing");
});

test("a run's skills are read from its own files on the machine, by its read tool and by its shell; none is in its owner's folder", async (t) => {
  const { machine, claims, start, ended } = await world(t, { definition: { skills: ["weekly-summary"] }, skills: { "weekly-summary/SKILL.md": "---\nname: weekly-summary\ndescription: How to sum up a week.\n---\nSay what changed.\n" } });
  const at = (own) => `${own}/.agents/skills/weekly-summary/SKILL.md`;
  const { id, files } = await start((own) => [["read", { path: at(own) }], ["bash", { command: `cat ${at(own)}; ls -A` }]]);
  await claims();
  const { system, answers } = await ended(id);
  assert.ok(system.includes(at(files)), system);
  for (const answer of answers) assert.match(answer, /Say what changed\.\n/);
  assert.equal(existsSync(join(machine.repo, ".agents")), false);
});

for (const [what, hang] of [["its folders are made", "files.stat"], ["its files are copied", "files.write"]]) test(`a run cancelled while ${what} on a machine that has stopped answering ends at once`, async (t) => {
  const { api, machine, claims, start, upload, ended, row } = await world(t);
  machine.hang = hang;
  const { id } = await start(() => [], { file_ids: [await upload("plan.md", "the plan\n")] });
  await claims();
  await until(() => machine.sent.at(-1) === machine.hang, "the copy waits for the machine");
  const from = Date.now();
  assert.ok((await api("POST", `/runs/${id}/cancel`, {})).status < 300);
  await ended(id, "cancelled");
  assert.ok(Date.now() - from < 10_000);
  await until(async () => (await row()).in_use === false, "it lets go of the machine");
  assert.deepEqual([machine.closed, machine.touched], [1, []]);
});

test("a run cancelled while it works, and one that is deleted, leave the machine to its owner: nothing of this server's knows it to clean up", async (t) => {
  const { server, api, machine, claims, start, ended, row } = await world(t);
  const { id } = await start(() => [["bash_background", { command: "sleep 302" }], ["bash", { command: "sleep 30" }]]);
  await claims();
  await until(async () => (await machine.running()).length === 1 && machine.sent.at(-1) !== "files.mkdir", "it works");
  assert.ok((await api("POST", `/runs/${id}/cancel`, {})).status < 300);
  await ended(id, "cancelled");
  await until(async () => (await row()).in_use === false, "it lets go of the machine");
  assert.deepEqual([(await machine.running()).length, machine.opens.length, machine.closed], [1, 1, 1]);
  assert.deepEqual([await server.store.computerLedger.list("archil"), await server.store.computerIntervals.forRun(id)], [[], []]);
  assert.ok((await api("DELETE", `/runs/${id}`)).status < 300);
  assert.deepEqual([(await machine.running()).length, machine.opens.length, machine.touched], [1, 1, []]);
});
