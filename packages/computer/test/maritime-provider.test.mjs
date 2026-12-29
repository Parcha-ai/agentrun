// MaritimeProvider's host against a stand-in for Maritime's virtual machines API (fake-maritime.mjs: a fetch for the
// control plane and each VM's data plane): the box snapshot prepareImage finds or builds on `base`, what the host sends
// for create (the VM from that snapshot, then agentrun-dial as a background command, root through sudo), get, list and
// delete, how it reads the answers back, agentrun-dial's log, exit and second start, and the provider's Core conformance
// cases over dial, the machine booted from the command's env (bootDial). The adapter's lifecycle is tested once, against
// its fake host (hosted-provider.test.mjs, hosted-dial.test.mjs); Maritime's own is proven live, from
// packages/serve/scripts/dial-conformance.mjs.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ATTACH_CLOSE, AttachHub, MemoryMachineTokens, mintedComputer } from "../dist/index.js";
import { boxImageRef, boxRecipeHash } from "../dist/box-image.js";
import { dialLaunch } from "../dist/hosted/scripts.js";
import * as registry from "../dist/providers.js";
import { bootDial, dialServer, PUBLIC_URL, socketPair } from "./fake-dial-host.mjs";
import { DATA_PLANE_UID, DIAL_LAUNCHER, fakeMaritime, GRANT_FILE, GRANT_TEXT, KEY, NO_SNAPSHOT, refuse, STOCK, writtenBy } from "./fake-maritime.mjs";

const { MaritimeProvider, create, boxMaritimeSnapshot } = await import("../dist/maritime.js");
const { MARITIME } = await import("../dist/descriptors/index.js");
const maritimeModule = await import("../dist/conformance/maritime.js");

