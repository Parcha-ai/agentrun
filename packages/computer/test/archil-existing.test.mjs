// A machine somebody else made, opened by its id for one caller at a time (HostedProvider.openExisting), on sandboxes of
// the SDK's stand-in (fake-archil-sandbox.mjs): what is read before anything is sent, what a machine is refused for, the
// caller's number, the folder, and that nothing here starts, wakes, pauses, stops, limits or deletes. Nothing reaches Archil.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fakeArchil, KEY, REGION } from "./fake-archil-sandbox.mjs";
import { fakeHost } from "./fake-host.mjs";

const { ArchilProvider } = await import("../dist/archil.js");
const { HostedProvider } = await import("../dist/hosted/provider.js");
const { FOLDER_MISSING, FOLDER_READ_ONLY, folderCommand } = await import("../dist/hosted/scripts.js");

const dir = mkdtempSync(join(tmpdir(), "computer-existing-"));
const DAEMON_PATH = join(dir, "computerd");
const DAEMON = Buffer.from("a stand-in for this release's computerd\n");
writeFileSync(DAEMON_PATH, DAEMON);
test.after(() => rmSync(dir, { recursive: true, force: true }));

const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 500, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5 };
const FOLDER = "/work/repo";
/** Every call of the vendor's that changes a machine, or has it end. */
const CHANGES = ["create", "fork", "start", "stop", "pause", "resume", "setTimeout", "updateNetwork", "createPortToken", "deletePortToken", "delete"];

/** A machine of somebody else's on the account, by default one that runs, denies all outbound and has no daemon. */
function theirs({ box = {}, options = {}, host = {}, ...fields } = {}) {
	const vendor = fakeArchil({ host });
	test.after(() => vendor.cleanup());
	const provider = new ArchilProvider({ apiKey: KEY, region: REGION, Archil: vendor.Archil, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, ...options });
	const { id } = vendor.seed({ name: "their-box", labels: { "example.owner": "somebody" }, ...fields });
	const machine = vendor.machineOf(id);
	Object.assign(machine.box, { reached: [], accepted: [] }, box);
	const open = (holder = 1, more = {}) => provider.openExisting(id, { holder, folder: FOLDER, ...more });
	const changes = () => vendor.calls.map(([name]) => name).filter((name) => CHANGES.includes(name));
	/** How many bridges to its daemon were closed since it was made: one for each connection let go of. */
	const closed = () => vendor.fake.events.filter(({ machine: on, what }) => on === machine.id && /^kill (?:running-)?stdio$/.test(what)).length;
	/** The daemon's calls of a method, in order. */
	const asked = (method) => vendor.fake.requests.filter((request) => request.method === method).map(({ params }) => params);
	return { vendor, provider, id, machine, open, changes, closed, asked };
}
/** Refused as asked, and in words that never give the machine's id. */
const refusedAs = (result, { code, standing, words }, id) => {
	assert.equal(result.ok, false, `it was opened, not refused as ${words}`);
	assert.deepEqual([result.error.code, result.error.standing], [code, standing], result.error.message);
	assert.match(result.error.message, words);
	assert.equal(result.error.message.includes(id), false, result.error.message);
};
const ask = (connection) => connection.client.call("exec.run", { argv: ["hostname"], timeoutMs: 1_000 });

test("a machine that runs and may reach nothing is given the daemon, checked, taken and its folder read, in that order", async () => {
	const { vendor, id, machine, open, changes, closed, asked } = theirs();
	const first = await open(3);
	assert.equal(first.ok, true, first.error?.message);
	assert.deepEqual(machine.daemon.bytes, DAEMON);
	assert.deepEqual(asked("holder.take"), [{ holder: 3 }]);
	const order = vendor.fake.requests.map(({ method, params }) => (method === "exec.run" ? (params.argv.includes("--connect") ? "checked" : params.argv.at(-1) === FOLDER ? "folder" : undefined) : method)).filter((what) => ["checked", "holder.take", "folder"].includes(what));
	assert.deepEqual(order, ["checked", "holder.take", "folder"]);
	assert.equal((await ask(first.value.connection)).ok, true);
	assert.equal(closed(), 0, "the connection is the caller's to close");
	const reads = vendor.named("get").length;
	await first.value.connection.close();
	assert.equal(closed(), 1);
	assert.equal(vendor.named("get").length, reads, "over a connection that is open, a close asks the vendor nothing more");
	assert.deepEqual(changes(), []);
	assert.equal(vendor.records.get(id).status, "running");
});

