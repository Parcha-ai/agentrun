// An agent's own Orgo computer, by the persistence contract (spec.owner, capabilities().persistence, release "detach",
// attach under a claim): made with an owner and no lifetime, it has no deadline and no Orgo end, and its name carries
// only its owner's hash. Its labels (the owner's, the claim's run and epoch) and when it was detached are kept in the
// provider's ledger, so list reads them with nothing run inside a computer that is suspended or stopped. Linux detaches
// by suspend (memory and init kept), Windows by stop (its disk kept), and a Mac, which Orgo never stops, takes no owner.
// Orgo offers Linux desktops alone: Windows and macOS are parked (in no configuration), their code kept, and these tests
// keep it honest beside the Linux ones. Against the fakes; nothing reaches the network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ownerFilter, sweep } from "../dist/index.js";
import { API, fakeOrgoApi, fakeOrgoChannel, KEY, WORKSPACE } from "./fake-orgo.mjs";
import { fakeOrgoDesktop, WINDOWS_LABELS } from "./fake-orgo-desktop.mjs";

/** A create's context with a request id of its own: each create here is a new request. */
let requests = 0;
const newRequest = (context = {}) => ({ requestId: `orgo-persist-${++requests}`, ...context });

const { create } = await import("../dist/orgo.js");

const HOUR = 3_600_000;
const OWNER = { agent: "agent-7" };
const OWNER_VALUE = "agent:agent-7";
const LABELS = { "agentrun.run": "run-1", "agentrun.epoch": "1", team: "a" };
const DESKTOP_TIMEOUTS = { requestMs: 2_000, createMs: 2_000, execMs: 2_000, listMs: 2_000, goneMs: 500, pollMs: 5 };
const LINUX_TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 500, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5 };
const dir = mkdtempSync(join(tmpdir(), "computer-orgo-persist-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, "a stand-in for computerd, linux/amd64\n");
test.after(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A ledger as serve's store backs it: async, a fresh copy on every read, and swap a compare-and-set on the row's JSON.
 * gate(was, entry) may return a promise a swap waits for before it compares: a test makes one attach's swap land last.
 */
function storeLedger({ gate } = {}) {
	const rows = new Map();
	return {
		rows,
		put: async (entry) => void rows.set(entry.id, structuredClone(entry)),
		get: async (id) => structuredClone(rows.get(id)),
		list: async () => [...rows.values()].map((entry) => structuredClone(entry)),
		remove: async (id) => void rows.delete(id),
		swap: async (was, entry) => {
			await gate?.(was, entry);
			if (!rows.has(entry.id) || JSON.stringify(rows.get(entry.id)) !== JSON.stringify(was)) return false;
			rows.set(entry.id, structuredClone(entry));
			return true;
		},
	};
}
function desktop(os = "windows", { fake = fakeOrgoDesktop({ os }), ledger = storeLedger() } = {}) {
	const provider = create({ os, apiKey: KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: fake.fetch, timeouts: DESKTOP_TIMEOUTS, ledger });
	return { fake, provider, ledger };
}
function linux({ api = fakeOrgoApi(), channel = fakeOrgoChannel(), ledger = storeLedger(), daemonPath = DAEMON_PATH } = {}) {
	const provider = create({ apiKey: KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: api.fetch, channel, daemonPath, timeouts: LINUX_TIMEOUTS, ledger });
	return { api, channel, provider, ledger };
}
const calls = (api, verb) => api.requests.filter(({ method, path }) => method === "POST" && path.endsWith(`/${verb}`));
const bashCalls = (api) => api.requests.filter(({ path }) => path.endsWith("/bash")).length;
const windowsSpec = (extra = {}) => ({ image: "windows", network: "open", labels: LABELS, owner: OWNER, ...extra });

test("Orgo's persistence: Linux resumes where it was (suspend), Windows comes back from its disk (stop), a Mac declares none; release declares delete alone", () => {
	assert.deepEqual(linux().provider.capabilities().persistence, { keepsState: true, resume: true });
	assert.deepEqual(desktop("windows").provider.capabilities().persistence, { keepsState: true, resume: false });
	assert.equal(desktop("macos").provider.capabilities().persistence, undefined);
	for (const provider of [linux().provider, desktop("windows").provider, desktop("macos").provider]) assert.deepEqual(provider.capabilities().release, ["delete"]);
});

test("Orgo's check(): an agent's spec takes no lifetime; owner is { agent }; the owner and idle-TTL labels are the provider's own; a Mac refuses an owner", () => {
	const { provider } = desktop("windows");
	assert.deepEqual(provider.check(windowsSpec()), []);
	assert.ok(provider.check(windowsSpec({ lifetimeMs: 30 * 60_000 })).some(({ field }) => field === "lifetimeMs"), "an agent's computer has no run deadline");
	assert.ok(provider.check({ image: "windows", network: "open" }).some(({ field }) => field === "lifetimeMs"), "a run's computer still needs one");
	for (const owner of ["agent-7", { agent: "" }]) {
		assert.ok(provider.check(windowsSpec({ owner })).some(({ field }) => field === "owner"), JSON.stringify(owner));
	}
	for (const label of ["agentrun.owner", "agentrun.idle-ttl-ms"]) {
		assert.ok(provider.check(windowsSpec({ labels: { ...LABELS, [label]: "x" } })).some(({ field, message }) => field === "labels" && /provider's own/.test(message)), label);
	}
	const mac = desktop("macos").provider.check({ image: "macos", network: "open", owner: OWNER });
	assert.ok(mac.some(({ field, message }) => field === "owner" && /no persistence/.test(message)), JSON.stringify(mac));
	assert.deepEqual(linux().provider.check({ image: "linux", network: "none", owner: OWNER }), []);
});

test("Orgo Windows: an agent's computer has no deadline or Orgo end; its labels are the ledger's; detach stops it and says when; attach under a claim starts it and takes the claim's run and epoch; a lower epoch is fenced", async () => {
	const { fake, provider, ledger } = desktop("windows");
	const created = await provider.create(windowsSpec(), newRequest());
	assert.equal(created.ok, true, JSON.stringify(created));
	const ref = created.value;
	assert.match(ref.name, /^computer-[0-9a-f]{12}-o[a-z2-7]{16}$/, "the owner's hash, no run, no epoch, no deadline");
	const record = fake.api.computers.get(ref.id);
	assert.equal(record.asked.ends_in_hours, undefined, "no Orgo end");
	const file = JSON.parse(fake.boxOf(ref.id).files.get(WINDOWS_LABELS).toString("utf8"));
	assert.deepEqual([file.labels["agentrun.owner"], file.deadline, file.maxDeadline], [OWNER_VALUE, "none", "none"]);
	assert.deepEqual(ledger.rows.get(ref.id), { id: ref.id, labels: { ...LABELS, "agentrun.owner": OWNER_VALUE } });

	const mine = (await provider.list({ "agentrun.owner": OWNER_VALUE })).value;
	assert.deepEqual(mine.map((info) => [info.ref.id, info.deadline, info.state, info.labels, info.owned, info.owner]), [[ref.id, undefined, "running", { ...LABELS, "agentrun.owner": OWNER_VALUE }, true, OWNER]]);
	assert.deepEqual((await provider.list({ "agentrun.owner": "agent:someone-else" })).value, []);
	assert.deepEqual((await provider.list({ team: "b" })).value, []);
	assert.equal((await provider.list({ "agentrun.run": "run-1", "agentrun.epoch": "1" })).value.length, 1, "the run that holds it finds it by its claim's labels");
	assert.equal((await provider.extend(ref, HOUR)).error.code, "refused", "no deadline to move");

	assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
	assert.equal(record.status, "frozen", "Orgo's stop: its disk archived");
	assert.equal(calls(fake.api, "stop").length, 1);
	const reads = bashCalls(fake.api);
	const [detached] = (await provider.list({ team: "a" })).value;
	assert.equal(bashCalls(fake.api), reads, "a stopped computer's labels come from the ledger, never from inside");
	assert.deepEqual([detached.state, detached.labels["agentrun.owner"]], ["stopped", OWNER_VALUE]);
	assert.ok(detached.detachedAt instanceof Date && Date.now() - detached.detachedAt.getTime() < 60_000, String(detached.detachedAt));
	assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined }, "a second detach of a stopped one is done");
	assert.equal(ledger.rows.get(ref.id).detachedAt, detached.detachedAt.toISOString(), "and keeps when it was first detached");
	assert.equal(calls(fake.api, "stop").length, 1);
	assert.equal((await provider.connect(ref)).error.code, "refused", "a connect does not start it: attach does");

	const attached = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 3 } });
	assert.equal(attached.ok, true, JSON.stringify(attached));
	assert.equal(calls(fake.api, "start").length, 1);
	assert.equal(record.status, "running");
	assert.equal(attached.value.spec.deadline, undefined);
	assert.deepEqual(attached.value.spec.owner, OWNER, "its owner, read back");
	const [back] = (await provider.list({ "agentrun.owner": OWNER_VALUE })).value;
	assert.deepEqual([back.state, back.labels["agentrun.run"], back.labels["agentrun.epoch"], back.labels.team, back.detachedAt], ["running", "run-2", "3", "a", undefined]);
	const written = JSON.parse(fake.boxOf(ref.id).files.get(WINDOWS_LABELS).toString("utf8"));
	assert.deepEqual([written.labels["agentrun.run"], written.labels["agentrun.epoch"]], ["run-2", "3"], "the labels file carries the claim too");

	const fenced = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2 } });
	assert.equal(fenced.ok, false);
	assert.equal(fenced.error.code, "refused");
	assert.match(fenced.error.message, /fenced/);
	assert.equal(ledger.rows.get(ref.id).labels["agentrun.epoch"], "3", "a fenced claim changes nothing");
	assert.equal((await provider.attach({ id: ref.id }, { claim: { run: "run-9", epoch: 1 } })).ok, true, "another run's claim takes it, at any epoch");

	assert.equal((await provider.connect(ref)).ok, true);
	assert.deepEqual(await provider.release(ref, "delete"), { ok: true, value: undefined }, "and it is deleted when its agent is done with it");
	assert.equal(ledger.rows.has(ref.id), false, "its ledger entry with it");
});