const CTX = { timeoutMs: 5_000 };
const NAME = "computer-0123456789ab";
const LABELS = { "agentrun.computer": "1", "agentrun.computer.name": NAME, "agentrun.run": "run-1" };
const BOOT = { AGENTRUN_ATTACH_URL: "wss://agentrun.example.com/v2/computers/attach", AGENTRUN_ATTACH_TOKEN: `art_${"0".repeat(64)}`, AGENTRUN_DAEMON_URL: "https://agentrun.example.com/v2/computers/daemon", AGENTRUN_DAEMON_SHA256: "0".repeat(64), AGENTRUN_INIT_ARGS: "--deadline 2026-11-28T12:00:00.000Z" };
/** The box image as a snapshot of the key's account: its name carries the recipe's hash and the build's own. */
const IMAGE = boxMaritimeSnapshot();
/** The one command the box snapshot lets the data plane's user run as root, and how create and redial run it. */
const DIAL = ["sudo", "-n", "/usr/local/sbin/agentrun-maritime-dial"];
/** The live refusal of a create from anything else, the box image's public tag too, word for word. */
const LIVE_404 = `POST /v1/sandboxes answered 404: ${NO_SNAPSHOT.code}: ${NO_SNAPSHOT.message}`;
const request = (more = {}) => ({ name: NAME, image: IMAGE, labels: LABELS, lifetimeMs: 600_000, backstopAt: new Date(Date.now() + 3_600_000).toISOString(), egress: true, boot: { env: BOOT }, ...more });
const dir = mkdtempSync(join(tmpdir(), "computer-maritime-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
/** A box build's one deadline (boot, recipe, install.sh, save), and the build VM's delete after it, on its own bound. */
const BUILD_MS = 45 * 60_000;
const CLEANUP_MS = 60_000;
const TIMEOUTS = { requestMs: 2_000, createMs: 3_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 1_000, pollMs: 1, listedMs: 500, listedStableMs: 0 };
const DAY_MS = 24 * 3_600_000;

/** A provider on the fake, whose account holds the box snapshot already unless `saved` says otherwise. */
function maritimeOf(options, more = {}) {
	const vendor = fakeMaritime({ saved: [IMAGE], ...options });
	const provider = new MaritimeProvider({ apiKey: KEY, fetch: vendor.fetch, timeouts: { pollMs: 1 }, ...more });
	return { vendor, provider, host: provider.host };
}
const posts = (vendor, path) => vendor.calls.filter((call) => call.method === "POST" && call.path === path);
const planeCalls = (vendor) => vendor.calls.filter((call) => call.host.endsWith(".sb.mtm.sh"));

test("the descriptor: a dial sandbox under MARITIME_API_KEY, every network form through init, no mount, the box image prepared; the host a janitor's microVM with no exec, upload or extend", () => {
	assert.equal(MARITIME.id, "maritime");
	assert.equal(MARITIME.label, "Maritime");
	assert.deepEqual(MARITIME.keys, [{ name: "MARITIME_API_KEY", option: "apiKey", required: true }]);
	assert.deepEqual([MARITIME.connect, MARITIME.network, MARITIME.mounts, MARITIME.defaultImage, MARITIME.prepareImage], ["dial", ["none", "open", "allow"], [], undefined, true]);
	const { host, provider } = maritimeOf();
	assert.deepEqual(host.facts, { daemon: "child", isolation: "microvm", lifetime: "janitor", maxLifetimeMs: DAY_MS - 300_000, arch: "amd64", vendorAgentPorts: [], connect: "dial" });
	assert.deepEqual([host.exec, host.upload, host.download, host.extend], [undefined, undefined, undefined, undefined]);
	assert.equal(provider.capabilities().kind, "linux");
	assert.throws(() => new MaritimeProvider({ apiKey: "" }), /options\.apiKey, a Maritime API key, is required/);
	assert.throws(() => new MaritimeProvider({ apiKey: KEY, apiUrl: "http://api.maritime.sh" }), /the Maritime API URL must be https/);
	assert.throws(() => new MaritimeProvider({ apiKey: KEY, fetch: "no" }), /options\.fetch must be a function/);
	assert.ok(create({ apiKey: KEY }) instanceof Promise);
});

test("create posts the name, the snapshot as `from`, the labels as metadata as they are, egress to all, no idle timer and the backstop as the time limit, with no boot env; then starts agentrun-dial as root through sudo -n as a background command with the whole boot env", async () => {
	const { vendor, host } = maritimeOf();
	const { id } = await host.create(request(), CTX);
	assert.match(id, /^sbx-/);
	const [post] = posts(vendor, "/v1/sandboxes");
	assert.equal(post.headers.Authorization, `Bearer ${KEY}`);
	const { timeLimitSeconds, ...body } = post.body;
	assert.deepEqual(body, { name: NAME, from: IMAGE, metadata: LABELS, network: { egress: "all" }, keepAwake: true });
	assert.ok(timeLimitSeconds > 3_590 && timeLimitSeconds <= 3_600, `the time limit is the backstop's: ${timeLimitSeconds}`);
	// The command goes to the VM's own data plane, with its secret, once the VM reads running.
	const [command] = posts(vendor, "/v1/commands");
	assert.equal(command.host, `api-${id}.sb.mtm.sh`);
	assert.equal(command.headers["X-Maritime-Token"], vendor.sandboxes.get(id).sandbox.secret);
	assert.equal(command.headers.Authorization, undefined, "the API key never goes to a VM");
	assert.deepEqual(command.body, { cmd: DIAL, env: BOOT, background: true });
	assert.ok(!JSON.stringify(command.body.cmd).includes(BOOT.AGENTRUN_ATTACH_TOKEN), "the token is in the command's env, never its words");
	// The data plane runs it as uid 1000; sudo makes it root, the boot env kept.
	const [started] = vendor.commands.values();
	assert.deepEqual([started.uid, started.state, started.env], [0, "running", BOOT]);
	const gets = vendor.calls.filter((call) => call.method === "GET" && call.path === `/v1/sandboxes/${id}`);
	assert.ok(gets.length >= 1, "the VM was read until it ran");
});

test("Maritime refuses a create from an OCI reference, the box image's public tag too, in its live words; a VM of `base` has no agentrun-dial, and one whose dial runs as the data plane's uid 1000 exits as agentrun-dial would", async () => {
	const { vendor, host } = maritimeOf();
	for (const image of [boxImageRef(), "docker.io/library/ubuntu:24.04", "ubuntu:24.04"]) {
		await assert.rejects(host.create(request({ image }), CTX), (error) => error.code === "not_found" && error.message.includes(LIVE_404), image);
	}
	assert.deepEqual(vendor.live(), []);
	// The fake's own floor: what the live run measured of a data-plane command.
	const plain = fakeMaritime({ saved: [IMAGE] });
	const made = plain.add({ name: "computer-plain000000", from: IMAGE });
	const plane = { "X-Maritime-Token": made.secret };
	const post = (cmd) => plain.fetch(`https://api-${made.id}.sb.mtm.sh/v1/commands`, { method: "POST", headers: plane, body: JSON.stringify({ cmd, env: BOOT, background: true }) });
	const asUser = await (await post(["sh", "-c", dialLaunch()])).json();
	assert.deepEqual([asUser.state, asUser.exitCode, plain.commands.get(asUser.id).uid], ["exited", 6, DATA_PLANE_UID]);
	assert.match(asUser.stderr, /\/workspace was not made/);
	const base = plain.add({ name: "computer-base0000000", from: "base" });
	const onBase = await (await plain.fetch(`https://api-${base.id}.sb.mtm.sh/v1/commands`, { method: "POST", headers: { "X-Maritime-Token": base.secret }, body: JSON.stringify({ cmd: ["sudo", "-n", "sh", "-c", dialLaunch()], env: BOOT, background: true }) })).json();
	assert.deepEqual([onBase.state, onBase.exitCode], ["exited", 127]);
});

test("the box snapshot's sudo gives the data plane's user one command: the launcher with no argument runs agentrun-dial as root, the boot env kept; the old `sudo -n sh -c` launch line, the launcher with an argument, and any other command are refused as sudo refuses them", async () => {
	const { vendor, host } = maritimeOf();
	const { id } = await host.create(request(), CTX);
	const [dial] = vendor.commands.values();
	assert.deepEqual([dial.cmd, dial.uid, dial.state, dial.env], [DIAL, 0, "running", BOOT], "create runs the launcher as root");
	const made = vendor.sandboxes.get(id).sandbox;
	const run = async (cmd) => (await vendor.fetch(`https://api-${id}.sb.mtm.sh/v1/commands`, { method: "POST", headers: { "X-Maritime-Token": made.secret }, body: JSON.stringify({ cmd, env: BOOT, background: true }) })).json();
	for (const cmd of [["sudo", "-n", "sh", "-c", dialLaunch()], [...DIAL, "--now"], ["sudo", "-n", "id", "-u"], ["sudo", "-n", "sh"], ["sudo", "/usr/local/sbin/agentrun-maritime-dial"]]) {
		const refused = await run(cmd);
		assert.deepEqual([refused.state, refused.exitCode, refused.stderr], ["exited", 1, "sudo: a password is required\n"], cmd.join(" "));
	}
});

test("prepareImage builds the box snapshot once in the key's account: a VM of `base`, the recipe written, install.sh run as root through sudo -n and, once it passed, sudo narrowed to the dial launcher, the VM saved under agentrun-box-<recipe hash>-<build hash> and deleted; `building` told first; a second call finds it with one listing", async () => {
	const { vendor, provider } = maritimeOf({ saved: [], pageSize: 1 });
	const told = [];
	const built = await provider.prepareImage({ onWait: (making, tag) => told.push([making, tag]) });
	assert.deepEqual(built, { ok: true, value: IMAGE }, JSON.stringify(built));
	assert.deepEqual(told, [["build", IMAGE]]);
	assert.deepEqual(vendor.saved(), [IMAGE]);
	// The build VM: base, never a computer's name, labelled, awake, its time limit a backstop; deleted after.
	const [made] = posts(vendor, "/v1/sandboxes");
	assert.equal(made.body.from, "base");
	assert.match(made.body.name, /^agentrun-box-build-[0-9a-f]{12}$/);
	assert.deepEqual([made.body.metadata, made.body.keepAwake, made.body.network], [{ "agentrun-box-build": IMAGE }, true, { egress: "all" }]);
	assert.ok(made.body.timeLimitSeconds >= 3_600, `the build VM ends by its own time limit too: ${made.body.timeLimitSeconds}`);
	assert.deepEqual(vendor.live(), [], "the build VM was deleted");
	// The recipe is written as the data plane's user, then install.sh runs as root, and the VM is saved under the name.
	const commands = [...vendor.commands.values()];
	assert.deepEqual(commands.map(({ uid, state, exitCode }) => [uid, state, exitCode]), [[DATA_PLANE_UID, "exited", 0], [0, "exited", 0]]);
	const [write, install] = commands.map(({ cmd }) => cmd);
	for (const file of ["install.sh", "agentrun-archil", "op"]) {
		const bytes = readFileSync(new URL(`../box/${file}`, import.meta.url)).toString("base64");
		assert.ok(write[2].includes(bytes), `the build writes box/${file} whole`);
	}
	// install.sh as root, its own check its last step; then, in the same root shell and only once it passed, sudo again
	// narrowed to the launcher: the whole script, step by step.
	assert.deepEqual(install.slice(0, 4), ["sudo", "-n", "sh", "-c"]);
	assert.equal(install.length, 5);
	const b64 = (text) => Buffer.from(text).toString("base64");
	assert.deepEqual(install[4].split(" && "), [
		"sh /tmp/agentrun-box/install.sh",
		"apt-get update -qq",
		"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends sudo >/dev/null",
		"rm -rf /var/lib/apt/lists/*",
		"for group in sudo admin; do if id -nG user | tr ' ' '\\n' | grep -qx $group; then gpasswd -d user $group >/dev/null; fi; done",
		`[ -z "$(getent group sudo admin | cut -d: -f4 | tr -d '\\n')" ]`,
		`[ -z "$(find /usr /usr/local /usr/local/sbin -maxdepth 0 \\( ! -user root -o ! -group root -o -perm /022 \\))" ]`,
		`printf %s '${b64(`#!/bin/sh\n${dialLaunch()}\n`)}' | base64 -d > /usr/local/sbin/agentrun-maritime-dial.new`,
		"chown root:root /usr/local/sbin/agentrun-maritime-dial.new",
		"chmod 0755 /usr/local/sbin/agentrun-maritime-dial.new",
		"mv -f /usr/local/sbin/agentrun-maritime-dial.new /usr/local/sbin/agentrun-maritime-dial",
		`printf %s '${b64(GRANT_TEXT)}' | base64 -d > /etc/sudoers.d/agentrun-maritime-dial.new`,
		"chown root:root /etc/sudoers.d/agentrun-maritime-dial.new",
		"chmod 0440 /etc/sudoers.d/agentrun-maritime-dial.new",
		"visudo -cqf /etc/sudoers.d/agentrun-maritime-dial.new",
		"mv -f /etc/sudoers.d/agentrun-maritime-dial.new /etc/sudoers.d/agentrun-maritime-dial",
		"rm -rf /tmp/agentrun-box",
	]);
	// The sudoers file, whole: `user` alone, the launcher alone with no argument, the boot env's names one by one.
	assert.equal(
		writtenBy(install[4])[GRANT_FILE],
		'Defaults:user env_keep += "AGENTRUN_ATTACH_URL AGENTRUN_ATTACH_TOKEN AGENTRUN_ATTACH_EGRESS AGENTRUN_DAEMON_URL AGENTRUN_DAEMON_SHA256 AGENTRUN_INIT_ARGS"\nuser ALL=(root) NOPASSWD: /usr/local/sbin/agentrun-maritime-dial ""\n',
	);
	assert.equal(writtenBy(install[4])[DIAL_LAUNCHER], `#!/bin/sh\n${dialLaunch()}\n`, "the launcher is the dial launch line and nothing else");
	assert.match(IMAGE, new RegExp(`^agentrun-box-${boxRecipeHash()}-[0-9a-f]{8}$`), "the name carries the recipe's hash and the build's own");
	const [buildVm] = vendor.sandboxes.keys();
	assert.deepEqual(posts(vendor, `/v1/sandboxes/${buildVm}/save`).map(({ body }) => body), [{ name: IMAGE }]);
	// A computer from the snapshot dials as root.
	const before = vendor.calls.length;
	assert.deepEqual(await provider.prepareImage({ onWait: (making, tag) => told.push([making, tag]) }), { ok: true, value: IMAGE });
	assert.deepEqual(told, [["build", IMAGE]], "a found snapshot is no build");
	assert.deepEqual(vendor.calls.slice(before).map(({ method, path }) => `${method} ${path}`).filter((line, at, all) => all.indexOf(line) === at), ["GET /v1/sandboxes", "GET /v1/snapshots"], "the build VMs a crash left, then the snapshots");
	const { id } = await provider.host.create(request(), CTX);
	const dial = [...vendor.commands.values()].at(-1);
	assert.deepEqual([dial.cmd, dial.uid, dial.state, dial.env], [DIAL, 0, "running", BOOT], `the VM ${id} from the built snapshot runs agentrun-dial as root through the launcher`);
});

test("a box build that fails says why in Maritime's words and leaves nothing: install.sh's exit and its last words, a VM of `base` that errors, a 402 at the build VM's create; the build VM deleted, no snapshot saved", async () => {
	const failing = maritimeOf({ saved: [], install: () => ({ exitCode: 100, stderr: "E: Unable to locate package nftables\n" }) });
	const failed = await failing.provider.prepareImage();
	assert.equal(failed.ok, false);
	assert.equal(failed.error.code, "vendor");
	assert.match(failed.error.message, new RegExp(`^the box image ${IMAGE} as a Maritime snapshot: box/install\\.sh .*exited 100: E: Unable to locate package nftables`));
	assert.deepEqual([failing.vendor.live(), failing.vendor.saved()], [[], []]);

	const errs = maritimeOf({
		saved: [],
		startReads: 1_000,
		answer: (method, url) => {
			if (method === "GET" && url.pathname.startsWith("/v1/sandboxes/")) Object.assign([...errs.vendor.sandboxes.values()][0].sandbox, { state: "error", endedReason: "host_failed" });
		},
	});
	const errored = await errs.provider.prepareImage();
	assert.equal(errored.ok, false);
	assert.match(errored.error.message, /host_failed/);
	assert.deepEqual([errs.vendor.live(), errs.vendor.saved(), errs.vendor.commands.size], [[], [], 0]);

	const capped = maritimeOf({ saved: [], answer: (method, url) => (method === "POST" && url.pathname === "/v1/sandboxes" ? refuse(402, "trial_size_limit", "Trial accounts run at most 4 vCPU") : undefined) });
	const limit = await capped.provider.prepareImage();
	assert.equal(limit.error?.code, "limit");
	assert.match(limit.error.message, /trial_size_limit/);
	assert.deepEqual(capped.vendor.live(), []);
});

test("two builds of one recipe at once: the save that finds the name taken (409 snapshot_exists) answers the snapshot the other saved; a cancelled build deletes its VM", async () => {
	let raced = false;
	const racing = maritimeOf({
		saved: [],
		answer: (method, url) => {
			if (method === "POST" && url.pathname.endsWith("/save") && !raced) {
				raced = true;
				racing.vendor.saveBox(IMAGE);
				return refuse(409, "snapshot_exists", "A snapshot with this name exists");
			}
		},
	});
	assert.deepEqual(await racing.provider.prepareImage(), { ok: true, value: IMAGE });
	assert.deepEqual(racing.vendor.live(), []);
	const controller = new AbortController();
	const cancelled = maritimeOf({
		saved: [],
		answer: (method, url) => {
			if (method === "POST" && url.pathname === "/v1/commands") controller.abort();
		},
	});
	const aborted = await cancelled.provider.prepareImage({ signal: controller.signal });
	assert.equal(aborted.ok, false);
	assert.deepEqual([cancelled.vendor.live(), cancelled.vendor.saved()], [[], []]);
});

/** Whether a file request is in flight: fs's own resources, FSReqPromise and FSReqCallback, and a file handle's CloseReq. */
const fileInFlight = () => process.getActiveResourcesInfo().some((resource) => resource.startsWith("FSReq") || resource === "CloseReq");
/**
 * `work` on node:test's fake setTimeout and Date, the clock moved a second at a time between turns of the event loop:
 * its answer, and the fake time it took. The clock holds while a file request is in flight (the build reads its recipe
 * from box/): that read takes real time, and a loaded machine stretches it over thousands of turns, which would
 * otherwise each be a fake second.
 */
async function onFakeClock(t, work) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-01T00:00:00.000Z") });
	try {
		const start = Date.now();
		let done = false;
		const running = work().finally(() => {
			done = true;
		});
		while (!done) {
			await new Promise((resolve) => setImmediate(resolve));
			if (!done && !fileInFlight()) t.mock.timers.tick(1_000);
		}
		return { value: await running, tookMs: Date.now() - start };
	} finally {
		t.mock.timers.reset();
	}
}
/** An answer that takes `ms` of the clock, or less when the call's signal is cut first. */
const slow = (ms, signal) =>
	new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
	});