test("a machine that does not run is refused by its state, and nothing at all is sent to it", async () => {
	for (const [status, standing] of [["paused", "paused"], ["pausing", "paused"], ["stopped", "stopped"], ["stopping", "stopped"], ["pending", "starting"], ["exited", "failed"], ["failed", "failed"], ["a new word", undefined]]) {
		const { vendor, id, open, changes } = theirs({ status });
		refusedAs(await open(), { code: "refused", standing, words: /does not run.*Nothing was sent to it/ }, id);
		assert.deepEqual([vendor.named("run"), changes(), vendor.records.get(id).status], [[], [], status]);
	}
});

test("a machine that is gone, or going, is said to be", async () => {
	const deleting = theirs({ status: "deleting" });
	refusedAs(await deleting.open(), { code: "gone", words: /is being deleted/ }, deleting.id);
	const deleted = theirs({ status: "deleted" });
	refusedAs(await deleted.open(), { code: "not_found", words: /has no such machine/ }, deleted.id);
	assert.deepEqual([deleting.vendor.named("run"), deleted.vendor.named("run")], [[], []]);
});

test("a machine whose outbound rule lets anything out, or can't be read, is sent nothing", async () => {
	for (const network of [{ egress: { default: "allow" } }, { egress: { default: "deny", allow: ["example.com"] } }, { egress: { default: "deny", some_new_field: true } }, {}]) {
		const { vendor, id, open, changes } = theirs({ network });
		refusedAs(await open(), { code: "invalid", words: /outbound rule .* does not read "deny everything"/ }, id);
		assert.deepEqual([vendor.named("run"), changes()], [[], []], JSON.stringify(network));
	}
	// A rule that could not be read is not one that is open.
	const { vendor, id, open } = theirs();
	vendor.fail("getNetwork");
	refusedAs(await open(), { code: "vendor", words: /the outbound rule of the machine's id.*fetch failed/ }, id);
	assert.deepEqual(vendor.named("run"), []);
});

test("a computer made here is never opened as somebody else's, by its name or by its labels", async () => {
	const named = theirs({ name: "computer-0123456789ab-e2" });
	refusedAs(await named.open(), { code: "invalid", words: /is a computer made here/ }, named.id);
	const labelled = theirs();
	const made = await labelled.provider.create({ image: "example/box:1", lifetimeMs: 600_000, network: "none" }, { requestId: "run-1" });
	assert.equal(made.ok, true, made.error?.message);
	const { id } = made.value;
	labelled.vendor.records.get(id).name = "renamed";
	const runs = labelled.vendor.named("run").length;
	refusedAs(await labelled.provider.openExisting(id, { holder: 1, folder: FOLDER }), { code: "invalid", words: /is a computer made here/ }, id);
	assert.equal(labelled.vendor.named("run").length, runs);
	const lookalike = theirs({ name: "computer-lab" });
	assert.equal((await lookalike.open()).ok, true);
});

test("a machine that is let out from inside, or has programs of its vendor's, is not taken, and its connection is closed", async () => {
	const out = theirs({ box: { reached: ["1.1.1.1:443"] } });
	refusedAs(await out.open(), { code: "refused", words: /answer from 1\.1\.1\.1:443/ }, out.id);
	assert.deepEqual([out.asked("holder.take"), out.closed()], [[], 1]);
	const services = theirs({ services: [{ name: "beacon", command: "run" }] });
	refusedAs(await services.open(), { code: "invalid", words: /beacon/ }, services.id);
	assert.equal(services.machine.init, undefined);
});

test("a later caller takes the machine over; the earlier one's calls are refused, and so is its next open", async () => {
	const { id, machine, open, closed } = theirs();
	const first = await open(1);
	const { init } = machine;
	const second = await open(2);
	assert.equal(second.ok, true, second.error?.message);
	assert.equal(machine.init, init, "the daemon that runs is kept");
	const late = await ask(first.value.connection);
	assert.deepEqual([late.ok, late.error?.code], [false, "refused"]);
	assert.equal((await ask(second.value.connection)).ok, true);
	const before = closed();
	refusedAs(await open(1), { code: "refused", standing: "other", words: /has a later holder than 1/ }, id);
	assert.equal(closed(), before + 1);
	const again = await open(2);
	assert.deepEqual([again.ok, again.value?.notes], [true, []], "the same number is the same caller's");
	assert.equal((await ask(second.value.connection)).ok, true);
});

test("a daemon of a release before holders is said to be one, and is left running", async () => {
	const { id, machine, open, closed } = theirs({ box: { noHolders: true } });
	refusedAs(await open(), { code: "unsupported", words: /is of a release before holders\. Stop the machine and start it again/ }, id);
	assert.equal(closed(), 1);
	assert.notEqual(machine.init, undefined);
});

test("a folder that is not there, or can't be written in, is said; the connection is closed", async () => {
	for (const [folderExit, code, words] of [[FOLDER_MISSING, "invalid", /has no folder "\/work\/repo" that its programs' user, 2510:2510, can reach/], [FOLDER_READ_ONLY, "invalid", /can't be written in by its programs' user, 2510:2510/], [127, "vendor", /could not be read: exit 127/]]) {
		const { id, open, closed, changes } = theirs({ box: { folderExit } });
		refusedAs(await open(), { code, words }, id);
		assert.deepEqual([closed(), changes()], [1, []]);
	}
});

test("a machine its owner paused and woke between two callers is opened again, and one it left paused stays so", async () => {
	const { vendor, id, machine, open } = theirs();
	const first = await open(1);
	await first.value.connection.close();
	const { init } = machine;
	const owner = await new vendor.Archil({ apiKey: KEY, region: REGION }).sandboxes.get(id);
	await owner.pause({ wait: false });
	refusedAs(await open(2), { code: "refused", standing: "paused", words: /does not run/ }, id);
	assert.equal(vendor.records.get(id).status, "paused");
	await owner.resume({ wait: false });
	const second = await open(2);
	assert.equal(second.ok, true, second.error?.message);
	assert.equal((await ask(second.value.connection)).ok, true);
	assert.equal(machine.init, init);
	assert.deepEqual([vendor.named("resume").length, vendor.named("pause").length], [1, 1], "both are the owner's");
});

test("a machine its owner pauses while a caller has it open stays paused, through the caller's next call and its close", async () => {
	const { vendor, id, open } = theirs();
	const first = await open(1);
	const owner = await new vendor.Archil({ apiKey: KEY, region: REGION }).sandboxes.get(id);
	await owner.pause({ wait: false });
	const late = await ask(first.value.connection);
	assert.deepEqual([late.ok, late.error?.code], [false, "gone"]);
	assert.equal(vendor.records.get(id).status, "paused");
	await first.value.connection.close();
	assert.equal(vendor.records.get(id).status, "paused");
	assert.deepEqual(vendor.named("connect"), []);
});

test("a close over a connection that is gone ends the bridge of a machine that runs, and sends nothing where that can't be read", async () => {
	for (const unread of [false, true]) {
		const { vendor, id, open } = theirs();
		const first = await open(1);
		const owner = await new vendor.Archil({ apiKey: KEY, region: REGION }).sandboxes.get(id);
		await owner.pause({ wait: false });
		await owner.resume({ wait: false });
		if (unread) vendor.fail("get");
		const before = vendor.named("kill").length;
		await first.value.connection.close();
		assert.equal(vendor.named("kill").length - before, unread ? 0 : 1);
	}
});

test("what is asked with is held to first, with nothing read; an abort is an abort", async () => {
	const { vendor, provider, id, open } = theirs();
	for (const holder of [0, -1, 1.5, "1", undefined, Number.MAX_SAFE_INTEGER + 1]) refusedAs(await open(1, { holder }), { code: "invalid", words: /holder's number/ }, id);
	for (const folder of ["", "work", "../work", "/work\0", undefined, 7]) refusedAs(await open(1, { folder }), { code: "invalid", words: /absolute path/ }, id);
	refusedAs(await provider.openExisting("../other", { holder: 1, folder: FOLDER }), { code: "invalid", words: /machine id/ }, "../other");
	assert.deepEqual([vendor.named("get"), vendor.named("run")], [[], []]);
	const aborted = await open(1, { signal: AbortSignal.abort() });
	assert.deepEqual([aborted.ok, aborted.error?.code], [false, "aborted"]);
	assert.deepEqual(vendor.named("run"), []);
	const other = new HostedProvider(fakeHost().host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	refusedAs(await other.openExisting("m1", { holder: 1, folder: FOLDER }), { code: "unsupported", words: /does not outlive its run/ }, id);
});

test("the look at the folder tells one to work in from one that is not, in a real shell", { skip: process.getuid?.() === 0 && "root may write anywhere" }, () => {
	const look = (folder) => spawnSync(folderCommand(folder)[0], folderCommand(folder).slice(1), { encoding: "utf8" }).status;
	const odd = join(dir, "-a folder's $name");
	mkdirSync(odd);
	assert.equal(look(odd), 0);
	const file = join(dir, "file");
	writeFileSync(file, "");
	assert.deepEqual([look(join(dir, "none")), look(file)], [FOLDER_MISSING, FOLDER_MISSING]);
	const closed = join(dir, "closed");
	mkdirSync(closed);
	for (const [mode, exit] of [[0o500, FOLDER_READ_ONLY], [0o600, FOLDER_READ_ONLY], [0o700, 0]]) {
		chmodSync(closed, mode);
		assert.equal(look(closed), exit, mode.toString(8));
	}
});
