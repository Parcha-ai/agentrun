// A person sees serve's words, never a provider's raw text. A provider's error carrying a host path, a Docker engine's
// JSON and a key-shaped string is driven through each site class at serve's own level (loopback fakes, no Docker, no
// network): a run's failure words at its sandbox's start (the run's first tool call that uses it), a tool result that reports its computer's loss or its new one's failed
// start, a run's end once its sandbox is lost past the claim's bound, a read of the run's folder on its Archil disk
// (what the agent's file tools and the console's file routes read through), and the mount of that folder that Archil's
// control API refuses at a Mode 2 sandbox's start. None of the path, the JSON or the key reaches those words; the class's one
// fixed sentence does; and the provider's words are on exactly one runner log line, with the run's id and the site, the
// key cut from it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { putSealedKey } from "../dist/server-keys.js";
import { archilClaim, archilWorkspace, computerForClaim, localWorkspace, runKey, serverIdOf } from "../dist/workspace/index.js";
import { bookedIn } from "../dist/paid-calls.js";
import { errorOfRow } from "../dist/run-failure.js";
import { agentDiskStore, archilControlFake } from "./archil-control-fake.mjs";
import { storeOn } from "./store-helpers.mjs";
import { FakeArchilDisk, FakeDiskError } from "./fixtures/archil-fake.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** A log that keeps `lines`, but the claim's step marks (step-marks.ts: a step's name and length, never a provider's
 *  words): what is read here is what the provider said. */
const saidTo = (lines) => (line) => void (/(?:^|\s)event=step(?:\s|$)/.test(line) || lines.push(line));

/** A key-shaped dummy, built here so no literal of its shape is in the source. */
const KEY = ["ghp_", "z".repeat(36)].join("");
/** A host path (a box's own, not a person's home: the export's machine-path check refuses those in source). */
const PATH = "/tmp/wsb/x/box/agent/.cache";
/** A provider's words: `lead` (its own, so each error's line can be found), then a host path, Docker-style JSON and a
 *  key-shaped string, none of which names a class by its text. */
const RAW = (lead) => `${lead}: Error response from daemon: invalid mount config for type "bind": bind source path does not exist: ${PATH}; HostConfig.Mounts: declared [{"Type":"bind","Source":"/tmp/wsb/x/box/agent","Target":"/workspace"}]; auth ${KEY}`;
/** What must never reach a person's words. */
const LEAKS = [PATH, "/tmp/wsb", "{", "\"Type\"", "Type", "Source", "Target", "HostConfig", KEY, "Error response from daemon"];

/** Serve's one sentence per class, naming the provider. */
const SENTENCE = {
  key: (p) => `${p} refused its key. Check the ${p} key in Settings.`,
  quota: (p) => `${p} says the account is out of quota or credit. Check the ${p} account's plan and billing, then try again.`,
  down: (p) => `${p} couldn't be reached. Try again, or pick another place in Settings.`,
  machine: (p, kind) => `${p} refused the ${kind}, or no longer has it. Try again, and a new one starts.`,
  other: (p) => `${p} answered with an error. The server log has the details.`,
  // This server's own build missing, never the provider's doing: the provider is named by the lead the site says it in.
  daemon: (_p, kind) => `this server has no computerd build for it (the daemon every ${kind} computer runs); the server log says how to build or reinstall it, then try again.`,
  // This server's own parts on two releases, never the provider's doing, and no retry finds a match until they're on one.
  release: (_p, kind) => `this server's parts are on different AgentRun releases (usually an update still rolling out), so the daemon every ${kind} computer runs didn't match and nothing started. Starting the run again won't help until they're on one release.`,
  // The computer was made and was only slow: no refusal, no error of the provider's, and its run takes no other message.
  unready: (_p, kind) => `the ${kind} did not get ready in time. Try again.`,
};

/** One row per class, each told by its structure alone (the computer package's code), and an unknown one: a code that
 *  says nothing, with text that names no class, which is "other". */