test("a box build has one deadline, 45 min, across the snapshot listing, the build and the save: a listing whose pages pass it, and a save whose retry would, each end in a timeout within it and the build VM's delete; no VM is made past it, and a made one is deleted", async (t) => {
	// 63 pages of 50 s each: each page within its call's 60 s, all of them past the deadline.
	const others = Array.from({ length: 60 }, (_, at) => `agentrun-box-other-${at}`);
	const listing = maritimeOf({ saved: others, pageSize: 1, answer: (method, url, _body, signal) => (method === "GET" && url.pathname === "/v1/snapshots" ? slow(50_000, signal) : undefined) });
	const listed = await onFakeClock(t, () => listing.provider.prepareImage());
	assert.equal(listed.value.error?.code, "timeout", JSON.stringify(listed.value));
	assert.match(listed.value.error.message, /the box build did not end within 2700 s/);
	assert.ok(listed.tookMs >= BUILD_MS && listed.tookMs <= BUILD_MS + CLEANUP_MS, `the listing ended ${listed.tookMs} ms in`);
	assert.deepEqual(posts(listing.vendor, "/v1/sandboxes"), [], "no build VM was made past the deadline");

	// A save Maritime answers 429 after 40 min: its retry, on the REST client's own bound per attempt, would end 80 min in.
	let saves = 0;
	const saving = maritimeOf({
		saved: [],
		answer: async (method, url, _body, signal) => {
			if (method !== "POST" || !url.pathname.endsWith("/save")) return undefined;
			saves++;
			await slow(40 * 60_000, signal);
			return refuse(429, "rate_limited", "Too many saves");
		},
	});
	const late = await onFakeClock(t, () => saving.provider.prepareImage());
	assert.equal(late.value.error?.code, "timeout", JSON.stringify(late.value));
	assert.match(late.value.error.message, /the box build did not end within 2700 s/);
	assert.ok(late.tookMs >= BUILD_MS && late.tookMs <= BUILD_MS + CLEANUP_MS, `the save ended ${late.tookMs} ms in`);
	assert.equal(saves, 2, "the retry was cut by the deadline");
	assert.equal(posts(saving.vendor, "/v1/sandboxes").length, 1);
	assert.deepEqual([saving.vendor.live(), saving.vendor.saved()], [[], []], "the build VM was deleted, nothing saved");
});