test("Orgo: an agent's computer with no ledger entry has unknown labels: listed owned with no owner to an unfiltered list alone, kept by the janitor, never attached or detached, and deleted on request", async () => {
	const fake = fakeOrgoDesktop({ os: "windows" });
	const first = desktop("windows", { fake });
	const ref = (await first.provider.create(windowsSpec(), newRequest())).value;
	const { provider, ledger } = desktop("windows", { fake });
	assert.deepEqual((await provider.list({})).value.map((info) => [info.ref.id, info.labels, info.owned, info.owner]), [[ref.id, {}, true, undefined]]);
	assert.deepEqual((await provider.list({ "agentrun.owner": OWNER_VALUE })).value, [], "no label is proved without the entry, its owner's neither");
	const swept = await sweep(provider, { now: new Date(Date.now() + 10_000 * HOUR), ownerGone: () => true });
	assert.deepEqual(swept, { ok: true, value: { deleted: [], kept: 1 } }, "an owner the janitor cannot read keeps the computer");

	const reads = bashCalls(fake.api);
	for (const [what, result] of [
		["attach", await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2 } })],
		["detach", await provider.release(ref, "detach")],
	]) {
		assert.equal(result.error?.code, "refused", what);
		assert.match(result.error.message, /no entry in the provider's ledger.*release it with delete/, what);
	}
	assert.equal(bashCalls(fake.api), reads, "nothing ran in it");
	assert.deepEqual([calls(fake.api, "stop").length, fake.api.computers.get(ref.id).status, ledger.rows.size], [0, "running", 0], "nothing changed");
	assert.deepEqual(await provider.release(ref, "delete"), { ok: true, value: undefined });
});

test("Orgo: the janitor deletes an agent's computer only when its owner is gone or it has idled past its TTL, never by a deadline", async () => {
	const { provider } = desktop("windows");
	const ref = (await provider.create(windowsSpec({ owner: { agent: "agent-7", idleTtlMs: HOUR } }), newRequest())).value;
	const far = new Date(Date.now() + 1_000 * HOUR);
	assert.deepEqual(await sweep(provider, { now: far, ownerGone: () => false }), { ok: true, value: { deleted: [], kept: 1 } }, "running, held: kept whatever the time");
	await provider.release(ref, "detach");
	assert.deepEqual(await sweep(provider, { ownerGone: () => false }), { ok: true, value: { deleted: [], kept: 1 } }, "detached, within its TTL");
	assert.deepEqual(await sweep(provider, { now: new Date(Date.now() + 2 * HOUR), ownerGone: () => false }), { ok: true, value: { deleted: [ref.name], kept: 0 } }, "detached past its TTL");

	const other = desktop("windows");
	const held = (await other.provider.create(windowsSpec(), newRequest())).value;
	assert.deepEqual(await sweep(other.provider, { now: far, ownerGone: ({ agent }) => agent === "agent-7" }), { ok: true, value: { deleted: [held.name], kept: 0 } }, "its owner gone");
});