const ROWS = [
  { name: "key refused", cls: "key", error: (lead) => ({ code: "denied", message: RAW(lead) }) },
  { name: "quota or billing", cls: "quota", error: (lead) => ({ code: "limit", message: RAW(lead) }) },
  { name: "provider down or unreachable", cls: "down", error: (lead) => ({ code: "unreachable", message: RAW(lead) }) },
  { name: "machine refused or gone", cls: "machine", error: (lead) => ({ code: "not_found", message: RAW(lead) }) },
  { name: "other (the vendor's own failure)", cls: "other", error: (lead) => ({ code: "vendor", vendor: "docker", message: RAW(lead) }) },
  { name: "this server's computerd build missing", cls: "daemon", error: (lead) => ({ code: "no_daemon", message: RAW(lead) }) },
  { name: "a daemon whose sha256 is not this release's", cls: "release", error: (lead) => ({ code: "daemon_mismatch", message: RAW(lead) }) },
  { name: "a computer not ready in time", cls: "unready", error: (lead) => ({ code: "not_ready", message: RAW(lead) }) },
  { name: "unknown", cls: "other", error: (lead) => ({ code: "invalid", message: RAW(lead) }) },
];

/** No word of the provider's in `words`, and the class's sentence there. */
function sayOnly(words, cls, provider, kind, where) {
  for (const leak of LEAKS) assert.ok(!words.includes(leak), `${where}: no ${JSON.stringify(leak)} in ${JSON.stringify(words)}`);
  const sentence = SENTENCE[cls](provider, kind);
  assert.ok(words.includes(sentence), `${where}: ${JSON.stringify(sentence)} in ${JSON.stringify(words)}`);
}

/** At a create, code limit is the provider at capacity (computer-capacity.ts): the run reads serve's capacity words. */
const CAPACITY = "the computer provider is at capacity; try again shortly or choose another computer";
const atCapacity = (row) => row.error("").code === "limit";

/** No word of the provider's in `words`, and serve's capacity words there. */
function capacityOnly(words, where) {
  for (const leak of LEAKS) assert.ok(!words.includes(leak), `${where}: no ${JSON.stringify(leak)} in ${JSON.stringify(words)}`);
  assert.ok(words.includes(CAPACITY), `${where}: ${JSON.stringify(CAPACITY)} in ${JSON.stringify(words)}`);
}

/** A create refused for capacity: the provider's words `lead` on exactly one log line naming the run, the key cut. */
function capacityLogged(lines, lead, runId, where) {
  const found = lines.filter((line) => line.includes(lead));
  assert.equal(found.length, 1, `${where}: one runner log line holds the provider's words, of ${JSON.stringify(lines)}`);
  assert.ok(found[0].startsWith(`run ${runId}: docker refused its computer's create for capacity: `), `${where}: ${JSON.stringify(found[0])} names the run`);
  assert.ok(found[0].includes(PATH), `${where}: the provider's own words are on the log line`);
  assert.ok(!found[0].includes(KEY), `${where}: the key-shaped string is cut from the log line`);
}

/** The provider's words `lead` on exactly one log line, `run <id> <site>: <class>: ...`, the key cut from it. */
function loggedOnce(lines, lead, runId, site, cls, where) {
  const found = lines.filter((line) => line.includes(lead));
  assert.equal(found.length, 1, `${where}: one runner log line holds the provider's words, of ${JSON.stringify(lines)}`);
  // The provider's words follow as it said them (a disk's begin with its status: "401 Unauthorized: ...").
  assert.ok(found[0].startsWith(`run ${runId} ${site}: ${cls}: `),`${where}: ${JSON.stringify(found[0])} names the run, the site and the class`);
  assert.ok(found[0].includes(PATH), `${where}: the provider's own words are on the log line`);
  assert.ok(!found[0].includes(KEY), `${where}: the key-shaped string is cut from the log line`);
}

/**
 * A Mode 1 claim (epoch 3) of a Docker sandbox, through a loopback provider: `record.createFails`, when set, answers
 * the create; `record.lose(id)` makes that computer's calls answer `record.lostAnswer` and its provider no longer list
 * it. The runner's log lines and the run's stop words are kept.
 */