test("a build VM whose delete fails reaches the caller: a failed build's error and a saved build's note name the VM, the delete's failure and Maritime's time limit that ends it", async () => {
	const deny = (method, url) => (method === "DELETE" && url.pathname.startsWith("/v1/sandboxes/") ? refuse(403, "forbidden", "Not allowed to delete this sandbox") : undefined);
	const failing = maritimeOf({ saved: [], install: () => ({ exitCode: 100, stderr: "E: Unable to locate package nftables\n" }), answer: deny });
	const failed = await failing.provider.prepareImage();
	const [kept] = failing.vendor.live();
	assert.match(kept, /^sbx-/);
	assert.equal(failed.error?.code, "vendor", JSON.stringify(failed));
	assert.match(failed.error.message, /box\/install\.sh .*exited 100: E: Unable to locate package nftables/);
	assert.ok(failed.error.message.endsWith(`; its build VM ${kept} was not deleted (DELETE /v1/sandboxes/${kept} answered 403: forbidden: Not allowed to delete this sandbox): Maritime ends it at its 7200 s time limit, and a later prepareImage deletes it`), failed.error.message);

	const notes = [];
	const saved = maritimeOf({ saved: [], answer: deny }, { onNote: (note) => notes.push(note) });
	assert.deepEqual(await saved.provider.prepareImage(), { ok: true, value: IMAGE });
	const [left] = saved.vendor.live();
	assert.deepEqual(saved.vendor.saved(), [IMAGE]);
	assert.deepEqual(notes, [{ computer: left, note: `the box snapshot ${IMAGE} was saved, and its build VM ${left} was not deleted (DELETE /v1/sandboxes/${left} answered 403: forbidden: Not allowed to delete this sandbox): Maritime ends it at its 7200 s time limit, and a later prepareImage deletes it` }]);
});