test("Orgo: in one workspace, the Linux provider lists no Windows desktop (Orgo's listing names each one's os), so its janitor never sweeps the other provider's agent's computer", async () => {
	const fake = fakeOrgoDesktop({ os: "windows" });
	const ledger = storeLedger();
	const windows = desktop("windows", { fake, ledger }).provider;
	const ref = (await windows.create(windowsSpec(), newRequest())).value;
	const lin = create({ apiKey: KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: fake.fetch, channel: fakeOrgoChannel(), daemonPath: DAEMON_PATH, timeouts: LINUX_TIMEOUTS, ledger });
	assert.deepEqual((await lin.list({})).value, []);
	assert.deepEqual(await sweep(lin, { ownerGone: () => true }), { ok: true, value: { deleted: [], kept: 0 } });
	assert.deepEqual(await sweep(windows, { ownerGone: () => true }), { ok: true, value: { deleted: [ref.name], kept: 0 } }, "its own provider's janitor does");
});

test("Orgo: a run's computer is never detached, never taken under a claim, and one that is not running is never woken by attach", async () => {
	const { fake, provider } = desktop("windows");
	const created = (await provider.create({ image: "windows", lifetimeMs: 30 * 60_000, network: "open", labels: LABELS }, newRequest())).value;
	const detached = await provider.release(created, "detach");
	assert.equal(detached.ok, false);
	assert.match(detached.error.message, /a run's computer, not an agent's own/);
	const claimed = await provider.attach({ id: created.id }, { claim: { run: "run-2", epoch: 2 } });
	assert.equal(claimed.error.code, "refused");
	assert.match(claimed.error.message, /a run's computer/);
	assert.equal((await provider.list({ "agentrun.owner": OWNER_VALUE })).value.length, 0, "an owner's listing never finds a run's computer");
	fake.api.computers.get(created.id).status = "frozen";
	assert.equal((await provider.attach({ id: created.id })).error.code, "refused");
	assert.equal(calls(fake.api, "start").length, 0);
});

test("Orgo macOS: no agent's computer, since Orgo stops no Mac: create with an owner is refused before Orgo is called", async () => {
	const { fake, provider } = desktop("macos");
	const created = await provider.create({ image: "macos", network: "open", owner: OWNER }, newRequest());
	assert.equal(created.ok, false);
	assert.equal(created.error.code, "refused");
	assert.match(created.error.message, /owner/);
	assert.equal(fake.api.requests.filter(({ method }) => method === "POST").length, 0);
	const run = (await provider.create({ image: "macos", lifetimeMs: 30 * 60_000, network: "open", labels: LABELS }, newRequest())).value;
	assert.match((await provider.release(run, "detach")).error.message, /a run's computer/);
});

test("Orgo Linux: an agent's computer's init takes the most this provider gives; detach suspends it with its memory; list reads the ledger, waking nothing; attach under a claim resumes it, init still there", async () => {
	const { api, channel, provider, ledger } = linux();
	const created = await provider.create({ image: "linux", network: "none", labels: LABELS, owner: OWNER }, newRequest());
	assert.equal(created.ok, true, JSON.stringify(created));
	const ref = created.value;
	assert.match(ref.name, /^computer-[0-9a-f]{12}-o[a-z2-7]{16}$/);
	const record = api.computers.get(ref.id);
	assert.equal(record.asked.ends_in_hours, undefined);
	const box = channel.boxOf(ref.id);
	const file = JSON.parse(box.labels);
	assert.deepEqual([file.deadline, file.maxDeadline, file.labels["agentrun.owner"]], ["none", "none", OWNER_VALUE]);
	assert.ok(Date.parse(box.init.deadline) > Date.now() + 700 * HOUR, `init's deadline is the provider's most: ${box.init.deadline}`);
	assert.deepEqual(ledger.rows.get(ref.id).labels, { ...LABELS, "agentrun.owner": OWNER_VALUE });

	assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
	assert.equal(record.status, "suspended");
	assert.equal(calls(api, "suspend").length, 1);
	const before = channel.calls.length;
	const listed = (await provider.list({ "agentrun.owner": OWNER_VALUE, team: "a" })).value;
	assert.equal(channel.calls.length, before, "a suspended one is not woken to read its labels file");
	assert.deepEqual(listed.map(({ state, labels }) => [state, labels.team]), [["stopped", "a"]]);
	assert.ok(listed[0].detachedAt instanceof Date);
	assert.equal((await provider.list({ "agentrun.owner": OWNER_VALUE, team: "b" })).value.length, 0);

	const earlier = 1_764_547_200_000;
	const attached = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2, start: earlier } });
	assert.equal(attached.ok, true, JSON.stringify(attached));
	assert.equal(calls(api, "resume").length, 1);
	assert.deepEqual(attached.value.spec.owner, OWNER);
	assert.equal(record.status, "running");
	assert.equal(attached.value.spec.deadline, undefined);
	assert.deepEqual([JSON.parse(box.labels).labels["agentrun.epoch"], ledger.rows.get(ref.id).labels["agentrun.run"], ledger.rows.get(ref.id).detachedAt], ["2", "run-2", undefined]);
	assert.match((await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1, start: earlier } })).error.message, /fenced/);
	// run-2 removed and made again under its id (another start): its claim at epoch 1 is another run's, never fenced by
	// the earlier run's epoch 2; it takes the computer under its start, and a claim of that start below it is fenced.
	const LATER = 1_764_547_260_000;
	const again = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1, start: LATER } });
	assert.equal(again.ok, true, JSON.stringify(again));
	const carried = (labels) => [labels["agentrun.run"], labels["agentrun.epoch"], labels["agentrun.run.start"]];
	assert.deepEqual([carried(ledger.rows.get(ref.id).labels), carried(JSON.parse(box.labels).labels)], [["run-2", "1", String(LATER)], ["run-2", "1", String(LATER)]]);
	const below = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 0, start: LATER } });
	assert.match(below.error?.message ?? "", new RegExp(`fenced: .* held by run "run-2" started at ${LATER} at epoch 1, above this claim's 0`));
	assert.equal((await provider.extend(ref, HOUR)).error.code, "refused");
	assert.deepEqual(await provider.release(ref, "delete"), { ok: true, value: undefined });
	assert.equal(ledger.rows.has(ref.id), false);
});

const linuxSpec = (extra = {}) => ({ image: "linux", network: "none", labels: LABELS, owner: OWNER, ...extra });