async function claim({ recreates, launchRetry = { pausesMs: [], leastMs: 0, totalMs: 0 }, spec = () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }) } = {}) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-provider-words-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  const keys = new Map();
  const store = {
    agents: { revision: async () => undefined },
    sealedKeys: { get: async (name) => keys.get(name), put: async (name, sealed) => void keys.set(name, sealed), remove: async () => {}, all: async () => [], clock: async () => Date.now() },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
  };
  const record = { creates: 0, created: [], lines: [], stopped: [], createFails: undefined, lost: new Set(), lostAnswer: undefined };
  const held = new Map();
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    async create(spec) {
      record.creates += 1;
      if (record.createFails) return { ok: false, error: record.createFails };
      record.created.push(spec);
      const id = `c${record.created.length}`;
      held.set(id, fakeComputer(root));
      return { ok: true, value: { id, name: id } };
    },
    async connect(ref) {
      const client = {
        async call(method, params) {
          if (record.lost.has(ref.id)) return { ok: false, error: record.lostAnswer };
          return held.get(ref.id).client.call(method, params);
        },
        close() {},
      };
      return { ok: true, value: { client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} } };
    },
    async attach(ref) {
      if (record.lost.has(ref.id)) return { ok: false, error: { code: "not_found", message: `no such container: ${ref.id}` } };
      const read = await held.get(ref.id).readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release() {
      return { ok: true, value: undefined };
    },
  };
  const run = () => computerForClaim({ runId: "run-1", epoch: 3, server: "0123456789ab", startedAt: 1_764_547_200_000, computer: { kind: "sandbox", provider: "docker" } }, store, {
    mode: 1,
    kinds: KINDS,
    sealKey: randomBytes(32),
    providers: { docker: () => provider },
    spec,
    workspace: localWorkspace(root),
    check: { readBackOf, epoch: 3 },
    log: saidTo(record.lines),
    stopRun: async (words) => void record.stopped.push(words),
    ...(recreates === undefined ? {} : { recreates }),
    // Each start is tried once unless a test turns retries on: a provider not reached tried again is
    // workspace-computer-launch-retry.test.mjs's.
    launchRetry,
  });
  return { record, run };
}

const STAT = ["files.stat", { path: "/workspace" }];
/** One call of the computer's inside a tool call of the run's. */
const inCall = (client, method, params) => bookedIn({ call: "toolu_1", pause: async () => {} }, () => client.call(method, params));
/** The claim's sandbox started as the run's first tool call that uses it starts it: what that start throws, or
 *  undefined. The claim itself makes none. */
const firstStart = (answer) => bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make()).then(() => undefined, (thrown) => thrown);

// Each error's own words begin with a marker that names the row by its number, never its class, so no row's text tells
// the classifier its class.
for (const [n, row] of ROWS.entries()) {
  test(`a claim whose provider fails (${row.name}) at its sandbox's first start fails the run in serve's words: the ${atCapacity(row) ? "capacity" : row.cls} sentence, no path, JSON or key; the provider's words on one runner log line`, async () => {
    const { record, run } = await claim();
    const lead = `claim-row${n}`;
    record.createFails = row.error(lead);
    const answer = await run();
    assert.deepEqual(record.lines, [], "the claim asked the provider for nothing");
    const error = await firstStart(answer);
    assert.ok(error, "the first start fails");
    assert.equal(error.code, "computer_unavailable");
    assert.equal(record.stopped.length, 1, "the run is stopped once");
    assert.ok(record.stopped[0].includes(error.message.replace(/^computer_unavailable: /, "")), `the run ends in the same words: ${record.stopped[0]}`);
    if (atCapacity(row)) {
      assert.equal(error.message, `computer_unavailable: Docker could not start a sandbox computer: ${CAPACITY}.`);
      capacityOnly(error.message, "the run's failure words");
      capacityLogged(record.lines, lead, "run-1", "the claim");
      return;
    }
    // Every start failure begins with its code, as capacity's does: the run reads computer_unavailable, reason unreached
    // for a provider not reached or a computer not ready in time (retryable), start_refused for any other.
    assert.ok(error.message.startsWith("computer_unavailable: Docker could not start a sandbox computer: "), error.message);
    const retryable = row.cls === "down" || row.cls === "unready";
    const served = errorOfRow(error.message);
    assert.deepEqual([served.code, served.retryable, served.details.reason], ["computer_unavailable", retryable, retryable ? "unreached" : "start_refused"]);
    sayOnly(error.message, row.cls, "Docker", "sandbox", "the run's failure words");
    loggedOnce(record.lines, lead, "run-1", "claim", row.cls, "the claim");
  });

  test(`a sandbox lost mid-run whose new one's start fails (${row.name}): each tool result says it in serve's words, and the provider's words are on one runner log line each`, async () => {
    const { record, run } = await claim();
    const answer = await run();
    const client = answer.computer.computer.client;
    const why = `lost-row${n}`;
    record.lostAnswer = { code: "gone", message: RAW(why) };
    record.lost.add("c1");
    const cut = await inCall(client, ...STAT);
    assert.equal(cut.ok, false);
    assert.equal(cut.error.code, "gone", "a loss is never not_found");
    // The call had begun, so nothing in its answer says to try it again, and why it was lost is on the log alone.
    assert.equal(cut.error.message, "The computer was lost while this call ran. The call may have run in part, and it was not run again. The next call gets a new computer. Check what was done before you run it again. Check your files. What lay outside your folder or ran in the background is gone.");
    loggedOnce(record.lines, why, "run-1", "lost", "machine", "the loss");
    const lead = `restart-row${n}`;
    record.createFails = row.error(lead);
    const refused = await inCall(client, ...STAT);
    assert.equal(refused.ok, false);
    if (atCapacity(row)) {
      capacityOnly(refused.error.message, "the failed start's tool result");
      capacityLogged(record.lines, lead, "run-1", "the new one's start");
    } else {
      sayOnly(refused.error.message, row.cls, "Docker", "sandbox", "the failed start's tool result");
      loggedOnce(record.lines, lead, "run-1", "lost-start", row.cls, "the new one's start");
    }
    loggedOnce(record.lines, why, "run-1", "lost", "machine", "the loss, said once");
    await answer.release();
  });
}