test("prepareImage deletes the build VMs a crash or a failed delete left (named agentrun-box-build-, labelled agentrun-box-build) once they are older than a build and its delete; one still in its time, a computer, and one not labelled are left; a delete that fails is a note, the snapshot still answered", async () => {
	const notes = [];
	const { vendor, provider } = maritimeOf({ pageSize: 1 }, { onNote: (note) => notes.push(note) });
	const old = new Date(Date.now() - BUILD_MS - CLEANUP_MS - 1_000).toISOString();
	const build = (name, metadata = { "agentrun-box-build": IMAGE }) => vendor.add({ name, metadata });
	const stale = build("agentrun-box-build-0123456789ab");
	const other = build("agentrun-box-build-0123456789ac", { "agentrun-box-build": "agentrun-box-0000000000000000-00000000" });
	const fresh = build("agentrun-box-build-ba9876543210");
	const computer = vendor.add({ name: NAME, metadata: LABELS });
	const unlabelled = build("agentrun-box-build-notlabelled", {});
	for (const one of [stale, other, computer, unlabelled]) one.createdAt = old;
	assert.deepEqual(await provider.prepareImage(), { ok: true, value: IMAGE });
	assert.deepEqual(vendor.live(), [fresh.id, computer.id, unlabelled.id]);
	assert.deepEqual(notes, []);
	const listings = vendor.calls.filter((call) => call.method === "GET" && call.path === "/v1/sandboxes");
	assert.ok(listings.length >= 2 && listings.every((call) => call.query.namePrefix === "agentrun-box-build-"), "listed by the build VMs' name, every page");

	const denied = maritimeOf({ answer: (method, url) => (method === "DELETE" && url.pathname.startsWith("/v1/sandboxes/") ? refuse(403, "forbidden", "Not allowed to delete this sandbox") : undefined) }, { onNote: (note) => notes.push(note) });
	const leftover = denied.vendor.add({ name: "agentrun-box-build-0123456789ad", metadata: { "agentrun-box-build": IMAGE } });
	leftover.createdAt = old;
	assert.deepEqual(await denied.provider.prepareImage(), { ok: true, value: IMAGE });
	assert.deepEqual(notes, [{ computer: leftover.id, note: `a box build's VM, made ${old}, was not deleted (DELETE /v1/sandboxes/${leftover.id} answered 403: forbidden: Not allowed to delete this sandbox): Maritime ends it at its time limit` }]);
});

test("create sends a size as Maritime's vcpu and memoryMib, a time limit of 24 h at most and 60 s at least, and refuses a request with no boot env before any call", async () => {
	const { vendor, host } = maritimeOf();
	await host.create(request({ cpus: 4, memoryMb: 8192, backstopAt: new Date(Date.now() + 2 * DAY_MS).toISOString() }), CTX);
	assert.deepEqual([posts(vendor, "/v1/sandboxes")[0].body.vcpu, posts(vendor, "/v1/sandboxes")[0].body.memoryMib, posts(vendor, "/v1/sandboxes")[0].body.timeLimitSeconds], [4, 8192, 86_400]);
	await host.create(request({ name: "computer-0123456789ac", backstopAt: new Date(Date.now() + 1_000).toISOString() }), CTX);
	assert.equal(posts(vendor, "/v1/sandboxes")[1].body.timeLimitSeconds, 60);
	const before = vendor.calls.length;
	await assert.rejects(host.create(request({ boot: undefined }), CTX), (error) => error.code === "invalid" && /no boot env/.test(error.message));
	assert.equal(vendor.calls.length, before);
});

test("labels: the metadata Maritime stores is read back exactly by get and by the provider's list; a value that is no string is none of ours", async () => {
	const { vendor, host, provider } = maritimeOf();
	const labels = { ...LABELS, "agentrun.epoch": "2", "agentrun.computer.deadline": new Date(Date.now() + 600_000).toISOString(), team: "x".repeat(200) };
	const { id } = await host.create(request({ labels }), CTX);
	assert.deepEqual(vendor.sandboxes.get(id).sandbox.metadata, labels);
	assert.deepEqual((await host.get(id, CTX)).labels, labels);
	vendor.sandboxes.get(id).sandbox.metadata = { ...labels, odd: 7 };
	assert.deepEqual((await host.get(id, CTX)).labels, labels);
	const listed = await provider.list({ "agentrun.run": "run-1" });
	assert.equal(listed.ok, true, JSON.stringify(listed.error));
	assert.deepEqual(listed.value.map((info) => [info.ref, info.labels]), [[{ id, name: NAME }, labels]]);
});

test("a create of a name Maritime holds live answers that VM (200), read as exists: no second VM and no command started; a 409 is exists too", async () => {
	const { vendor, host } = maritimeOf();
	const { id } = await host.create(request(), CTX);
	await assert.rejects(host.create(request(), CTX), (error) => error.code === "exists" && error.message.includes(NAME) && error.message.includes(id));
	assert.equal(vendor.sandboxes.size, 1);
	assert.equal(posts(vendor, "/v1/commands").length, 1);
	const taken = maritimeOf({ answer: (method, url) => (method === "POST" && url.pathname === "/v1/sandboxes" ? refuse(409, "idempotency_conflict", "Another create holds this key") : undefined) });
	await assert.rejects(taken.host.create(request(), CTX), (error) => error.code === "exists");
});

test("not_found: get of a VM Maritime has not is none; delete of one is done; dialLog and dialExit of one no command started here are none, and its redial is not_found", async () => {
	const { host } = maritimeOf();
	assert.equal(await host.get("sbx-nothere", CTX), undefined);
	await host.delete("sbx-nothere", CTX);
	assert.equal(await host.dialLog("sbx-nothere", CTX), undefined);
	assert.equal(await host.dialExit("sbx-nothere", CTX), undefined);
	await assert.rejects(host.redial("sbx-nothere", CTX), (error) => error.code === "not_found");
});

test("delete ends the VM by its id and is safe to repeat; get then reads it none (Maritime keeps an ended VM's record), and a listing leaves it out", async () => {
	const { vendor, host } = maritimeOf();
	const { id } = await host.create(request(), CTX);
	await host.delete(id, CTX);
	assert.deepEqual(
		vendor.calls.filter((call) => call.method === "DELETE").map((call) => call.path),
		[`/v1/sandboxes/${id}`],
	);
	assert.equal(vendor.sandboxes.get(id).sandbox.state, "ended");
	assert.equal(await host.get(id, CTX), undefined, "an ended VM is none");
	assert.deepEqual(await host.list({ "agentrun.computer": "1" }, CTX), []);
	await host.delete(id, CTX);
	assert.equal(await host.dialExit(id, CTX), undefined, "what this process kept of its command went with it");
});