test("Orgo Linux check(): an agent's spec takes no lifetime; owner is { agent }; the owner and idle-TTL labels are the provider's own", () => {
	const { provider } = linux();
	assert.deepEqual(provider.check(linuxSpec()), []);
	assert.ok(provider.check(linuxSpec({ lifetimeMs: 30 * 60_000 })).some(({ field }) => field === "lifetimeMs"), "an agent's computer has no run deadline");
	assert.ok(provider.check({ image: "linux", network: "none" }).some(({ field }) => field === "lifetimeMs"), "a run's computer still needs one");
	for (const owner of ["agent-7", { agent: "" }]) {
		assert.ok(provider.check(linuxSpec({ owner })).some(({ field }) => field === "owner"), JSON.stringify(owner));
	}
	for (const label of ["agentrun.owner", "agentrun.idle-ttl-ms"]) {
		assert.ok(provider.check(linuxSpec({ labels: { ...LABELS, [label]: "x" } })).some(({ field, message }) => field === "labels" && /provider's own/.test(message)), label);
	}
});

test("Orgo Linux: an owner that names its server: one agent id on two servers is two hashes, each listed by its own filter alone, and attached with no drift", async () => {
	const api = fakeOrgoApi();
	const channel = fakeOrgoChannel();
	const ledger = storeLedger();
	const { provider } = linux({ api, channel, ledger });
	const mine = { agent: "agent-7", server: "0123456789ab" };
	const theirs = { agent: "agent-7", server: "ba9876543210" };
	const a = (await provider.create(linuxSpec({ owner: mine }), newRequest())).value;
	const b = (await provider.create(linuxSpec({ owner: theirs }), newRequest())).value;
	assert.notEqual(a.name.split("-o")[1], b.name.split("-o")[1], "two owner hashes");
	assert.match(a.name, /^computer-[0-9a-f]{12}-o[a-z2-7]{16}$/);
	assert.deepEqual(ledger.rows.get(a.id).labels["agentrun.owner-server"], "0123456789ab");
	const listed = (await provider.list(ownerFilter(mine))).value;
	assert.deepEqual(listed.map((info) => [info.ref.id, info.owner]), [[a.id, mine]]);
	assert.deepEqual((await provider.list({ "agentrun.owner-server": "0123456789ab" })).value.map((info) => info.ref.id), [a.id], "the server's label alone lists its own agents' computers");
	await provider.release(a, "detach");
	const attached = await provider.attach({ id: a.id }, { claim: { run: "run-2", epoch: 1 } });
	assert.equal(attached.ok, true, JSON.stringify(attached));
	assert.deepEqual(attached.value.spec.owner, mine);
	for (const ref of [a, b]) assert.deepEqual(await provider.release(ref, "delete"), { ok: true, value: undefined });
});

test("Orgo Linux: a second detach of a suspended computer is done and keeps when it was first detached; a connect never resumes it; its ledger outlives the provider", async () => {
	const api = fakeOrgoApi();
	const channel = fakeOrgoChannel();
	const ledger = storeLedger();
	const first = linux({ api, channel, ledger }).provider;
	const ref = (await first.create(linuxSpec(), newRequest())).value;
	assert.deepEqual(await first.release(ref, "detach"), { ok: true, value: undefined });
	const at = ledger.rows.get(ref.id).detachedAt;
	assert.ok(typeof at === "string" && !Number.isNaN(Date.parse(at)), String(at));
	assert.deepEqual(await first.release(ref, "detach"), { ok: true, value: undefined });
	assert.equal(ledger.rows.get(ref.id).detachedAt, at);
	assert.equal(calls(api, "suspend").length, 1, "a suspended one is not suspended again");
	assert.equal((await first.connect(ref)).error.code, "refused", "a connect does not resume it: attach does");
	assert.equal(calls(api, "resume").length, 0);

	// A new provider over the same ledger, as a restarted server: it lists the agent's computer and attaches it.
	const second = linux({ api, channel, ledger }).provider;
	const [listed] = (await second.list({ "agentrun.owner": OWNER_VALUE })).value;
	assert.deepEqual([listed.ref.id, listed.state, listed.owner, listed.detachedAt?.toISOString()], [ref.id, "stopped", OWNER, at]);
	const attached = await second.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
	assert.equal(attached.ok, true, JSON.stringify(attached));
	assert.equal(calls(api, "resume").length, 1);
	assert.equal((await second.connect(ref)).ok, true);
	assert.deepEqual(await second.release(ref, "delete"), { ok: true, value: undefined });
});

test("Orgo Linux: an agent's computer with no ledger entry has unknown labels: listed owned with no owner to an unfiltered list alone, kept by the janitor, never attached or detached, and deleted on request", async () => {
	const api = fakeOrgoApi();
	const channel = fakeOrgoChannel();
	const ref = (await linux({ api, channel }).provider.create(linuxSpec(), newRequest())).value;
	const { provider, ledger } = linux({ api, channel });
	assert.deepEqual((await provider.list({})).value.map((info) => [info.ref.id, info.labels, info.owned, info.owner]), [[ref.id, {}, true, undefined]]);
	assert.deepEqual((await provider.list({ "agentrun.owner": OWNER_VALUE })).value, [], "no label is proved without the entry, its owner's neither");
	const swept = await sweep(provider, { now: new Date(Date.now() + 10_000 * HOUR), ownerGone: () => true });
	assert.deepEqual(swept, { ok: true, value: { deleted: [], kept: 1 } }, "an owner the janitor cannot read keeps the computer");

	const ran = channel.calls.length;
	for (const [what, result] of [
		["attach", await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2 } })],
		["detach", await provider.release(ref, "detach")],
	]) {
		assert.equal(result.error?.code, "refused", what);
		assert.match(result.error.message, /no entry in the provider's ledger.*release it with delete/, what);
	}
	assert.equal(channel.calls.length, ran, "nothing ran in it");
	assert.deepEqual([calls(api, "suspend").length, api.computers.get(ref.id).status, ledger.rows.size], [0, "running", 0], "nothing changed");
	assert.deepEqual(await provider.release(ref, "delete"), { ok: true, value: undefined });
});

test("Orgo Linux: the janitor deletes an agent's computer only when its owner is gone or it has idled past its TTL, never by a deadline", async () => {
	const { provider } = linux();
	const ref = (await provider.create(linuxSpec({ owner: { agent: "agent-7", idleTtlMs: HOUR } }), newRequest())).value;
	const far = new Date(Date.now() + 1_000 * HOUR);
	assert.deepEqual(await sweep(provider, { now: far, ownerGone: () => false }), { ok: true, value: { deleted: [], kept: 1 } }, "running, held: kept whatever the time");
	await provider.release(ref, "detach");
	assert.deepEqual(await sweep(provider, { ownerGone: () => false }), { ok: true, value: { deleted: [], kept: 1 } }, "detached, within its TTL");
	assert.deepEqual(await sweep(provider, { now: new Date(Date.now() + 2 * HOUR), ownerGone: () => false }), { ok: true, value: { deleted: [ref.name], kept: 0 } }, "detached past its TTL");

	const other = linux();
	const held = (await other.provider.create(linuxSpec(), newRequest())).value;
	assert.deepEqual(await sweep(other.provider, { now: far, ownerGone: ({ agent }) => agent === "agent-7" }), { ok: true, value: { deleted: [held.name], kept: 0 } }, "its owner gone");
});