test("a sandbox lost past the claim's bound ends the run in serve's words, the provider's on one runner log line", async () => {
  const { record, run } = await claim({ recreates: 0 });
  const answer = await run();
  const client = answer.computer.computer.client;
  const why = "lost-past-the-bound";
  record.lostAnswer = { code: "gone", message: RAW(why) };
  record.lost.add("c1");
  const ended = await inCall(client, ...STAT);
  assert.equal(ended.ok, false);
  assert.equal(record.stopped.length, 1, "the run is stopped once");
  for (const words of [ended.error.message, record.stopped[0]]) sayOnly(words, "machine", "Docker", "sandbox", "the run's end");
  assert.ok(record.stopped[0].startsWith("computer_unavailable: the run's sandbox was lost 1 time"), record.stopped[0]);
  loggedOnce(record.lines, why, "run-1", "lost", "machine", "the loss");
  await answer.release();
});

test("a call outside the run's tool calls (the owner's computer channel) gets the loss in serve's words too", async () => {
  const { record, run } = await claim();
  const answer = await run();
  const client = answer.computer.computer.client;
  // Made at the run's first tool call; a call outside one before that starts nothing.
  assert.equal((await inCall(client, ...STAT)).ok, true);
  const why = "lost-outside";
  record.lostAnswer = { code: "gone", message: RAW(why) };
  record.lost.add("c1");
  for (const one of [await client.call(...STAT), await client.call(...STAT)]) {
    assert.equal(one.ok, false);
    sayOnly(one.error.message, "machine", "Docker", "sandbox", "the owner's call");
  }
  loggedOnce(record.lines, why, "run-1", "lost", "machine", "the loss");
  await answer.release();
});

test("a provider error told by its text alone (the vendor's own code) reads its class from the one table: a Docker engine not running is down", async () => {
  const { record, run } = await claim();
  record.createFails = { code: "vendor", vendor: "docker", message: `Cannot connect to the Docker daemon at unix:///tmp/wsb/x/docker.sock. Is the docker daemon running? auth ${KEY}` };
  const error = await firstStart(await run());
  assert.ok(error);
  sayOnly(error.message, "down", "Docker", "sandbox", "the run's failure words");
  assert.equal(record.lines.filter((line) => line.startsWith("run run-1 claim: down: Cannot connect to the Docker daemon")).length, 1, JSON.stringify(record.lines));
});

/** One row per class for the run's disk (Archil), each told by its structure (an HTTP status, or the disk gone), and
 *  an unknown one: no status, text that names no class. A 5xx or a status no class names is an answer Archil gave as an
 *  error, and its words carry the status (`words`) in place of the class's sentence. */