test("a get that reads a VM none (Maritime ended it at its time limit, or no longer has it) drops what this process kept of its agentrun-dial: no data plane call after, and its redial is not_found; a get of a live VM keeps it", async () => {
	for (const [why, gone] of [["ended", (vendor, id) => vendor.end(id)], ["no record", (vendor, id) => vendor.sandboxes.delete(id)]]) {
		const { vendor, host } = maritimeOf();
		const { id } = await host.create(request(), CTX);
		assert.ok(await host.get(id, CTX), why);
		assert.equal(await host.dialLog(id, CTX), "", `${why}: a get of a live VM keeps its command`);
		gone(vendor, id);
		assert.equal(await host.get(id, CTX), undefined, why);
		const before = planeCalls(vendor).length;
		assert.equal(await host.dialLog(id, CTX), undefined, why);
		assert.equal(await host.dialExit(id, CTX), undefined, why);
		await assert.rejects(host.redial(id, CTX), (error) => error.code === "not_found", why);
		assert.equal(planeCalls(vendor).length, before, `${why}: nothing reads the data plane of a VM get read none`);
	}
});

test("list asks for the computers' name prefix, reads every page by cursor, and keeps only VMs that carry every label asked: others' VMs, ended ones and those of other names are left out", async () => {
	const { vendor, host } = maritimeOf({ pageSize: 2 });
	const ours = vendor.add({ name: NAME, metadata: LABELS });
	vendor.add({ name: "computer-aaaaaaaaaaaa", metadata: { ...LABELS, "agentrun.run": "run-2" } });
	vendor.add({ name: "computer-bbbbbbbbbbbb", metadata: {} });
	vendor.add({ name: "computer-cccccccccccc", metadata: LABELS, state: "ended" });
	vendor.add({ name: "my-own-vm", metadata: LABELS });
	const paused = vendor.add({ name: "computer-dddddddddddd", metadata: LABELS, state: "paused" });
	const listed = await host.list({ "agentrun.run": "run-1" }, CTX);
	assert.deepEqual(listed.map((m) => [m.id, m.state]).sort(), [[ours.id, "running"], [paused.id, "stopped"]].sort());
	const pages = vendor.calls.filter((call) => call.method === "GET" && call.path === "/v1/sandboxes");
	assert.ok(pages.length >= 3, `every page was read: ${pages.length}`);
	assert.deepEqual(pages.map((call) => [call.query.namePrefix, call.query.limit]), pages.map(() => ["computer-", "100"]));
	assert.deepEqual(pages.slice(1).map((call) => call.query.cursor), ["2", "4"].slice(0, pages.length - 1));
});

test("get reads Maritime's states as the adapter's: starting and resuming starting, running, pausing and paused stopped, error and any other stopped with Maritime's words; its size and its time", async () => {
	const { vendor, host } = maritimeOf();
	const states = { starting: "starting", resuming: "starting", running: "running", pausing: "stopped", paused: "stopped", error: "stopped", hibernating: "stopped" };
	for (const [state, ours] of Object.entries(states)) {
		const made = vendor.add({ name: `computer-${state.padEnd(12, "0").slice(0, 12)}`, metadata: LABELS, state, vcpu: 4, memoryMib: 8192 });
		vendor.sandboxes.get(made.id).reads = -1_000;
		if (state === "error") made.endedReason = "image_pull_failed";
		const read = await host.get(made.id, CTX);
		assert.equal(read.state, ours, state);
		assert.deepEqual(read.resources, { cpus: 4, memoryMb: 8192, diskGb: 12 }, state);
		assert.ok(read.createdAt instanceof Date, state);
		if (ours === "stopped" && state !== "pausing" && state !== "paused") assert.match(read.why, new RegExp(`Maritime reads it ${state}`), state);
	}
	const errored = [...vendor.sandboxes.values()].find(({ sandbox }) => sandbox.state === "error").sandbox;
	assert.match((await host.get(errored.id, CTX)).why, /image_pull_failed/);
});

test("a VM that errors or ends before it runs fails create in Maritime's words (the adapter then ends it by its name), agentrun-dial never started; one still starting at the bound is a timeout", async () => {
	// The VM errors at its first read.
	const errors = maritimeOf({
		startReads: 1_000,
		answer: (method, url) => {
			if (method === "GET" && url.pathname.startsWith("/v1/sandboxes/")) Object.assign([...errors.vendor.sandboxes.values()][0].sandbox, { state: "error", endedReason: "image_pull_failed" });
		},
	});
	await assert.rejects(errors.host.create(request(), CTX), (error) => error.code === "vendor" && /error/.test(error.message) && /image_pull_failed/.test(error.message) && /agentrun-dial was not started/.test(error.message));
	assert.deepEqual(posts(errors.vendor, "/v1/commands"), []);
	const slow = maritimeOf({ startReads: 1_000_000 });
	await assert.rejects(slow.host.create(request(), { timeoutMs: 200 }), (error) => error.code === "timeout" && /did not read running within/.test(error.message));
	assert.deepEqual(posts(slow.vendor, "/v1/commands"), []);
});

test("a create whose command Maritime refuses (401 at the data plane, or 402 past every retry) ends the VM it made, in the refusal's own code", async () => {
	for (const [status, code, why] of [[401, "denied", "unauthenticated"], [402, "limit", "plan_required"]]) {
		const { vendor, host } = maritimeOf({ answer: (method, url) => (method === "POST" && url.pathname === "/v1/commands" ? refuse(status, why, "the plane said no") : undefined) });
		await assert.rejects(host.create(request(), CTX), (error) => error.code === code && /it made was ended/.test(error.message) && error.message.includes(why));
		assert.deepEqual(vendor.live(), [], `${status}: a VM create made is never left running`);
	}
});

test("dialLog and dialExit read agentrun-dial's command from the VM's data plane: none while it runs (through any silence), its output and its exit code after; a kill is 128 and its signal; redial starts the same command again", async () => {
	const { vendor, host } = maritimeOf();
	const { id } = await host.create(request(), CTX);
	const [first] = vendor.commands.keys();
	for (let i = 0; i < 5; i++) assert.equal(await host.dialExit(id, CTX), undefined, "running: no exit, however long it is quiet");
	assert.equal(await host.dialLog(id, CTX), "");
	vendor.write(first, { stderr: "agentrun-dial: fetching computerd é" });
	assert.equal(await host.dialLog(id, CTX), "agentrun-dial: fetching computerd é", "a UTF-8 log reads whole");
	vendor.exit(first, 3, { stdout: "", stderr: "agentrun-dial: the daemon fetch failed: 503\n" });
	assert.equal(await host.dialExit(id, CTX), 3);
	assert.match(await host.dialLog(id, CTX), /the daemon fetch failed: 503/);
	await host.redial(id, CTX);
	const started = posts(vendor, "/v1/commands");
	assert.equal(started.length, 2);
	assert.deepEqual(started[1].body, started[0].body, "the same command, the same env");
	assert.deepEqual(started[1].body.cmd, ["sudo", "-n", "/usr/local/sbin/agentrun-maritime-dial"], "redial runs the launcher, the one command the grant gives");
	const second = [...vendor.commands.keys()].at(-1);
	assert.deepEqual([vendor.commands.get(second).uid, vendor.commands.get(second).env], [0, BOOT], "as root, the boot env kept");
	assert.equal(await host.dialExit(id, CTX), undefined, "the new command runs");
	Object.assign(vendor.commands.get(second), { state: "killed", signal: "SIGKILL" });
	assert.equal(await host.dialExit(id, CTX), 137);
	Object.assign(vendor.commands.get(second), { signal: "SIGTERM" });
	assert.equal(await host.dialExit(id, CTX), 143);
	const reads = planeCalls(vendor).filter((call) => call.method === "GET");
	assert.ok(reads.every((call) => call.path.startsWith("/v1/commands/") && call.headers["X-Maritime-Token"] === vendor.sandboxes.get(id).sandbox.secret));
});