test("Orgo Linux: a run's computer is never detached, never taken under a claim, and one that is not running is never woken by attach", async () => {
	const { api, provider } = linux();
	const created = (await provider.create({ image: "linux", lifetimeMs: 30 * 60_000, network: "none", labels: LABELS }, newRequest())).value;
	const detached = await provider.release(created, "detach");
	assert.equal(detached.ok, false);
	assert.match(detached.error.message, /a run's computer, not an agent's own/);
	assert.equal(api.computers.get(created.id).status, "running", "it runs on");
	const claimed = await provider.attach({ id: created.id }, { claim: { run: "run-2", epoch: 2 } });
	assert.equal(claimed.error.code, "refused");
	assert.match(claimed.error.message, /a run's computer/);
	assert.equal((await provider.list({ "agentrun.owner": OWNER_VALUE })).value.length, 0, "an owner's listing never finds a run's computer");
	api.computers.get(created.id).status = "suspended";
	assert.equal((await provider.attach({ id: created.id })).error.code, "refused");
	assert.deepEqual([calls(api, "resume").length, calls(api, "start").length], [0, 0]);
});

/** A gate that holds the first swap `when` picks until open() is called; reached resolves once that swap is held. */
function holdOnce(when) {
	let reached;
	let open;
	const held = { reached: new Promise((done) => (reached = done)), opened: new Promise((done) => (open = done)), open: () => open(), taken: false };
	held.gate = (was, entry) => {
		if (held.taken || !when(was, entry)) return undefined;
		held.taken = true;
		reached();
		return held.opened;
	};
	return held;
}

const OWNED_MAX = "9999-12-31T23:59:59.000Z";
const epochOf = (entry) => entry.labels["agentrun.epoch"];

test("Orgo: two processes' attaches of one agent's computer under one run's claims at epochs 1 and 2 race: an epoch-1 take that lands last is fenced, one that holds the entry keeps epoch 2 off until it settles, one whose marker went stale and was taken over fails its settle; the ledger ends at epoch 2 (Linux and Windows)", async () => {
	// Two providers over one ledger and one Orgo: two processes, so nothing but the ledger orders them.
	const kinds = [
		["linux", (ledger) => {
			const made = linux({ ledger });
			return { provider: made.provider, other: linux({ api: made.api, channel: made.channel, ledger }).provider, api: made.api, spec: linuxSpec(), wake: "resume" };
		}],
		["windows", (ledger) => {
			const made = desktop("windows", { ledger });
			return { provider: made.provider, other: desktop("windows", { fake: made.fake, ledger }).provider, api: made.fake.api, spec: windowsSpec(), wake: "start" };
		}],
	];
	// The epoch-1 attach's take (run-1's entry to run-2's at epoch 1, busy), or its settle (its marker cleared, after its
	// take, wake and checks): held there with its marker in force, or with its marker gone stale meanwhile, as when the
	// process holding it stalls past BUSY_MS.
	const takes = (was, entry) => epochOf(entry) === "1" && entry.labels["agentrun.run"] === "run-2" && was.labels["agentrun.run"] === "run-1";
	const settles = (was, entry) => epochOf(was) === "1" && was.labels["agentrun.run"] === "run-2" && was.busy !== undefined && entry.busy === undefined;
	const holds = [
		["its take", takes, false],
		["its settle", settles, false],
		["its settle, its marker gone stale", settles, true],
	];
	for (const [os, make] of kinds) {
		for (const [what, when, stale] of holds) {
			const held = holdOnce(when);
			const ledger = storeLedger({ gate: held.gate });
			const { provider, other, api, spec, wake } = make(ledger);
			const ref = (await provider.create(spec, newRequest())).value;
			assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
			const lower = provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
			await held.reached;
			if (stale) ledger.rows.get(ref.id).busy.since = new Date(0).toISOString();
			const higher = await other.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2 } });
			if (what === "its settle") {
				// The epoch-1 attach holds the entry until it settles it: the epoch-2 one is refused meanwhile, and attaches after.
				assert.match(higher.error?.message ?? "", /busy \(being attached\)/, `${os}, ${what}`);
				held.open();
				assert.equal((await lower).ok, true, `${os}, ${what}`);
				assert.equal((await other.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2 } })).ok, true, `${os}, ${what}`);
			} else {
				assert.equal(higher.ok, true, `${os}, ${what}: ${JSON.stringify(higher)}`);
				held.open();
				// Its take re-reads and is fenced; its settle finds the entry changed, an error, never ok.
				const lost = await lower;
				assert.equal(lost.ok, false, `${os}, ${what}`);
				assert.equal(lost.error.code, "refused");
				assert.match(lost.error.message, stale ? /fenced: .*ledger entry changed while this being attached \(run "run-2" at epoch 1\) held it/ : /fenced/, `${os}, ${what}`);
			}
			const row = ledger.rows.get(ref.id);
			assert.deepEqual([row.labels["agentrun.run"], epochOf(row), row.detachedAt, row.busy], ["run-2", "2", undefined, undefined], `${os}, ${what}: the higher epoch stays, settled`);
			assert.equal(api.computers.get(ref.id).status, "running", `${os}, ${what}: the epoch-2 attach's computer runs on`);
			assert.equal(calls(api, wake).length, 1, `${os}, ${what}: woken once`);
			assert.equal(calls(api, wake === "resume" ? "suspend" : "stop").length, 1, `${os}, ${what}: the lost attach put nothing back`);
		}
	}
});

test("Orgo: an attach or detach whose busy marker went stale and was taken over answers with an error, never ok, and settles nothing over the entry its taker holds (Linux and Windows)", async () => {
	const kinds = [
		["linux", (ledger) => {
			const made = linux({ ledger });
			return { provider: made.provider, other: linux({ api: made.api, channel: made.channel, ledger }).provider, spec: linuxSpec() };
		}],
		["windows", (ledger) => {
			const made = desktop("windows", { ledger });
			return { provider: made.provider, other: desktop("windows", { fake: made.fake, ledger }).provider, spec: windowsSpec() };
		}],
	];
	for (const [os, make] of kinds) {
		// The detach's settle (its marker cleared, marked detached) held while its marker goes stale and an attach takes over.
		const held = holdOnce((was, entry) => was.busy?.doing === "being detached" && entry.busy === undefined);
		const ledger = storeLedger({ gate: held.gate });
		const { provider, other, spec } = make(ledger);
		const ref = (await provider.create(spec, newRequest())).value;
		const detach = provider.release(ref, "detach");
		await held.reached;
		ledger.rows.get(ref.id).busy.since = new Date(0).toISOString();
		const attached = await other.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
		assert.equal(attached.ok, true, `${os}: ${JSON.stringify(attached)}`);
		held.open();
		const lost = await detach;
		assert.equal(lost.ok, false, `${os}: the detach whose settle found the entry changed is an error`);
		assert.match(lost.error.message, /fenced: .*ledger entry changed while this being detached .* held it/, os);
		const row = ledger.rows.get(ref.id);
		assert.deepEqual([row.labels["agentrun.run"], row.detachedAt, row.busy], ["run-2", undefined, undefined], `${os}: the attach's entry, held, never marked detached by the lost detach`);
		assert.deepEqual(await other.release(ref, "detach"), { ok: true, value: undefined }, `${os}: the entry is free, not left busy`);
	}
});