const DISK_ROWS = [
  { name: "key refused", cls: "key", fail: (disk, lead) => (disk.getRange = async () => { throw new FakeDiskError(401, "Unauthorized", RAW(lead)); }) },
  { name: "quota or billing", cls: "quota", fail: (disk, lead) => (disk.getRange = async () => { throw new FakeDiskError(429, "SlowDown", RAW(lead)); }) },
  { name: "provider down or unreachable", cls: "down", words: "Archil answered with an error (HTTP 503). Try again in a minute. The server log has its answer.", fail: (disk, lead) => (disk.getRange = async () => { throw new FakeDiskError(503, "ServiceUnavailable", RAW(lead)); }) },
  { name: "disk gone", cls: "machine", fail: (disk, lead) => (disk.gone = { region: "aws-us-east-1", words: RAW(lead) }) },
  { name: "other", cls: "other", words: "Archil answered with an error (HTTP 400). The server log has its answer.", fail: (disk, lead) => (disk.getRange = async () => { throw new FakeDiskError(400, "InvalidRequest", RAW(lead)); }) },
  { name: "unknown", cls: "other", fail: (disk, lead) => (disk.getRange = async () => { throw new Error(RAW(lead)); }) },
];

for (const [n, row] of DISK_ROWS.entries()) {
  test(`a read of the run's folder on its disk that Archil fails (${row.name}), as the agent's file tools and the console's file routes read it, says it in serve's words; Archil's on one log line`, async () => {
    const disk = new FakeArchilDisk();
    const key = runKey("acme", "run-1");
    disk.dirs.add(key);
    await disk.putObject(`${key}/notes.md`, new TextEncoder().encode("line one\n"));
    const lines = [];
    const workspace = archilWorkspace(disk, key, { tell: { runId: "run-1", log: (line) => void lines.push(line) } });
    const lead = `disk-row${n}`;
    row.fail(disk, lead);
    const error = await workspace.read("notes.md").then(() => undefined, (thrown) => thrown);
    assert.ok(error, "the read fails");
    assert.equal(error.code, "UNAVAILABLE");
    assert.ok(error.message.startsWith(`read "notes.md": `), error.message);
    if (row.words === undefined) sayOnly(error.message, row.cls, "Archil", "disk", "the read's error");
    else {
      for (const leak of LEAKS) assert.ok(!error.message.includes(leak), `no ${JSON.stringify(leak)} in ${JSON.stringify(error.message)}`);
      assert.equal(error.message, `read "notes.md": ${row.words}`);
    }
    loggedOnce(lines, lead, "run-1", "files", row.cls, "the read");
  });
}

test("a create its provider fails for this server's missing computerd build ends the run in those words, never as the machine refused or gone; the provider's words, with its fix, on the claim's daemon line", async () => {
  const { record, run } = await claim();
  const said = "no daemon binary at /tmp/wsb/x/computerd-linux-amd64: run `pnpm --filter @parcha/agentrun-computer run build:daemon`";
  record.createFails = { code: "no_daemon", message: said };
  const error = await firstStart(await run());
  assert.ok(error);
  assert.equal(error.code, "computer_unavailable");
  assert.equal(error.message, "computer_unavailable: Docker could not start a sandbox computer: this server has no computerd build for it (the daemon every sandbox computer runs); the server log says how to build or reinstall it, then try again.");
  assert.deepEqual(record.lines.filter((line) => line.includes("no daemon binary")), [`run run-1 claim: daemon: ${said}`]);
});

test("a create whose daemon is not this release's ends the run saying the server's parts are on different releases, never that the provider refused it or that trying again starts a new one; it is tried once with retries on, and both sha256s are on the claim's release line", async () => {
  const launchRetry = { pausesMs: [1, 1], leastMs: 1, totalMs: 60_000 };
  // The control: with the same retries, a provider not reached is tried again, so the count below would see a retry.
  const control = await claim({ launchRetry });
  control.record.createFails = { code: "unreachable", message: "connect ECONNREFUSED 127.0.0.1:2375" };
  assert.ok(await firstStart(await control.run()));
  assert.ok(control.record.creates > 1, `a provider not reached is tried again: ${control.record.creates} creates`);

  const { record, run } = await claim({ launchRetry });
  const said = "agentrun-dial said: agentrun-dial: the daemon from https://attach.example/v2/computers/daemon?arch=amd64 reads sha256 278de50694b0, not b15aaf591b4f, so nothing runs; computer-6da4eb300dbf did not dial this server: agentrun-dial exited 4";
  record.createFails = { code: "daemon_mismatch", message: said };
  const error = await firstStart(await run());
  assert.ok(error);
  assert.equal(error.code, "computer_unavailable");
  assert.equal(error.message, `computer_unavailable: Docker could not start a sandbox computer: ${SENTENCE.release("Docker", "sandbox")}`);
  assert.doesNotMatch(error.message, /refused|no longer has it|try again|attach\.example|278de506|AGENTRUN_/i);
  assert.equal(record.creates, 1, "one create, never tried again");
  assert.deepEqual(record.lines.filter((line) => line.includes("278de50694b0")), [`run run-1 claim: release: ${said}`]);
});