test("Maritime's errors are codes in its words, never the key: 401 denied, 402 and 429 limit, 400 invalid; a 429 create is sent again, a create with no answer never", async () => {
	let creates = 0;
	const busy = maritimeOf({ answer: (method, url) => (method === "POST" && url.pathname === "/v1/sandboxes" && ++creates === 1 ? refuse(429, "rate_limited", "Slow down") : undefined) });
	await busy.host.create(request(), CTX);
	assert.equal(posts(busy.vendor, "/v1/sandboxes").length, 2, "a 429 made nothing, so it is sent again");
	for (const [status, why, code] of [[401, "unauthenticated", "denied"], [402, "trial_size_limit", "limit"], [400, "invalid_size", "invalid"], [403, "account_suspended", "denied"]]) {
		const { host } = maritimeOf({ answer: (method, url) => (url.pathname === "/v1/sandboxes" ? refuse(status, why, "no") : undefined) });
		await assert.rejects(host.create(request(), CTX), (error) => error.code === code && error.message.includes(why) && !error.message.includes(KEY), `${status} ${why}`);
	}
	let sent = 0;
	const lost = new MaritimeProvider({
		apiKey: KEY,
		fetch: async (url, init) => {
			if (init.method === "POST") sent += 1;
			throw new TypeError("fetch failed");
		},
	});
	await assert.rejects(lost.host.create(request(), CTX));
	assert.equal(sent, 1, "a create that got no answer may have made a VM: the adapter finds it by its name");
});

test("check holds a size to Maritime's (1 to 16 vCPUs, whole GiB from 1 to 64) and an image to a snapshot of the account: an OCI reference is refused live, and Maritime's stock templates hold no agentrun-dial", () => {
	const { host } = maritimeOf();
	assert.deepEqual(host.check({ cpus: 4, memoryMb: 8192, image: IMAGE }), []);
	assert.deepEqual(host.check({ cpus: 16, memoryMb: 65_536, image: "my-box_2.1" }), []);
	for (const cpus of [0, 17, 1.5, "2"]) assert.deepEqual(host.check({ cpus }).map(({ field }) => field), ["cpus"], String(cpus));
	for (const memoryMb of [512, 1000, 70_000, 98_304]) assert.deepEqual(host.check({ memoryMb }).map(({ field }) => field), ["memoryMb"], String(memoryMb));
	for (const image of [...STOCK, boxImageRef(), "ghcr.io/me/my-box:1", "ubuntu:24.04", "docker.io/me/box@sha256:" + "a".repeat(64), "my box", "-box", "", 7]) {
		assert.deepEqual(host.check({ image }).map(({ field, message }) => [field, /agentrun-dial/.test(message)]), [["image", true]], String(image));
	}
});

test("the provider dials: kind linux, a microVM, no exec or upload; a server with no public address calls Maritime for nothing", async () => {
	const { vendor, provider } = maritimeOf({}, { dial: { tokens: new MemoryMachineTokens(), hub: new AttachHub() } });
	assert.equal(provider.id, "maritime");
	assert.equal(provider.host.facts.connect, "dial");
	const caps = provider.capabilities();
	assert.deepEqual([caps.kind, caps.isolation, caps.network], ["linux", "microvm", ["none", "open", "allow"]]);
	const refused = await provider.create({ image: IMAGE, lifetimeMs: 600_000, network: "none" }, { requestId: "maritime-no-address" });
	assert.equal(refused.error?.code, "refused");
	assert.match(refused.error.message, /^Maritime machines dial this server, and it has no public https address/);
	assert.deepEqual(vendor.calls, []);
});

/**
 * The fake's VMs boot from agentrun-dial's command: its env, as the VM's process gets it, dials `dial`. The fake starts
 * it only as root, in a VM that holds agentrun-dial; the account holds no box snapshot until prepareImage builds it.
 */
function dialing(dial, more = {}) {
	const daemon = readFileSync(DAEMON_PATH);
	const booted = [];
	const vendor = fakeMaritime({
		start: (sandbox, command) => {
			if (command.cmd?.at(-1) === DIAL_LAUNCHER) booted.push(bootDial(command.env, dial, { daemon }));
		},
		...more,
	});
	return { vendor, booted };
}

/** The image a run's server starts every computer from: prepareImage's answer, in Maritime's words when it fails. */
async function prepared(provider) {
	const ready = await provider.prepareImage();
	assert.equal(ready.ok, true, ready.ok ? "" : ready.error.message);
	return ready.value;
}