test("Orgo Linux: an agent's computer's init starts with a most that is none in practice, and each attach moves its deadline maxLifetimeMs out", async () => {
	const { channel, provider } = linux();
	const ref = (await provider.create(linuxSpec(), newRequest())).value;
	const box = channel.boxOf(ref.id);
	assert.equal(box.init.max, OWNED_MAX);
	const first = Date.parse(box.init.deadline);
	assert.ok(first > Date.now() + 719 * HOUR && first <= Date.now() + 720 * HOUR, box.init.deadline);
	assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
	// Suspend keeps init and the deadline it had; an hour left of it, as after a long first run and detach.
	box.init.deadline = new Date(Date.now() + HOUR).toISOString();
	const before = Date.now();
	const attached = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
	assert.equal(attached.ok, true, JSON.stringify(attached));
	assert.equal(box.extended.length, 1, "deadline.extend, once");
	assert.ok(Date.parse(box.init.deadline) >= before + 720 * HOUR, `moved maxLifetimeMs out: ${box.init.deadline}`);
	assert.equal(box.stopped, undefined, "the daemon answered at this version: it was kept");
});

test("Orgo Linux: an attach that finds an agent's computer's daemon of another version, or none answering, stops the old init, installs this provider's daemon again and attaches, the computer kept; a run's computer is refused instead", async () => {
	const { api, channel, provider } = linux();
	const ref = (await provider.create(linuxSpec(), newRequest())).value;
	const box = channel.boxOf(ref.id);
	const uploads = () => channel.calls.filter(({ op, computer }) => op === "upload" && computer === ref.id).length;
	assert.equal(uploads(), 1);
	assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
	box.init.version = "0.0.1";
	const upgraded = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
	assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
	assert.equal(box.stopped, 1, "the old init stopped");
	assert.equal(uploads(), 2, "the daemon uploaded again");
	const stopAt = channel.calls.findIndex((call) => call.kind === "orgo-stop-init");
	assert.ok(channel.calls.slice(stopAt).some((call) => call.kind === "orgo-primary-sync"), "a desktop booted again from its disk runs Orgo's PRIMARY autocutsel again: the replace ends it too");
	assert.deepEqual([box.init.version, box.init.max], [undefined, OWNED_MAX], "a new init, this version, no most in practice");
	assert.match(upgraded.value.notes[0], /daemon in .* was replaced .* its disk kept, since its daemon was version 0\.0\.1/);
	assert.deepEqual([upgraded.value.id, api.computers.get(ref.id).status, JSON.parse(box.labels).labels["agentrun.epoch"]], [ref.id, "running", "1"], "the same computer, its labels file carrying the claim");

	assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
	box.init = undefined; // init ended at its deadline while the desktop was detached
	const revived = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2 } });
	assert.equal(revived.ok, true, JSON.stringify(revived));
	assert.equal(box.stopped, 2);
	assert.match(revived.value.notes[0], /did not answer/);
	assert.equal(api.requests.filter(({ method, path }) => method === "POST" && path === "/computers").length, 1, "never a new computer");

	const run = (await provider.create({ image: "linux", lifetimeMs: 30 * 60_000, network: "none", labels: LABELS }, newRequest())).value;
	channel.boxOf(run.id).init.version = "0.0.1";
	const refused = await provider.attach({ id: run.id });
	assert.equal(refused.error?.code, "refused");
	assert.match(refused.error.message, /version "?0\.0\.1/);
	assert.equal(channel.boxOf(run.id).stopped, undefined, "a run's daemon is never replaced");
});

test("Orgo Linux: an attach whose agent's computer's daemon needs replacing while this server has no daemon binary is no_daemon, naming the file and how this checkout builds it; the old init is left running", async () => {
	const daemonPath = join(dir, "computerd-removed");
	writeFileSync(daemonPath, "a stand-in for computerd, linux/amd64\n");
	const { channel, provider } = linux({ daemonPath });
	const ref = (await provider.create(linuxSpec(), newRequest())).value;
	const box = channel.boxOf(ref.id);
	assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
	box.init.version = "0.0.1";
	unlinkSync(daemonPath);
	const attached = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
	assert.equal(attached.ok, false);
	assert.equal(attached.error.code, "no_daemon");
	assert.match(attached.error.message, /daemon needs replacing, since .*0\.0\.1.*, and there is no daemon binary at /);
	// The attach puts the computer back as it found it (suspended), and says so after.
	assert.ok(attached.error.message.includes(`no daemon binary at ${daemonPath}: run \`pnpm --filter @parcha/agentrun-computer run build:daemon\`; `), attached.error.message);
	assert.equal(box.stopped, undefined, "the old init is never stopped for a daemon it can't replace");
});