test("the release class is read from code daemon_mismatch alone, never from text; CLASS_CODE says it again as daemon_mismatch", async () => {
  const { CLASS_CODE, providerErrorClass, providerErrorWords, providerError, reworded } = await import("../dist/workspace/provider-error-words.js");
  assert.equal(CLASS_CODE.release, "daemon_mismatch");
  const skewed = { code: "daemon_mismatch", message: "the daemon from https://attach.example/v2/computers/daemon reads sha256 ab, not cd, so nothing runs" };
  for (const error of [skewed, providerError(skewed), reworded(providerError(skewed), "again"), { code: CLASS_CODE.release, message: "" }]) assert.equal(providerErrorClass(error), "release", JSON.stringify(error));
  assert.deepEqual(providerErrorWords(skewed, { provider: "Render", kind: "sandbox" }), { class: "release", words: SENTENCE.release("Render", "sandbox") });
  assert.equal(providerErrorClass({ ...skewed, code: "refused" }), "machine");
  assert.equal(providerErrorClass({ message: skewed.message }), "other");
});

test("the daemon class is read from code no_daemon alone, never from text; CLASS_CODE says it again as no_daemon", async () => {
  const { CLASS_CODE, providerErrorClass, providerErrorWords, providerError, reworded } = await import("../dist/workspace/provider-error-words.js");
  assert.equal(CLASS_CODE.daemon, "no_daemon");
  const missing = { code: "no_daemon", message: "no daemon binary at /x/computerd: reinstall @parcha/agentrun-computer" };
  for (const error of [missing, providerError(missing), reworded(providerError(missing), "again"), { code: CLASS_CODE.daemon, message: "" }]) assert.equal(providerErrorClass(error), "daemon", JSON.stringify(error));
  assert.deepEqual(providerErrorWords(missing, { provider: "Archil", kind: "sandbox" }), { class: "daemon", words: SENTENCE.daemon("Archil", "sandbox") });
  // The same words under another code are that code's class: the text names none.
  assert.equal(providerErrorClass({ ...missing, code: "not_found" }), "machine");
  assert.equal(providerErrorClass({ message: missing.message }), "other");
});