test("a Maritime VM over dial, as serve builds it: the box snapshot prepared, the VM boots from it, its command dials as root, its daemon answers linux; release ends it", async () => {
	const dial = dialServer();
	const { vendor, booted } = dialing(dial);
	const provider = new MaritimeProvider({ apiKey: KEY, fetch: vendor.fetch, dial, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const created = await provider.create({ image: await prepared(provider), lifetimeMs: 600_000, network: "none" }, { requestId: "maritime-over-dial" });
	assert.equal(created.ok, true, created.ok ? "" : `${created.error.code}: ${created.error.message}`);
	assert.equal(booted[0]?.dialed, true, "the VM's daemon is the server's: it dialed");
	const connection = await provider.connect(created.value);
	assert.equal(connection.ok, true, connection.ok ? "" : `${connection.error.code}: ${connection.error.message}`);
	assert.equal(connection.value.hello.kind, "linux");
	await connection.value.close();
	const released = await provider.release(created.value, "delete");
	assert.equal(released.ok, true, released.ok ? "" : `${released.error.code}: ${released.error.message}`);
	assert.deepEqual(vendor.live(), []);
});

/** The run's server for provider.dial-token, over the fake's commands: the token each VM was given, and a dial as any machine. */
function dialKitOf(vendor, dial, made) {
	const attach = (token, socket) => {
		const minted = dial.tokens.check(token);
		if (minted === undefined) return socket.close(ATTACH_CLOSE.unauthorized, "no machine has this token");
		void dial.hub.accept(mintedComputer(minted.machine, minted.mint), socket);
	};
	return () => ({
		check: (token, at) => dial.tokens.check(token, at)?.machine,
		token: (ref) => [...vendor.commands.values()].findLast((command) => vendor.sandboxes.get(command.sandboxId)?.sandbox.name === ref.name)?.env.AGENTRUN_ATTACH_TOKEN,
		async dialAs(token, hello) {
			const [server, machine] = socketPair();
			machine.onText((text) => {
				const asked = JSON.parse(text);
				if (typeof asked.id !== "number") return;
				machine.send(JSON.stringify({ jsonrpc: "2.0", id: asked.id, ...(asked.method === "hello" ? { result: hello } : { error: { code: -32601, message: `${asked.method} is not a method` } }) }));
			});
			const closed = new Promise((done) => machine.onClose((code) => done(code)));
			attach(token, server);
			return Promise.race([closed, new Promise((done) => setTimeout(done, 2_000))]);
		},
		unreachable() {
			const before = posts(vendor, "/v1/sandboxes").length;
			return { provider: new MaritimeProvider({ ...made, dial: { tokens: dial.tokens, hub: dial.hub } }), creates: () => posts(vendor, "/v1/sandboxes").length - before };
		},
	});
}

test("the provider's Core conformance cases pass through Maritime's REST calls and the dial, from the box snapshot prepareImage builds, provider.dial-token among them, and leave nothing behind but that snapshot", { timeout: 60_000 }, async () => {
	const { conformanceCases, runConformance } = await import("../dist/conformance/index.js");
	const dial = dialServer();
	const { vendor } = dialing(dial);
	const options = { apiKey: KEY, fetch: vendor.fetch, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS };
	const provider = new MaritimeProvider({ ...options, dial });
	// Not provider.deadline or drift.arch: they run programs, which the fake machine's daemon only echoes.
	const cases = conformanceCases.filter((one) => ["provider", "health", "drift"].includes(one.group) && one.level === "core" && !["provider.deadline", "drift.arch"].includes(one.id));
	const image = await prepared(provider);
	const report = await runConformance(provider, { image, cases, dial: dialKitOf(vendor, dial, options), caseTimeoutMs: 20_000, cleanupTimeoutMs: 5_000 });
	assert.ok(report.results.length >= 3, report.results.map(({ id }) => id).join(" "));
	assert.equal(report.results.find(({ id }) => id === "provider.dial-token")?.status, "pass", JSON.stringify(report.results.find(({ id }) => id === "provider.dial-token")));
	assert.deepEqual(
		report.results.filter(({ status }) => status === "fail").map(({ id, reason }) => `${id}: ${reason}`),
		[],
	);
	assert.deepEqual(vendor.live(), [], "every VM made was ended");
	assert.deepEqual([image, vendor.saved()], [IMAGE, [IMAGE]], "the run's image is the box snapshot, the one thing left");
	assert.equal(PUBLIC_URL.startsWith("http://127.0.0.1"), true);
});

test("maritime is in the registry, and its conformance module reads COMPUTER_MARITIME_* alone, after its live switch, and refuses a dialKit off the public server", async () => {
	assert.ok(registry.providerIds.includes("maritime"));
	assert.equal((await registry.providerModule("maritime")).create, create);
	assert.deepEqual(maritimeModule.ENV, { live: "AGENTRUN_COMPUTER_LIVE_MARITIME", key: "COMPUTER_MARITIME_API_KEY", apiUrl: "COMPUTER_MARITIME_API_URL", image: "COMPUTER_MARITIME_IMAGE", daemon: "COMPUTER_MARITIME_DAEMON" });
	assert.throws(() => maritimeModule.settingsFromEnv({ MARITIME_API_KEY: KEY }), (error) => /set COMPUTER_MARITIME_API_KEY/.test(error.message) && !error.message.includes(KEY));
	const env = { COMPUTER_MARITIME_API_KEY: KEY };
	assert.deepEqual(maritimeModule.settingsFromEnv(env), { apiKey: KEY });
	assert.deepEqual(maritimeModule.settingsFromEnv({ ...env, COMPUTER_MARITIME_API_URL: "https://api.maritime.test" }), { apiKey: KEY, apiUrl: "https://api.maritime.test" });
	await assert.rejects(maritimeModule.createProvider({ env }), /set AGENTRUN_COMPUTER_LIVE_MARITIME=1/);
	assert.equal((await maritimeModule.createProvider({ env: { ...env, AGENTRUN_COMPUTER_LIVE_MARITIME: "1" } })).capabilities().maxLifetimeMs, 30 * 60_000);
	assert.equal((await maritimeModule.createHost({ env })).descriptor.id, "maritime");
	assert.match(maritimeModule.sweepScope({ env }), /^the Maritime account of the key sha256:[0-9a-f]{12} at https:\/\/api\.maritime\.sh$/);
	assert.ok(!maritimeModule.sweepScope({ env }).includes(KEY));
	// The run's image is the box snapshot, found or built live; COMPUTER_MARITIME_IMAGE names another with no call.
	await assert.rejects(maritimeModule.conformanceImage({ env }), /set AGENTRUN_COMPUTER_LIVE_MARITIME=1/, "the box snapshot is built live");
	const vendor = fakeMaritime({ saved: [IMAGE] });
	assert.equal(await maritimeModule.conformanceImage({ env: { ...env, AGENTRUN_COMPUTER_LIVE_MARITIME: "1" }, fetch: vendor.fetch }), IMAGE);
	assert.deepEqual([...new Set(vendor.calls.map(({ method, path }) => `${method} ${path}`))], ["GET /v1/sandboxes", "GET /v1/snapshots"], "the build VMs a crash left, then the snapshots");
	assert.equal(await maritimeModule.conformanceImage({ env: { ...env, COMPUTER_MARITIME_IMAGE: "my-box" } }), "my-box");
	assert.throws(() => maritimeModule.dialKit({ env }), /^Error: Maritime's machines dial the server that minted their tokens, and this run has no public server: run its Core with packages\/serve\/scripts\/dial-conformance\.mjs --provider maritime/);
});