test("Orgo Linux: two attaches at once of an agent's computer whose daemon needs replacing, at epochs 1 and 2: in one process they take turns, in two the ledger keeps them apart; the older never stops the init the newer started", async () => {
	// One process: both start at once; the epoch-1 attach replaces the daemon, the epoch-2 one waits its turn, then finds
	// it at this version and keeps it.
	{
		const { channel, provider, ledger } = linux();
		const ref = (await provider.create(linuxSpec(), newRequest())).value;
		const box = channel.boxOf(ref.id);
		assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
		box.init.version = "0.0.1";
		const [older, newer] = await Promise.all([1, 2].map((epoch) => provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch } })));
		assert.equal(older.ok, true, JSON.stringify(older));
		assert.equal(newer.ok, true, JSON.stringify(newer));
		assert.equal(box.stopped, 1, "one init stopped: the old version's");
		assert.equal(box.init.version, undefined, "the init the epoch-1 attach started runs on, this version");
		assert.equal(newer.value.notes?.some((note) => /was replaced/.test(note)) ?? false, false, "the epoch-2 attach replaced nothing");
		assert.deepEqual([epochOf(ledger.rows.get(ref.id)), ledger.rows.get(ref.id).busy], ["2", undefined]);
	}
	// Two processes, the epoch-1 attach stalled past BUSY_MS right before its stop, so the epoch-2 attach takes the entry
	// over and replaces the daemon: the older's renew, landing after, finds the entry changed, and it stops nothing and
	// puts nothing back to sleep.
	{
		const replacing = (was, entry) => entry.busy?.doing === "its daemon being replaced by an attach" && epochOf(entry) === "1";
		const lowerMarks = holdOnce(replacing);
		const ledger = storeLedger({ gate: lowerMarks.gate });
		const { api, channel, provider } = linux({ ledger });
		const other = linux({ api, channel, ledger }).provider;
		const ref = (await provider.create(linuxSpec(), newRequest())).value;
		const box = channel.boxOf(ref.id);
		assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
		box.init.version = "0.0.1";
		const lower = provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
		await lowerMarks.reached;
		ledger.rows.get(ref.id).busy.since = new Date(0).toISOString();
		const higher = await other.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2 } });
		assert.equal(higher.ok, true, JSON.stringify(higher));
		assert.match(higher.value.notes[0], /was replaced/);
		const started = box.init;
		lowerMarks.open();
		const lost = await lower;
		assert.match(lost.error?.message ?? "", /daemon needs replacing, since .*, and is left as it is: fenced: .*ledger entry changed/);
		assert.match(lost.error.message, /runs on, not suspended again/);
		assert.equal(box.stopped, 1, "the epoch-1 attach stopped nothing");
		assert.equal(box.init, started, "the init the epoch-2 attach started runs on");
		assert.deepEqual([api.computers.get(ref.id).status, epochOf(ledger.rows.get(ref.id)), ledger.rows.get(ref.id).busy], ["running", "2", undefined], "nor did it put the computer back to sleep");
	}
	// Two processes, the epoch-1 attach holding the entry: the epoch-2 attach is refused while the daemon is replaced, and
	// attaches once it is, the epoch-1 attach's init kept.
	{
		const ledger = storeLedger();
		const { api, channel, provider } = linux({ ledger });
		const other = linux({ api, channel, ledger }).provider;
		const ref = (await provider.create(linuxSpec(), newRequest())).value;
		const box = channel.boxOf(ref.id);
		assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
		box.init.version = "0.0.1";
		const swap = ledger.swap.bind(ledger);
		let during;
		ledger.swap = async (was, entry) => {
			const swapped = await swap(was, entry);
			if (entry.busy?.doing === "its daemon being replaced by an attach" && during === undefined) during = await other.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2 } });
			return swapped;
		};
		const lower = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
		ledger.swap = swap;
		assert.equal(lower.ok, true, JSON.stringify(lower));
		assert.match(during?.error?.message ?? "", /busy \(its daemon being replaced by an attach\)/);
		const started = box.init;
		const higher = await other.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2 } });
		assert.equal(higher.ok, true, JSON.stringify(higher));
		assert.deepEqual([box.stopped, box.init === started, epochOf(ledger.rows.get(ref.id))], [1, true, "2"]);
	}
});

test("Orgo: a detach marks the ledger entry busy while it suspends (Linux) or stops (Windows), so another process's attach is refused meanwhile, and marks it detached from that entry alone (Linux and Windows)", async () => {
	const kinds = [
		["linux", () => {
			const made = linux();
			return { ...made, second: linux({ api: made.api, channel: made.channel, ledger: made.ledger }).provider, spec: linuxSpec() };
		}],
		["windows", () => {
			const made = desktop("windows");
			return { ...made, second: desktop("windows", { fake: made.fake, ledger: made.ledger }).provider, api: made.fake.api, spec: windowsSpec() };
		}],
	];
	for (const [os, make] of kinds) {
		const { provider, second, ledger, spec } = make();
		const ref = (await provider.create(spec, newRequest())).value;
		const swap = ledger.swap.bind(ledger);
		let during;
		ledger.swap = async (was, entry) => {
			const swapped = await swap(was, entry);
			if (entry.busy !== undefined && during === undefined) during = await second.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
			return swapped;
		};
		assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined }, os);
		ledger.swap = swap;
		assert.match(during?.error?.message ?? "", /busy \(being detached\)/, `${os}: the attach was kept off while it went to sleep`);
		const row = ledger.rows.get(ref.id);
		assert.deepEqual([row.labels["agentrun.run"], typeof row.detachedAt, row.busy], ["run-1", "string", undefined], `${os}: detached, the marker cleared, the labels as they were`);
		assert.equal((await second.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } })).ok, true, `${os}: attached once detached`);
	}
});

test("Orgo: an attach that wakes an agent's computer and then fails a check suspends (Linux) or stops (Windows) it again, as it was found; one refused before the wake wakes nothing", async () => {
	const other = "computer-0123456789ab-oaaaaaaaaaaaaaaaa";
	const kinds = [
		["linux", () => {
			const made = linux();
			return { ...made, spec: linuxSpec(), wake: "resume", sleep: "suspend", asleep: "suspended", tamper: (id) => { const box = made.channel.boxOf(id); const file = box.labels; box.labels = JSON.stringify({ ...JSON.parse(file), name: other }); return () => void (box.labels = file); } };
		}],
		["windows", () => {
			const made = desktop("windows");
			return { ...made, api: made.fake.api, spec: windowsSpec(), wake: "start", sleep: "stop", asleep: "frozen", tamper: (id) => { const files = made.fake.boxOf(id).files; const file = files.get(WINDOWS_LABELS); files.set(WINDOWS_LABELS, Buffer.from(JSON.stringify({ ...JSON.parse(file.toString("utf8")), name: other }))); return () => void files.set(WINDOWS_LABELS, file); } };
		}],
	];
	for (const [os, make] of kinds) {
		const { api, provider, ledger, spec, wake, sleep, asleep, tamper } = make();
		const ref = (await provider.create(spec, newRequest())).value;
		assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
		const detachedAt = ledger.rows.get(ref.id).detachedAt;
		const restore = tamper(ref.id);
		const failed = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
		assert.equal(failed.error?.code, "refused", os);
		assert.match(failed.error.message, /does not match this provider.*again, as it was found/, os);
		assert.deepEqual([calls(api, wake).length, calls(api, sleep).length, api.computers.get(ref.id).status], [1, 2, asleep], `${os}: woken, then put back`);
		assert.equal(ledger.rows.get(ref.id).detachedAt, detachedAt, `${os}: still detached since then`);

		restore();
		assert.equal((await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 3 } })).ok, true, os);
		assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
		const fenced = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2 } });
		assert.match(fenced.error?.message ?? "", /fenced/, os);
		assert.deepEqual([calls(api, wake).length, calls(api, sleep).length, api.computers.get(ref.id).status], [2, 3, asleep], `${os}: a fenced claim woke nothing and put nothing back`);
	}
});