test("serve's own refusal at the claim passes as it is, never as a provider's 'other', and logs no provider line", async () => {
  // A spec the computer can't be made with is serve's own refusal (code computer_unavailable, as computerSpecOf throws
  // one): its words stand.
  const own = Object.assign(new Error("This agent's computer needs a network: pick one in Settings → Computers."), { code: "computer_unavailable" });
  const { record, run } = await claim({ spec: () => { throw own; } });
  const error = await firstStart(await run());
  assert.ok(error);
  assert.equal(error.code, "computer_unavailable");
  assert.match(error.message, /This agent's computer needs a network: pick one in Settings → Computers\./);
  assert.deepEqual(record.lines, [], "nothing logged as a provider's failure");
});

const ARCHIL = { diskId: "dsk-00000000000fa4e0", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
/** Archil's control API refusing a call at a Mode 2 start: the mint of the run's mount credential, which fails the start,
 *  or the token-user listing, which only the removal of earlier claims' credentials needs, so the start goes on without
 *  it (`goesOn`). Each refusal's words carry a host path and a key-shaped string (cut short to Archil's 300 characters,
 *  so both are kept whole). */
const MOUNT_ROWS = [
  { name: "a refused mint", cls: "key", status: 401, refuses: ({ method, path }) => method === "POST" && path === `/api/disks/${ARCHIL.diskId}/users` },
  { name: "a refused token-user listing", goesOn: true, status: 503, refuses: ({ method, path }) => method === "GET" && path === `/api/disks/${ARCHIL.diskId}` },
];

for (const [n, row] of MOUNT_ROWS.entries()) {
  test(row.goesOn ? `a Mode 2 start goes on where Archil refuses what only earlier claims' credentials need (${row.name}), and none of its words are said` : `a Mode 2 start whose run's folder mount Archil refuses (${row.name}) fails the run in serve's words, no path or key; Archil's words on one runner log line, the key cut`, async (t) => {
    const lead = `mount-row${n}`;
    let refusing = false;
    const control = await archilControlFake({ answer: (request) => (refusing && row.refuses(request) ? { status: row.status, body: { error: `${lead}: no access for ${PATH}; auth ${KEY}` } } : undefined) });
    t.after(() => control.close());
    const { store } = await storeOn(t);
    const sealKey = randomBytes(32);
    await putSealedKey(store, sealKey, "archil.api_key", "fake-test-key-archil-account-0001");
    await putSealedKey(store, sealKey, "E2B_API_KEY", "fake-test-key-e2b-0001");
    const disk = new FakeArchilDisk();
    const claimed = await archilClaim({
      settings: ARCHIL, keys: store.sealedKeys, sealKey, signal: new AbortController().signal, makeDisk: () => disk,
      run: { agentId: "a", launch: { diskId: ARCHIL.diskId, kind: "agent" }, store: agentDiskStore("a", ARCHIL.diskId) },
      mount: { runId: "run-1", epoch: 3, ttlMs: 86_400_000 }, control: { baseUrl: control.baseUrl },
    });
    // Its removal at the test's end may meet the same refusal, or the closed fake: what it answers is not this test's.
    t.after(() => claimed.revoke().catch(() => undefined));
    // The claim read its disk at Archil; from here, the start's call is refused.
    refusing = true;
    const workspace = archilWorkspace(disk, "agents/a/runs/run-1/work", { region: ARCHIL.region, mountToken: () => claimed.token() });
    const created = [];
    const provider = {
      id: "fake", version: "0", capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }), check: () => [],
      prepareImage: async () => ({ ok: true, value: "agentrun/computer:test" }),
      list: async () => ({ ok: true, value: [] }),
      create: async (spec) => (created.push(spec), { ok: true, value: { id: "c1", name: "c1" } }),
      connect: async () => ({ ok: false, error: { code: "unreachable", message: "never connected" } }),
      attach: async () => ({ ok: false, error: { code: "not_found", message: "never made" } }),
      release: async () => ({ ok: true, value: undefined }),
    };
    const lines = [];
    const claimStore = { agents: store.agents, sealedKeys: store.sealedKeys, computerLedger: store.computerLedger, settings: store.settings, runs: { get: async () => ({ epoch: 3, runner: "runner-3" }), workspace: async () => null } };
    const answer = await computerForClaim({ runId: "run-1", epoch: 3, server: await serverIdOf(store), startedAt: 1_764_547_200_000, computer: { kind: "sandbox", provider: "e2b" } }, claimStore, {
      mode: 2, kinds: KINDS, sealKey, providers: { e2b: () => provider },
      spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }),
      workspace, check: { readBackOf, epoch: 3 }, revokeMount: () => claimed.revoke(), ...(row.goesOn ? { launchRetry: { pausesMs: [], leastMs: 0, totalMs: 0 } } : {}),
      log: saidTo(lines),
    });
    assert.deepEqual(lines, [], "the claim asked Archil for no mount");
    const error = await firstStart(answer);
    assert.ok(error, "the first start fails");
    if (row.goesOn) {
      assert.ok(created.length > 0, "the computer is made, with the credential this claim minted");
      assert.ok(control.requests.some((one) => one.method === "POST" && one.path === `/api/disks/${ARCHIL.diskId}/users`), "minted");
      assert.deepEqual([...control.users.values()].filter((user) => user.nickname === "agentrun:run-1:3"), [], "and removed once the start failed");
      // What fails the start is this test's computer, which nothing can connect to.
      for (const said of [error.message, ...lines]) assert.ok(!said.includes(lead) && !said.includes(PATH) && !said.includes(KEY), said);
      return;
    }
    assert.deepEqual(created, [], "no computer was made without its mount");
    assert.equal(error.code, "computer_unavailable", `the claim's own failure, not Archil's: ${error.message}`);
    assert.ok(error.message.startsWith("E2B could not start a sandbox computer: the run's folder can't be mounted in it: "), error.message);
    sayOnly(error.message, row.cls, "Archil", "disk", "the run's failure words");
    loggedOnce(lines, lead, "run-1", "claim-disk", row.cls, "the mount");
  });
}