test("Orgo: while a failed attach puts an agent's computer back to sleep, another process's newer claim is refused, so the put-back never sleeps a computer that claim took; once it is done, the newer claim attaches (Linux and Windows)", async () => {
	const other = "computer-0123456789ab-oaaaaaaaaaaaaaaaa";
	const kinds = [
		["linux", () => {
			const made = linux();
			const second = linux({ api: made.api, channel: made.channel, ledger: made.ledger }).provider;
			return { ...made, second, spec: linuxSpec(), sleep: "suspend", tamper: (id) => { const box = made.channel.boxOf(id); const file = box.labels; box.labels = JSON.stringify({ ...JSON.parse(file), name: other }); return () => void (box.labels = file); } };
		}],
		["windows", () => {
			const made = desktop("windows");
			const second = desktop("windows", { fake: made.fake, ledger: made.ledger }).provider;
			return { ...made, second, api: made.fake.api, spec: windowsSpec(), sleep: "stop", tamper: (id) => { const files = made.fake.boxOf(id).files; const file = files.get(WINDOWS_LABELS); files.set(WINDOWS_LABELS, Buffer.from(JSON.stringify({ ...JSON.parse(file.toString("utf8")), name: other }))); return () => void files.set(WINDOWS_LABELS, file); } };
		}],
	];
	for (const [os, make] of kinds) {
		const { api, provider, second, ledger, spec, sleep, tamper } = make();
		const ref = (await provider.create(spec, newRequest())).value;
		assert.deepEqual(await provider.release(ref, "detach"), { ok: true, value: undefined });
		const restore = tamper(ref.id);
		// The newer claim (another process: a second provider over the same ledger) lands the moment the put-back has
		// marked the entry, before its suspend or stop.
		const swap = ledger.swap.bind(ledger);
		let newer;
		ledger.swap = async (was, entry) => {
			const swapped = await swap(was, entry);
			if (/put back/.test(entry.busy?.doing ?? "") && newer === undefined) newer = await second.attach({ id: ref.id }, { claim: { run: "run-3", epoch: 1 } });
			return swapped;
		};
		const failed = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
		ledger.swap = swap;
		assert.match(failed.error?.message ?? "", /again, as it was found/, `${os}: the failed attach put it back`);
		assert.match(newer?.error?.message ?? "", /busy \(being put back to sleep by an attach that failed\)/, `${os}: the newer claim was kept off meanwhile`);
		assert.equal(ledger.rows.get(ref.id).busy, undefined, `${os}: the marker is cleared`);
		restore();
		const sleeps = calls(api, sleep).length;
		const attached = await second.attach({ id: ref.id }, { claim: { run: "run-3", epoch: 1 } });
		assert.equal(attached.ok, true, `${os}: ${attached.error?.message}`);
		assert.equal(calls(api, sleep).length, sleeps, `${os}: nothing put the newer claim's computer to sleep`);
		assert.equal(ledger.rows.get(ref.id).labels["agentrun.run"], "run-3", os);
	}
});

// provider.persistence (Full) runs in the computer (env, files, a process): the Linux fake has no daemon to run it, and
// the case is written for a POSIX shell, so on Windows it skips. It runs live; the tests above cover the same steps.
test("Orgo: a delete under a claim deletes an agent's computer only while it carries exactly that claim and no attach or detach holds it; a later claim's, a busy one and a run's computer are left as they are (Linux and Windows)", async () => {
	const kinds = [
		["linux", () => {
			const made = linux();
			return { ...made, other: linux({ api: made.api, channel: made.channel, ledger: made.ledger }).provider, spec: linuxSpec(), run: { image: "linux", lifetimeMs: 30 * 60_000, network: "none", labels: LABELS } };
		}],
		["windows", () => {
			const made = desktop("windows");
			return { ...made, api: made.fake.api, other: desktop("windows", { fake: made.fake, ledger: made.ledger }).provider, spec: windowsSpec(), run: { image: "windows", lifetimeMs: 30 * 60_000, network: "open", labels: LABELS } };
		}],
	];
	const exists = (api, id) => api.computers.has(id) && !api.computers.get(id).deleted;
	for (const [os, make] of kinds) {
		const { api, provider, other, ledger, spec, run } = make();
		// Made under run-1's claim at epoch 1 (LABELS); a later claim (epoch 2) took it: the epoch-1 claim's delete is fenced.
		const adopted = (await provider.create(spec, newRequest())).value;
		assert.equal((await other.attach({ id: adopted.id }, { claim: { run: "run-1", epoch: 2 } })).ok, true, os);
		const fenced = await provider.release(adopted, "delete", { claim: { run: "run-1", epoch: 1 } });
		assert.match(fenced.error?.message ?? "", /fenced: .* carries run "run-1" at epoch 2, not this claim's \(run "run-1" at epoch 1\)/, os);
		assert.equal(exists(api, adopted.id), true, `${os}: the later claim's computer runs on`);
		assert.equal(epochOf(ledger.rows.get(adopted.id)), "2", os);
		// One an attach holds (busy) is left too.
		ledger.rows.get(adopted.id).busy = { since: new Date().toISOString(), doing: "being attached" };
		assert.match((await provider.release(adopted, "delete", { claim: { run: "run-1", epoch: 2 } })).error?.message ?? "", /busy \(being attached\)/, os);
		assert.equal(exists(api, adopted.id), true, os);
		delete ledger.rows.get(adopted.id).busy;
		// Still the claim's: deleted, its entry gone.
		assert.deepEqual(await provider.release(adopted, "delete", { claim: { run: "run-1", epoch: 2 } }), { ok: true, value: undefined }, os);
		assert.deepEqual([exists(api, adopted.id), ledger.rows.has(adopted.id)], [false, false], os);
		// A run's computer is no claim's to delete this way.
		const runs = (await provider.create(run, newRequest())).value;
		assert.match((await provider.release(runs, "delete", { claim: { run: "run-1", epoch: 1 } })).error?.message ?? "", /a run's computer: a delete under a claim is an agent's own computer's alone/, os);
		assert.equal(exists(api, runs.id), true, os);
	}
});

test("the conformance suite's Core persistence cases, provider.owner and provider.detach, pass on the Linux, Windows and macOS fakes", async () => {
	const { runConformance, conformanceCases } = await import("../dist/conformance/index.js");
	const cases = conformanceCases.filter(({ id }) => ["provider.owner", "provider.detach"].includes(id));
	assert.equal(cases.length, 2);
	for (const [image, provider] of [
		["linux", linux().provider],
		["windows", desktop("windows").provider],
		["macos", desktop("macos").provider],
	]) {
		const report = await runConformance(provider, { image, cases, patience: 5_000, caseTimeoutMs: 60_000 });
		const statuses = Object.fromEntries(report.results.map(({ id, status, reason }) => [id, status === "pass" ? status : `${status}: ${reason}`]));
		assert.deepEqual(statuses, { "provider.owner": "pass", "provider.detach": "pass" }, image);
		assert.deepEqual(report.cleanup.left, [], image);
	}
});
