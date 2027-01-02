// The Archil mount's shared part (src/mount-archil.ts), with a fake root channel and a fake computerd client: no vendor,
// no archil, no root. Every provider's Archil computer goes through it: the spec rule, the steps at create (preflight,
// takeover, mount or revoke, serve) through the provider's own root exec, the syncing client, the read-back and
// the release. The token reaches the helper's stdin alone, and no refusal, error, argv or label holds it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import test from "node:test";
import { inspect } from "node:util";
import * as computer from "../dist/index.js";

const {
	ARCHIL_HELPER,
	MOUNT_LABEL,
	archilEgressOf,
	archilLabels,
	archilMount,
	archilReadBack,
	archilRefusals,
	archilRelease,
	archilSync,
	helperSha256,
	recordedMount,
	syncingClient,
	EPOCH_LABEL,
	RUN_LABEL,
} = computer;

/** The client an Archil computer's connection is: each change synced through the resident serve (mount.sync). */
const archilSyncing = (client) => syncingClient(client, archilSync(client));

const TOKEN = "tok-archil-shared-0123456789abcdef";

test("a save that failed is told by its code, once each; one that landed is not", async () => {
	const answers = [{ ok: true, value: { exitCode: 0 } }, { ok: true, value: { exitCode: 90 } }, { ok: false, error: { code: "gone", message: "the connection ended" } }];
	const told = [];
	const sync = archilSync({ call: async () => answers.shift() }, (code) => told.push(code));
	assert.deepEqual([(await sync()).ok, (await sync()).ok, (await sync()).ok], [true, false, false]);
	assert.deepEqual(told, ["refused", "gone"]);
	const throwing = archilSync({ call: async () => ({ ok: true, value: { exitCode: 90 } }) }, () => { throw new Error("no log"); });
	assert.equal((await throwing()).error.code, "refused", "a teller that throws changes nothing of the answer");
});
const RUN = "r1";
const MOUNT = { kind: "archil", disk: "dsk-00000000000baf76", region: "aws-us-east-1", folder: `agents/a1/runs/${RUN}/work`, token: TOKEN };
const LABELS = { [RUN_LABEL]: RUN, [EPOCH_LABEL]: "3" };
const SPEC = { image: "snap", lifetimeMs: 60_000, network: "none", labels: LABELS, mount: MOUNT };
const HELPER_SHA = createHash("sha256").update(readFileSync(new URL("../box/agentrun-archil", import.meta.url))).digest("hex");
const ok = (value) => ({ ok: true, value });
const fail = (code, message) => ({ ok: false, error: { code, message } });
/** The workspace view's own token: a read-only disk user's, never TOKEN. */
const VIEW_TOKEN = "tok-archil-view-ro-fedcba9876543210";
const noToken = (value, what) => {
	assert.ok(!JSON.stringify(value ?? null).includes(TOKEN), `${what} holds the token`);
	assert.ok(!JSON.stringify(value ?? null).includes(VIEW_TOKEN), `${what} holds the view's token`);
};

/** What a computer's preflight prints when it is as the image makes it. */
const GOOD_PREFLIGHT = ["uid 0", `helper ${HELPER_SHA} -rwxr-xr-x 0 0`, "archil Archil Client: v0.10.1-1793222256, 1001, proto=Version2", "tool 2510:2510", "sudo none", "fuse present"].join("\n");

/** A root channel that records each call and answers by the helper's verb (or "preflight"). */
function fakeRoot(answers = {}) {
	const calls = [];
	return {
		calls,
		verbs: () => calls.map(({ argv }) => (argv[0] === ARCHIL_HELPER ? argv[1] : "preflight")),
		async run(argv, options) {
			calls.push({ argv: [...argv], stdin: options.stdin });
			const verb = argv[0] === ARCHIL_HELPER ? argv[1] : "preflight";
			const answer = answers[verb] ?? (verb === "preflight" ? { exitCode: 0, output: GOOD_PREFLIGHT } : { exitCode: 0, output: "" });
			return typeof answer === "function" ? answer(argv, options) : "ok" in answer ? answer : ok(answer);
		},
	};
}

const released = (refs = []) => async () => ok({ released: refs, kept: [], unproven: [] });

test("archilRefusals: an Archil spec takes the run and epoch labels, the helper's shapes and a disk token, in words that never hold the token; the network is the provider's to take", () => {
	assert.deepEqual(archilRefusals(SPEC), []);
	for (const network of ["open", { allow: ["example.com"] }]) assert.deepEqual(archilRefusals({ ...SPEC, network }), [], `${JSON.stringify(network)}: the descriptor's forms decide, not the mount`);
	const cases = [
		[{ labels: { [EPOCH_LABEL]: "3" } }, /agentrun\.run/, "no run label"],
		[{ labels: { [RUN_LABEL]: RUN } }, /agentrun\.epoch/, "no epoch label"],
		[{ labels: { ...LABELS, [EPOCH_LABEL]: "03" } }, /agentrun\.epoch/, "an epoch that is not one"],
		[{ mount: { ...MOUNT, folder: "runs/r1" } }, /mount\.folder/, "a folder of another shape"],
		[{ mount: { ...MOUNT, folder: "agents/a1/runs/r2/work" } }, /run r2.*agentrun\.run/, "another run's folder"],
		[{ mount: { ...MOUNT, disk: "dsk;rm" } }, /mount\.disk/, "a disk of another shape"],
		[{ mount: { ...MOUNT, region: "us" } }, /mount\.region/, "a region with no provider"],
		[{ mount: { ...MOUNT, token: "short" } }, /mount\.token/, "a token too short"],
		[{ mount: { ...MOUNT, token: `${TOKEN} x` } }, /mount\.token/, "a token with a space"],
	];
	for (const [change, words, what] of cases) {
		const refusals = archilRefusals({ ...SPEC, ...change });
		assert.ok(refusals.some(({ message }) => words.test(message)), `${what}: ${JSON.stringify(refusals)}`);
		noToken(refusals, what);
	}
	// A token put in the wrong field is not echoed either.
	noToken(archilRefusals({ ...SPEC, mount: { ...MOUNT, folder: TOKEN } }), "a token in the folder");
	assert.deepEqual(archilRefusals({ ...SPEC, mount: undefined }), [], "no mount: nothing to refuse here");
	assert.deepEqual(archilRefusals({ ...SPEC, mount: { kind: "bind", path: "/x" } }), [], "a bind is not this rule's");
});

// EXPERIMENTAL (a Codex pane): an agent's workspace, agents/<agent>/workspace, the one folder each pane of the agent
// mounts in place of its run's. It carries no run, so the run label's equality is a run folder's rule alone.
const WORKSPACE_MOUNT = { ...MOUNT, folder: "agents/a1/workspace" };

test("archilRefusals: an agent's workspace folder passes; a run folder of another run is still refused; nothing else of the workspace's shape passes", () => {
	assert.deepEqual(archilRefusals({ ...SPEC, mount: WORKSPACE_MOUNT }), [], "agents/<agent>/workspace, under the run's labels");
	assert.ok(archilRefusals({ ...SPEC, labels: { [EPOCH_LABEL]: "3" }, mount: WORKSPACE_MOUNT }).some(({ message }) => /agentrun\.run/.test(message)), "still made for a run: its label is required");
	assert.ok(archilRefusals({ ...SPEC, mount: { ...MOUNT, folder: "agents/a1/runs/r2/work" } }).some(({ message }) => /run r2.*agentrun\.run/.test(message)), "another run's folder");
	for (const folder of ["agents/a1/workspace/", "agents/a1/workspace/x", "agents/a1/workspaces", "agents/../workspace", "agents//workspace", "agents/.a/workspace", "agents/a1/runs/r1/workspace", "agents/a1/work", "workspace", "/agents/a1/workspace"]) {
		const refusals = archilRefusals({ ...SPEC, mount: { ...MOUNT, folder } });
		assert.ok(refusals.some(({ field, message }) => field === "mount" && /mount\.folder/.test(message)), `${folder}: ${JSON.stringify(refusals)}`);
	}
});

test("archilLabels and recordedMount round-trip an agent's workspace as well as a run's folder; a run folder's label is as before", () => {
	const run = archilLabels(MOUNT);
	assert.equal(run[MOUNT_LABEL], JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, agent: "a1" }), "a run folder's label unchanged: an earlier build's reads the same");
	assert.deepEqual(recordedMount({ ...LABELS, ...run }), { kind: "archil", disk: MOUNT.disk, region: MOUNT.region, folder: MOUNT.folder });
	const workspace = archilLabels(WORKSPACE_MOUNT);
	assert.equal(workspace[MOUNT_LABEL], JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, agent: "a1", place: "workspace" }));
	noToken(workspace, "the workspace's label");
	assert.deepEqual(recordedMount({ ...LABELS, ...workspace }), { kind: "archil", disk: MOUNT.disk, region: MOUNT.region, folder: WORKSPACE_MOUNT.folder });
	assert.deepEqual(recordedMount({ ...LABELS, [MOUNT_LABEL]: JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, agent: "a1", place: "run" }) }), { kind: "archil", disk: MOUNT.disk, region: MOUNT.region, folder: MOUNT.folder }, "place run names the run's");
	for (const place of ["work", "agents/a1/workspace", "", 7, null]) assert.equal(recordedMount({ ...LABELS, [MOUNT_LABEL]: JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, agent: "a1", place }) }), undefined, `place ${JSON.stringify(place)} is no place this provider writes`);
	const line = `${MOUNT.disk}:/${WORKSPACE_MOUNT.folder}[${MOUNT.region}] /workspace fuse.archil rw,nosuid,nodev 0 0`;
	const read = archilReadBack({ mounts: `proc /proc proc rw,hidepid=invisible 0 0\n${line}\n`, epoch: 3, served: true, recorded: recordedMount({ ...LABELS, ...workspace }) });
	assert.deepEqual(read, computer.readBackOf(WORKSPACE_MOUNT, 3), "the mount table reads the workspace back");
});

test("archilMount's preflight gives the helper back to root, 0755, a regular file never through a link, before it reads the helper's sha256", async () => {
	// The E2B live run: E2B's template build left the helper -rwxrwxrwx at run time, though the recipe chmods it 0755
	// and the build's own check passed. Root restores owner and mode first; the sha256 then proves it is the package's
	// helper, so one another user changed while it was writable is still refused.
	const root = fakeRoot();
	await archilMount({ root, mount: MOUNT, self: { id: "c", name: "c" }, releaseOlder: released(), timeoutMs: 1000 });
	const script = root.calls[0].argv[2];
	const restore = script.indexOf('[ -f "$h" ] && [ ! -L "$h" ] && chown root:root "$h" && chmod 0755 "$h"');
	assert.ok(restore > 0, script);
	assert.ok(restore < script.indexOf("sha256sum"), "restored before the sha256 is read");
});

test("archilMount: a computer with no /dev/fuse is refused in those words alone, before the takeover or any mount", async () => {
	// Daytona's GPU host (live 11-11): root, the helper and the client all as the image makes them, but no FUSE device.
	const root = fakeRoot({ preflight: { exitCode: 0, output: GOOD_PREFLIGHT.replace("fuse present", "fuse absent") } });
	let took = false;
	const done = await archilMount({ root, mount: MOUNT, self: { id: "c", name: "c" }, releaseOlder: async () => ((took = true), ok({ released: [], kept: [], unproven: [] })), timeoutMs: 1000 });
	assert.deepEqual(done, fail("refused", "this computer has no /dev/fuse, so the Archil folder can't be mounted"));
	assert.deepEqual(root.verbs(), ["preflight"], "nothing after the preflight");
	assert.equal(took, false, "no takeover");
	assert.match(root.calls[0].argv[2], /echo "fuse \$\(\[ -c \/dev\/fuse \] && echo present \|\| echo absent\)"/);
	// A preflight that says nothing of FUSE is an image other than the package's: refused as drift.
	const silent = await archilMount({ root: fakeRoot({ preflight: { exitCode: 0, output: GOOD_PREFLIGHT.replace("\nfuse present", "") } }), mount: MOUNT, self: { id: "c", name: "c" }, releaseOlder: released(), timeoutMs: 1000 });
	assert.match(silent.error.message, /the preflight did not find \/dev\/fuse/);
});

test("archilMount: preflight, the takeover, mount, then serve, each as root through the provider's own exec (no netlock: the tools' network is init's own namespace); the token on the mount's stdin alone", async () => {
	const root = fakeRoot();
	const done = await archilMount({ root, mount: MOUNT, releaseOlder: released(), timeoutMs: 1000 });
	assert.deepEqual(done, ok(undefined));
	assert.deepEqual(root.verbs(), ["preflight", "mount", "serve"]);
	assert.deepEqual(root.calls[1].argv, [ARCHIL_HELPER, "mount", MOUNT.disk, MOUNT.region, MOUNT.folder]);
	assert.equal(root.calls[1].stdin, `${TOKEN}\n`);
	assert.deepEqual(root.calls[2].argv, [ARCHIL_HELPER, "serve"]);
	for (const [at, call] of root.calls.entries()) {
		noToken(call.argv, `call ${at}'s argv`);
		if (at !== 1) assert.equal(call.stdin, undefined, `call ${at} gets no stdin`);
	}
	assert.equal(computer.archilNetwork, undefined, "no netlock read-back");
});

test("archilMount with an egress gateway hands the helper's mount egress=<gateway>:<mount lane>:<data lane>, last, and serve nothing new", async () => {
	const root = fakeRoot();
	const egress = { gateway: "192.0.2.40", mountLane: 18100, dataLane: 42050 };
	const done = await archilMount({ root, mount: MOUNT, releaseOlder: released(), timeoutMs: 1000, egress });
	assert.deepEqual(done, ok(undefined));
	assert.deepEqual(root.calls[1].argv, [ARCHIL_HELPER, "mount", MOUNT.disk, MOUNT.region, MOUNT.folder, "egress=192.0.2.40:18100:42050"]);
	assert.deepEqual(root.calls[2].argv, [ARCHIL_HELPER, "serve"]);
});

test("archilEgressOf reads <IPv4 gateway>:<mount lane>:<data lane> as the helper does, and refuses every other shape in words", () => {
	assert.deepEqual(archilEgressOf("192.0.2.40:18100:42050"), { gateway: "192.0.2.40", mountLane: 18100, dataLane: 42050 });
	for (const text of ["", "192.0.2.40", "192.0.2.40:18100", "192.0.2.40:18100:18100", "192.0.2.40:8100:42050", "192.0.2.40:18100:32050", "192.0.2.40:0:42050", "192.0.2.40:65536:42050", "192.0.2.400:18100:42050", "proxy.internal:18100:42050", "192.0.2.40:18100:42050:1", "192.0.2.40:018100:42050", " 192.0.2.40:18100:42050"]) {
		assert.throws(() => archilEgressOf(text), /the Archil egress is <IPv4 gateway>:<mount lane>:<data lane>/, JSON.stringify(text));
	}
});

test("archilMount: a takeover releases the lower epochs before any mount; released any, or the folder held, it revokes; a failed release revokes nothing", async () => {
	const order = [];
	const root = fakeRoot();
	const wrapped = {
		run: (argv, options) => {
			order.push(argv[0] === ARCHIL_HELPER ? argv[1] : "preflight");
			return root.run(argv, options);
		},
	};
	const releasing = async () => {
		order.push("releaseOlder");
		return ok({ released: [{ id: "old", name: "old" }], kept: [], unproven: [] });
	};
	assert.deepEqual(await archilMount({ root: wrapped, mount: MOUNT, releaseOlder: releasing, timeoutMs: 1000 }), ok(undefined));
	// The computer is proven as the image makes it before any older one is destroyed for it; the run's computers are listed
	// again right before the force.
	assert.deepEqual(order, ["preflight", "releaseOlder", "releaseOlder", "revoke", "serve"]);
	assert.equal(root.calls.find(({ argv }) => argv[1] === "revoke").stdin, `${TOKEN}\n`);

	const held = fakeRoot({ mount: { exitCode: 1, output: "mount failed: dsk:/agents/a1/runs/r1/work has an outstanding delegation" } });
	assert.deepEqual(await archilMount({ root: held, mount: MOUNT, releaseOlder: released(), timeoutMs: 1000 }), ok(undefined));
	assert.deepEqual(held.verbs(), ["preflight", "mount", "revoke", "serve"], "held by a client no listing shows: revoke, then serve");

	for (const failed of [fail("refused", "fenced: run r1 has c at epoch 4, above this claim's epoch 3"), fail("daytona", "could not release old")]) {
		const nothing = fakeRoot();
		const result = await archilMount({ root: nothing, mount: MOUNT, releaseOlder: async () => failed, timeoutMs: 1000 });
		assert.equal(result.ok, false);
		assert.match(result.error.message, /takeover/);
		assert.ok(result.error.message.includes(failed.error.message));
		assert.deepEqual(nothing.verbs(), ["preflight"], "no mount, no revoke");
	}
});

test("archilMount: each mount by force is told, with the older computers still being paused as listed right before it and whether the folder was held; a plain mount tells nothing", async () => {
	const old = { id: "old", name: "old" };
	const HELD_OUT = { exitCode: 1, output: "mount failed: dsk:/agents/a1/runs/r1/work has an outstanding delegation" };
	const run = async ({ lists, held, machine = {} }) => {
		const told = [];
		const root = fakeRoot(machine);
		const answers = [...lists];
		const result = await archilMount({ root, mount: MOUNT, releaseOlder: async () => ok({ released: [], kept: [], unproven: [], ...(answers.length > 1 ? answers.shift() : answers[0]) }), timeoutMs: 1000, forced: { ...(held ? { held } : {}), told: (said) => told.push(said) } });
		return { ok: result.ok, told, verbs: root.verbs() };
	};
	const folder = MOUNT.folder;
	assert.deepEqual((await run({ lists: [{}] })).told, [], "a plain mount");
	const beside = { parking: [old] };
	for (const holds of [true, false]) {
		assert.deepEqual((await run({ lists: [beside], held: async (asked) => (assert.equal(asked, folder), holds) })).told, [{ folder, pausing: [old], released: [], held: holds, mounted: true }]);
	}
	assert.deepEqual((await run({ lists: [beside] })).told, [{ folder, pausing: [old], released: [], mounted: true }], "nothing says whether it was held");
	assert.deepEqual((await run({ lists: [beside], held: async () => { throw new Error("no answer"); } })).told, [{ folder, pausing: [old], released: [], mounted: true }], "a read that fails stops nothing");
	// Its pause ended between the two lists, so it was let go and deleted as any other: nothing of it is lost.
	assert.deepEqual((await run({ lists: [beside, { released: [old] }], held: async () => false })).told, [{ folder, pausing: [], released: [old], held: false, mounted: true }]);
	assert.deepEqual((await run({ lists: [{}], machine: { mount: HELD_OUT }, held: async () => assert.fail("a plain mount found it held") })).told, [{ folder, pausing: [], released: [], held: true, mounted: true }]);
	const failed = await run({ lists: [beside], machine: { revoke: { exitCode: 1, output: "no" } } });
	assert.deepEqual([failed.ok, failed.told], [false, [{ folder, pausing: [old], released: [], mounted: false }]]);
	const throws = await archilMount({ root: fakeRoot(), mount: MOUNT, releaseOlder: async () => ok({ released: [], kept: [], unproven: [], parking: [old] }), timeoutMs: 1000, forced: { told: () => { throw new Error("its own"); } } });
	assert.deepEqual(throws, ok(undefined), "what hears of it decides nothing");
});

test("archilMount: a read of the holds that never answers keeps the force waiting 3 s at most", async (t) => {
	const bounds = [];
	t.mock.method(AbortSignal, "timeout", (ms) => {
		bounds.push(ms);
		// A timer of its own, which keeps the test's process alive until it fires: the real one's doesn't.
		const over = new AbortController();
		setTimeout(() => over.abort(new DOMException("over", "TimeoutError")), 20);
		return over.signal;
	});
	const told = [];
	const done = await archilMount({ root: fakeRoot(), mount: MOUNT, releaseOlder: async () => ok({ released: [], kept: [], unproven: [], parking: [{ id: "old", name: "old" }] }), timeoutMs: 1000, forced: { held: () => new Promise(() => {}), told: (said) => told.push(said) } });
	assert.deepEqual(done, ok(undefined));
	assert.deepEqual([bounds, told[0].held], [[3000], undefined]);
});

test("archilMount: a higher epoch that appears between the takeover and the force fences it: the listing is read again right before any revoke, and nothing is forced", async () => {
	// Review (#1994, P2-1): two creates of one run interleave, epoch 3 lagging. Its takeover saw no higher epoch, then an
	// epoch 4 computer was made and mounted; epoch 3's revoke must not take the folder from it.
	const SELF = { id: "c-3", name: "c-3" };
	const fenced = fail("refused", "fenced: run r1 has c-4 at epoch 4, above this claim's epoch 3; a later claim holds the run, so nothing was released");
	for (const [what, root, first] of [
		["released lower epochs, then force", fakeRoot(), ok({ released: [{ id: "c-2", name: "c-2" }], kept: [SELF], unproven: [] })],
		["a held folder, then force", fakeRoot({ mount: { exitCode: 1, output: "mount failed: dsk:/agents/a1/runs/r1/work has an outstanding delegation" } }), ok({ released: [], kept: [SELF], unproven: [] })],
	]) {
		let calls = 0;
		const releaseOlder = async () => (++calls === 1 ? first : fenced);
		const result = await archilMount({ root, mount: MOUNT, self: SELF, releaseOlder, timeoutMs: 1000 });
		assert.equal(result.ok, false, what);
		assert.equal(result.error.code, "refused", what);
		assert.match(result.error.message, /epoch 4/, what);
		assert.ok(!root.verbs().includes("revoke"), `${what}: nothing forced (${root.verbs()})`);
		assert.ok(!root.verbs().includes("serve"), `${what}: no serve`);
		assert.equal(calls, 2, `${what}: the listing is read again before the force`);
	}
});

test("archilMount: another computer of the run at the claim's own epoch is never forced off: a held folder then refuses in words, and a takeover of lower epochs mounts without force", async () => {
	const SELF = { id: "c-new", name: "c-new" };
	const twin = { id: "c-twin", name: "c-twin" };
	const keeping = (released = []) => async () => ok({ released, kept: [SELF, twin], unproven: [] });

	const held = fakeRoot({ mount: { exitCode: 1, output: "mount failed: dsk:/agents/a1/runs/r1/work has an outstanding delegation" } });
	const refused = await archilMount({ root: held, mount: MOUNT, self: SELF, releaseOlder: keeping(), timeoutMs: 1000 });
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "refused");
	assert.match(refused.error.message, /c-twin/);
	assert.match(refused.error.message, /same epoch|epoch 3/);
	noToken(refused, "the refusal");
	assert.deepEqual(held.verbs(), ["preflight", "mount"], "no revoke, no serve");

	const takeover = fakeRoot();
	assert.deepEqual(await archilMount({ root: takeover, mount: MOUNT, self: SELF, releaseOlder: keeping([{ id: "old", name: "old" }]), timeoutMs: 1000 }), ok(undefined));
	assert.deepEqual(takeover.verbs(), ["preflight", "mount", "serve"], "lower epochs released, but a twin is listed: mount, never revoke");

	// The computer itself, listed at its own epoch, is no twin.
	const alone = fakeRoot({ mount: { exitCode: 1, output: "mount failed: dsk:/agents/a1/runs/r1/work has an outstanding delegation" } });
	assert.deepEqual(await archilMount({ root: alone, mount: MOUNT, self: SELF, releaseOlder: async () => ok({ released: [], kept: [SELF], unproven: [] }), timeoutMs: 1000 }), ok(undefined));
	assert.deepEqual(alone.verbs(), ["preflight", "mount", "revoke", "serve"]);
});

test("archilMount: a preflight that differs from the image refuses before anything else, naming each difference", async () => {
	const wrong = ["uid 1000", "helper 0000 -rwxrwxrwx 1000 1000", "archil Archil Client: v0.10.0-1792692895", "tool 1000:1000", "sudo /usr/bin/sudo"].join("\n");
	const root = fakeRoot({ preflight: { exitCode: 0, output: wrong } });
	const result = await archilMount({ root, mount: MOUNT, releaseOlder: released(), timeoutMs: 1000 });
	assert.equal(result.ok, false);
	assert.equal(result.error.code, "refused");
	for (const words of [/not root/, /helper/, /0\.10\.1/, /agentrun-tool/, /sudo/]) assert.match(result.error.message, words);
	assert.deepEqual(root.verbs(), ["preflight"]);
});

test("archilMount: each step's failure stops the next, in words that never hold the token, even when the computer printed it", async () => {
	for (const [verb, answer, words] of [
		["mount", { exitCode: 4, output: "agentrun-archil: /proc is not mounted with hidepid=2" }, /hidepid/],
		["mount", { exitCode: 1, output: `archil: bad token ${TOKEN}` }, /mount.*exit 1/],
		["serve", { exitCode: 4, output: "agentrun-archil: computerd at /opt/agentrun/computerd is not root's alone" }, /serve.*root's alone/],
		["mount", fail("daytona", `the exec failed with ${TOKEN}`), /mount/],
	]) {
		const root = fakeRoot({ [verb]: answer });
		const result = await archilMount({ root, mount: MOUNT, releaseOlder: released(), timeoutMs: 1000 });
		assert.equal(result.ok, false, verb);
		assert.match(result.error.message, words, verb);
		noToken(result, `${verb}'s failure`);
		const steps = root.verbs();
		assert.equal(steps.at(-1), verb, `${verb}: nothing after it`);
	}
});

test("archilMount: a failure's words hold the token in no form: not as written, base64, base64url, URL-encoded or hex, nor any 8 characters of it", async () => {
	// Review (#1994, P2-4): only the exact token was cut, so a helper or client that echoed it in another form leaked it.
	const token = "tok+archil/scrub=0123456789abcdefXYZ~.";
	const forms = {
		written: token,
		base64: Buffer.from(token).toString("base64"),
		base64url: Buffer.from(token).toString("base64url"),
		urlEncoded: encodeURIComponent(token),
		hex: Buffer.from(token).toString("hex"),
		chunk: token.slice(5, 17),
	};
	for (const [form, shown] of Object.entries(forms)) {
		const root = fakeRoot({ mount: { exitCode: 1, output: `archil: refused the token ${shown} for this disk` } });
		const result = await archilMount({ root, mount: { ...MOUNT, token }, releaseOlder: released(), timeoutMs: 1000 });
		assert.equal(result.ok, false, form);
		const words = result.error.message;
		assert.match(words, /refused the token .* for this disk/, `${form}: the rest of the words stay`);
		for (const [other, value] of Object.entries(forms)) assert.ok(!words.includes(value), `${form}: the words hold the token ${other}: ${words}`);
		for (let at = 0; at + 8 <= token.length; at++) assert.ok(!words.includes(token.slice(at, at + 8)), `${form}: the words hold 8 characters of the token at ${at}: ${words}`);
	}
});

/** A computerd client that answers every call, mount.sync with `syncs` in order (default exit 0), and records each. */
function fakeClient({ syncs = [], answer = () => ok({}), syncDelay = 0 } = {}) {
	const calls = [];
	let at = 0;
	return {
		calls,
		methods: () => calls.map(([method]) => method),
		async call(method, params) {
			calls.push([method, params]);
			if (method === "mount.sync") {
				if (syncDelay) await new Promise((resolve) => setTimeout(resolve, syncDelay));
				const next = syncs[at++] ?? ok({ exitCode: 0 });
				return next;
			}
			return answer(method, params);
		},
		close() {},
	};
}

test("syncingClient: every call that may change the folder syncs before it answers; a read does not", async () => {
	const mutating = [
		["files.write", { path: "/workspace/a", data: "" }],
		["files.move", { from: "/workspace/a", to: "/workspace/b" }],
		["files.remove", { path: "/workspace/b" }],
		["files.mkdir", { path: "/workspace/d" }],
		["tar.push.end", { id: "t" }],
		["exec.run", { argv: ["true"], timeoutMs: 1000 }],
		// Review (#1994, P1): process.start makes its log file, and any missing folder above it, which may be in /workspace.
		["process.start", { argv: ["sleep", "60"], log: "/workspace/logs/run.log" }],
		["process.write", { id: "p", data: "" }],
		["process.signal", { id: "p", signal: "TERM" }],
		["process.wait", { id: "p" }],
	];
	for (const [method, params] of mutating) {
		const client = fakeClient();
		const result = await archilSyncing(client).call(method, params);
		assert.equal(result.ok, true, method);
		assert.deepEqual(client.methods(), [method, "mount.sync"], method);
	}
	for (const [method, params] of [["files.read", { path: "/workspace/a" }], ["files.stat", { path: "/" }], ["files.list", { path: "/" }], ["process.list", {}], ["tar.push.write", { id: "t", data: "" }], ["hello", { client: "x" }]]) {
		const client = fakeClient();
		await archilSyncing(client).call(method, params);
		assert.deepEqual(client.methods(), [method], `${method} does not sync`);
	}
	// Review (#1994, P1): a push that wrote files, then hit an entry the daemon refuses, ends at that tar.push.write (the
	// daemon drops it once its extraction stops), so no tar.push.end comes: the failed write syncs, and answers its own error.
	const refusedEntry = fakeClient({ answer: (method) => (method === "tar.push.write" ? fail("invalid", "push-1: entry ../x leaves the folder") : ok({})) });
	const failed = await archilSyncing(refusedEntry).call("tar.push.write", { id: "push-1", data: "" });
	assert.equal(failed.ok, false);
	assert.match(failed.error.message, /leaves the folder/);
	assert.deepEqual(refusedEntry.methods(), ["tar.push.write", "mount.sync"], "a failed push write syncs what the push wrote before it");
	// A process seen ended syncs; a read of one still running does not.
	for (const [exited, expected] of [[true, ["process.read", "mount.sync"]], [false, ["process.read"]]]) {
		const client = fakeClient({ answer: () => ok({ data: "", nextOffset: 0, dropped: 0, exited, size: 0 }) });
		await archilSyncing(client).call("process.read", { id: "p" });
		assert.deepEqual(client.methods(), expected, `process.read, exited ${exited}`);
	}
});

test("syncingClient: tar.push.begin syncs the folders it made, so a push begun and never ended leaves none unsynced; a whole push syncs at its begin and its end, never at a write", async () => {
	// Review (#1994, PRRT_kwDOUmdVMs61I7Wj): begin makes the destination folder and every missing one above it in
	// /workspace. A push that then sends nothing and never ends had no call left to sync them.
	const begun = fakeClient({ answer: () => ok({ id: "push-1" }) });
	const result = await archilSyncing(begun).call("tar.push.begin", { path: "/workspace/new/deep" });
	assert.equal(result.ok, true);
	assert.deepEqual(begun.methods(), ["tar.push.begin", "mount.sync"], "begin then nothing: its folders are synced");
	const whole = fakeClient({ answer: () => ok({ id: "push-1" }) });
	const syncing = archilSyncing(whole);
	await syncing.call("tar.push.begin", { path: "/workspace/new" });
	await syncing.call("tar.push.write", { id: "push-1", data: "" });
	await syncing.call("tar.push.write", { id: "push-1", data: "" });
	await syncing.call("tar.push.end", { id: "push-1" });
	assert.deepEqual(whole.methods(), ["tar.push.begin", "mount.sync", "tar.push.write", "tar.push.write", "tar.push.end", "mount.sync"], "one sync for the begin's folders, one for the files; none per write");
});

/** A computerd client that holds pushes as the daemon does, at most 8 open on a connection; mount.sync answers `sync()`. */
function pushDaemon(sync) {
	const calls = [];
	const open = new Set();
	let made = 0;
	return {
		calls,
		open,
		async call(method, params) {
			calls.push([method, params]);
			if (method === "mount.sync") return sync();
			if (method === "tar.push.begin") {
				if (open.size >= 8) return fail("limit", "a connection has at most 8 pushes open: end one first");
				const id = `push-${++made}`;
				open.add(id);
				return ok({ id });
			}
			if (method === "tar.push.end") return open.delete(params.id) ? ok({ entries: 0 }) : fail("not_found", `no push ${params.id}`);
			return ok({});
		},
		close() {},
	};
}

test("syncingClient: a push whose begin's sync fails or is not waited for is ended by its id, so no upload slot leaks; nine in a row still begin", async () => {
	// Review (#1994, PRRT_kwDOUmdVMs61KJcB): the sync's error replaced begin's result, so its caller never had the id
	// to end the push, and each failure held one of the connection's eight push slots for good.
	const failing = pushDaemon(() => ok({ exitCode: 1 }));
	const syncing = archilSyncing(failing);
	for (let n = 1; n <= 9; n++) {
		const result = await syncing.call("tar.push.begin", { path: "/workspace/new" });
		assert.equal(result.ok, false, `begin ${n}`);
		assert.notEqual(result.error.code, "limit", `begin ${n} found a slot: ${result.error.message}`);
		assert.match(result.error.message, /durable/);
	}
	assert.equal(failing.open.size, 0, "every push begun was ended");
	const expected = Array.from({ length: 9 }, (_, i) => [["tar.push.begin"], ["mount.sync"], ["tar.push.end", `push-${i + 1}`]]).flat();
	assert.deepEqual(failing.calls.map(([method, params]) => (method === "tar.push.end" ? [method, params.id] : [method])), expected, "begin, its sync, then the end of that push");

	// A caller that stops waiting for the sync, before it starts or while it runs, has its push ended too. Each sync is
	// held until the test lets it go; no clock is involved.
	const releases = [];
	const held = pushDaemon(() => new Promise((resolve) => releases.push(() => resolve(ok({ exitCode: 0 })))));
	const heldSyncing = archilSyncing(held);
	const already = new AbortController();
	already.abort();
	const early = await heldSyncing.call("tar.push.begin", { path: "/workspace/a" }, { signal: already.signal });
	assert.equal(early.ok, false);
	assert.equal(early.error.code, "aborted");
	const late = new AbortController();
	const pending = heldSyncing.call("tar.push.begin", { path: "/workspace/b" }, { signal: late.signal });
	while (!held.calls.some(([method, params]) => method === "tar.push.begin" && params.path === "/workspace/b")) await new Promise((resolve) => setImmediate(resolve));
	late.abort();
	const stopped = await pending;
	assert.equal(stopped.ok, false);
	assert.equal(stopped.error.code, "aborted");
	for (const release of releases) release();
	assert.equal(held.open.size, 0, "both pushes ended");
	assert.deepEqual(held.calls.filter(([method]) => method === "tar.push.end").map(([, params]) => params.id), ["push-1", "push-2"]);
});

test("syncingClient: a sync that fails fails the call in words; a call that failed still syncs, and answers its own error", async () => {
	for (const sync of [ok({ exitCode: 1 }), fail("not_found", "no Archil sync server at /run/agentrun-archil/archil.sock")]) {
		const client = fakeClient({ syncs: [sync] });
		const result = await archilSyncing(client).call("files.write", { path: "/workspace/a", data: "" });
		assert.equal(result.ok, false, JSON.stringify(sync));
		assert.match(result.error.message, /files\.write .*durable/);
	}
	const client = fakeClient({ answer: () => fail("denied", "permission denied") });
	const result = await archilSyncing(client).call("files.write", { path: "/workspace/a", data: "" });
	assert.deepEqual(result, fail("denied", "permission denied"));
	assert.deepEqual(client.methods(), ["files.write", "mount.sync"]);
});

test("syncingClient: a call the client gave up on at its own timeoutMs (no answer came) answers at once; the sync it starts goes on, and is not waited for", async (t) => {
	// Review (#2800, PRRT_kwDOUmdVMs63hNMJ): an exec.run the client bounded at its timeoutMs on a hung transport then
	// waited for a mount.sync over that same transport, which never answers: the caller never got its timeout. A real
	// DaemonClient over streams no daemon answers, on mock timers: no wall clock.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const toDaemon = new PassThrough();
	const fromDaemon = new PassThrough();
	const written = [];
	toDaemon.on("data", (chunk) => written.push(...chunk.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).method)));
	const client = new computer.DaemonClient({ readable: fromDaemon, writable: toDaemon });
	let answered;
	archilSyncing(client)
		.call("exec.run", { argv: ["sleep", "120"], timeoutMs: 2_000 })
		.then((result) => (answered = result));
	t.mock.timers.tick(7_000);
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(answered?.ok, false, "the timeout reaches its caller while the sync still hangs");
	assert.equal(answered.error.code, "timeout");
	assert.match(answered.error.message, /exec\.run had no answer within 7 s/);
	assert.ok(written.includes("mount.sync"), `the sync was still asked for: ${written.join(", ")}`);
	client.close();
});

test("syncingClient: a timeout the daemon answered (the call ran, in part) still waits for the sync, then answers its own error", async () => {
	// Review (#2800, PRRT_kwDOUmdVMs63hWAq): process.write can answer timeout after part of its input reached a process
	// that writes into the folder; that answer came over a live transport, so the sync is waited for. Held, no clock.
	let finish;
	const held = new Promise((resolve) => {
		finish = resolve;
	});
	const timedOut = fail("timeout", "process.write wrote 3 of 10 bytes before its timeout");
	const client = {
		async call(method) {
			if (method === "mount.sync") return held;
			return method === "process.write" ? timedOut : ok({});
		},
		close() {},
	};
	let answered;
	archilSyncing(client)
		.call("process.write", { id: "p", data: "0123456789" })
		.then((result) => (answered = result));
	for (let i = 0; i < 20; i++) await Promise.resolve();
	assert.equal(answered, undefined, "it waits for the sync");
	finish(ok({ exitCode: 0 }));
	for (let i = 0; i < 20; i++) await Promise.resolve();
	assert.deepEqual(answered, timedOut);
});

test("syncingClient: coalesced: calls during a sync in flight wait for it, then share one more", async () => {
	const client = fakeClient({ syncDelay: 30 });
	const syncing = archilSyncing(client);
	const first = syncing.call("files.write", { path: "/workspace/1", data: "" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	const rest = await Promise.all([2, 3, 4].map((n) => syncing.call("files.write", { path: `/workspace/${n}`, data: "" })));
	await first;
	assert.ok(rest.every((result) => result.ok));
	assert.equal(client.methods().filter((method) => method === "mount.sync").length, 2, "one in flight, then one shared by the three");
});

test("syncingClient: never two syncs in flight, whichever microtask a call lands on as one sync ends and its follower starts", async () => {
	// Review (#1994, PRRT_kwDOUmdVMs61HbFO): the run's finally cleared it a microtask before the queued follower started
	// the next, and a call in that gap started a sync of its own beside the follower's: two archil syncs on one folder.
	// Each mount.sync is held until the test lets it go; calls come one per microtask turn; no clock is involved.
	const held = [];
	let inFlight = 0;
	let most = 0;
	const client = {
		async call(method) {
			if (method !== "mount.sync") return ok({});
			inFlight++;
			most = Math.max(most, inFlight);
			return new Promise((resolve) => {
				held.push(() => {
					inFlight--;
					resolve(ok({ exitCode: 0 }));
				});
			});
		},
		close() {},
	};
	const syncing = archilSyncing(client);
	const calls = [];
	const write = (n) => calls.push(syncing.call("files.write", { path: `/workspace/${n}`, data: "" }));
	const turns = async (n) => {
		for (let i = 0; i < n; i++) await Promise.resolve();
	};
	write(0);
	await turns(5);
	write(1); // waits as the follower of the sync in flight
	await turns(5);
	held.shift()(); // the first sync ends: its follower is to start next
	for (let i = 0; i < 40; i++) {
		write(`late-${i}`);
		await Promise.resolve();
	}
	// Let every sync still held end, in turn, until every call has its answer.
	while (held.length > 0 || inFlight > 0) {
		held.shift()?.();
		await turns(20);
	}
	const answers = await Promise.all(calls);
	assert.ok(answers.every((answer) => answer.ok), JSON.stringify(answers.filter((answer) => !answer.ok)));
	assert.equal(most, 1, `at most one archil sync runs at once; ${most} ran together`);
});

test("syncingClient: a caller whose signal fires stops waiting for the sync, in words; the sync goes on, and others still wait for it", async () => {
	// Review (#1994, P1): the sync is held until the test lets it go, so no clock is involved.
	let finish;
	const held = new Promise((resolve) => {
		finish = resolve;
	});
	const calls = [];
	const client = {
		async call(method) {
			calls.push(method);
			if (method === "mount.sync") return held;
			return ok({});
		},
		close() {},
	};
	const syncing = archilSyncing(client);
	const stopping = new AbortController();
	const cancelled = syncing.call("files.write", { path: "/workspace/a", data: "" }, { signal: stopping.signal });
	const patient = syncing.call("files.write", { path: "/workspace/b", data: "" });
	await Promise.resolve();
	stopping.abort();
	const stopped = await cancelled;
	assert.equal(stopped.ok, false);
	assert.equal(stopped.error.code, "aborted");
	assert.match(stopped.error.message, /files\.write ran/);
	assert.match(stopped.error.message, /sync/);

	// Already aborted when the call returns: it answers at once, without waiting for any sync.
	const gone = new AbortController();
	gone.abort();
	const late = await syncing.call("files.write", { path: "/workspace/c", data: "" }, { signal: gone.signal });
	assert.equal(late.ok, false);
	assert.equal(late.error.code, "aborted");

	finish(ok({ exitCode: 0 }));
	assert.equal((await patient).ok, true, "a caller with no signal still waits for the sync, and gets its answer");
	assert.ok(calls.includes("mount.sync"));
});

test("syncingClient: a signal answers its own answer at once, whatever becomes of the save it asks for; the program's end is saved after it, and a failed save is told", async () => {
	let finish;
	let syncs = 0;
	const failed = [];
	const client = {
		async call(method) {
			if (method === "process.signal") return ok({ note: "own" });
			if (method !== "mount.sync") return ok({ data: "", exited: true });
			syncs += 1;
			return syncs === 1 ? new Promise((resolve) => (finish = resolve)) : ok({ exitCode: 0 });
		},
		close() {},
	};
	const syncing = syncingClient(client, archilSync(client, (code) => failed.push(code)));
	assert.deepEqual(await syncing.call("process.signal", { id: "p1", signal: "TERM" }), ok({ note: "own" }), "answered while its save still runs");
	assert.equal(syncs, 1, "the save it asks for goes on");
	const ended = syncing.call("process.read", { id: "p1" });
	finish(ok({ exitCode: 1 }));
	assert.equal((await ended).ok, true, "the end's own save, one begun after the end, went through");
	assert.equal(syncs, 2);
	assert.deepEqual(failed, ["refused"], "the save that failed behind the signal is told");
});

test("syncingClient: once the run is stopping, a call that ends a program or sees it ended answers without the sync, one already waiting too; the sync goes on, and a write still waits for it", async () => {
	let finish;
	const held = new Promise((resolve) => {
		finish = resolve;
	});
	let syncs = 0;
	const client = {
		async call(method) {
			if (method !== "mount.sync") return ok(method === "process.read" ? { exited: true } : {});
			syncs += 1;
			return held;
		},
		close() {},
	};
	const stopping = new AbortController();
	const syncing = syncingClient(client, archilSync(client), stopping.signal);
	const answered = [];
	const asked = (name, method) => syncing.call(method, { id: "p1", path: "/workspace/a", data: "" }).then((result) => (answered.push(name), result));
	const before = ["process.wait", "process.read"].map((method) => asked(`${method} before`, method));
	const write = asked("files.write", "files.write");
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(answered, [], "each waits for the sync while the run works");
	stopping.abort();
	assert.ok((await Promise.all(before)).every((result) => result.ok), "each answers its own answer");
	for (const method of ["process.signal", "process.wait", "process.read"]) assert.equal((await asked(method, method)).ok, true);
	assert.ok(!answered.includes("files.write"));
	assert.equal(syncs, 1, "the sync is still the one under way");
	finish(ok({ exitCode: 0 }));
	assert.equal((await write).ok, true);
});

test("archilReadBack: fuse.archil at /workspace with the asked source, under the epoch, exclusive once serve answers; anything else is in words", () => {
	const line = `${MOUNT.disk}:/${MOUNT.folder}[${MOUNT.region}] /workspace fuse.archil rw,nosuid,nodev 0 0`;
	const proc = "proc /proc proc rw,hidepid=invisible 0 0";
	const read = (mounts, { epoch = 3, served = true, recorded = recordedMount({ ...LABELS, ...archilLabels(MOUNT) }) } = {}) => archilReadBack({ mounts: `${proc}\n${mounts}\n`, epoch, served, recorded });
	assert.deepEqual(read(line), computer.readBackOf(MOUNT, 3));
	assert.deepEqual(read(line, { served: false }), { ...computer.readBackOf(MOUNT, 3), exclusive: false });
	assert.deepEqual(read(`${MOUNT.disk}:/${MOUNT.folder} /workspace fuse.archil rw 0 0`), computer.readBackOf(MOUNT, 3), "no region in the source: the recorded one");
	assert.equal(read(""), undefined, "nothing at /workspace");
	assert.match(read("tmpfs /workspace tmpfs rw 0 0").other, /tmpfs/);
	assert.match(archilReadBack({ mounts: `${line}\n`, epoch: undefined, served: true }).other, /no epoch/);
	noToken(read(line), "the read-back");
});

test("archilLabels and recordedMount: the mount's kind, disk, region and the folder's agent as one label, never the token; read back whole with the run's label", () => {
	const labels = archilLabels(MOUNT);
	assert.deepEqual(Object.keys(labels), [MOUNT_LABEL]);
	assert.equal(labels[MOUNT_LABEL], JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, agent: "a1" }));
	noToken(labels, "the label");
	assert.deepEqual(recordedMount({ ...LABELS, ...labels }), { kind: "archil", disk: MOUNT.disk, region: MOUNT.region, folder: MOUNT.folder });
	assert.equal(recordedMount(labels), undefined, "no run label: no folder");
	assert.equal(recordedMount({ ...LABELS, [MOUNT_LABEL]: JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, folder: MOUNT.folder }) }), undefined, "the folder whole is not a label this provider writes");
	assert.equal(recordedMount({ ...LABELS, [MOUNT_LABEL]: JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, agent: "a/1" }) }), undefined, "an agent of no folder's shape");
	assert.equal(recordedMount({}), undefined);
	assert.equal(recordedMount({ ...LABELS, [MOUNT_LABEL]: "{not json" }), undefined);
});

test("archilRelease: a final sync through computerd, then checkin as root; nothing mounted is let go already; a failed sync is said, and checkin still runs", async () => {
	const root = fakeRoot();
	const client = fakeClient();
	assert.deepEqual(await archilRelease({ root, client, timeoutMs: 1000 }), ok(undefined));
	assert.deepEqual(client.methods(), ["mount.sync"]);
	assert.deepEqual(root.calls.map(({ argv }) => argv), [[ARCHIL_HELPER, "checkin"]]);

	const gone = fakeRoot({ checkin: { exitCode: 3, output: "agentrun-archil: nothing is mounted at /workspace" } });
	assert.deepEqual(await archilRelease({ root: gone, client: undefined, timeoutMs: 1000 }), ok(undefined), "no client, nothing held: let go");

	const failing = fakeRoot();
	const result = await archilRelease({ root: failing, client: fakeClient({ syncs: [ok({ exitCode: 1 })] }), timeoutMs: 1000 });
	assert.equal(result.ok, false);
	assert.match(result.error.message, /final sync/);
	assert.deepEqual(failing.verbs(), ["checkin"], "checkin ran anyway");
});

test("helperSha256 is the shipped helper's", () => {
	assert.equal(helperSha256(), HELPER_SHA);
});

// EXPERIMENTAL: an agent's workspace on its workspace's disk, with its shared folders read-only at /ws (`view`).
const PANE_MOUNT = { ...MOUNT, folder: "agents/a1/workspace", view: true, viewToken: VIEW_TOKEN };
const HELD_PANE = { exitCode: 1, output: `mount failed: ${MOUNT.disk}:/${PANE_MOUNT.folder} has an outstanding delegation` };
const isView = (call) => call.argv[0] === "sh" && call.argv[2] === computer.ARCHIL_VIEW;
/** fakeRoot's verbs, with the view script named "view". */
const verbsOf = (root) => root.calls.map((call) => (isView(call) ? "view" : call.argv[0] === ARCHIL_HELPER ? call.argv[1] : "preflight"));
/** A root channel whose view script answers `view` (default exit 0). */
const paneRoot = (answers = {}) => {
	const root = fakeRoot(answers);
	const run = root.run.bind(root);
	root.run = async (argv, options) => {
		if (argv[0] === "sh" && argv[2] === computer.ARCHIL_VIEW) {
			root.calls.push({ argv: [...argv], stdin: options.stdin });
			const answer = answers.view ?? { exitCode: 0, output: "" };
			return "ok" in answer ? answer : ok(answer);
		}
		return run(argv, options);
	};
	return root;
};

test("archilRefusals: an agent's workspace takes view; a run's folder never does; view is true or false", () => {
	assert.deepEqual(archilRefusals({ ...SPEC, mount: PANE_MOUNT }), []);
	const { viewToken: _viewToken, ...noView } = PANE_MOUNT;
	assert.deepEqual(archilRefusals({ ...SPEC, mount: { ...noView, view: false } }), []);
	assert.ok(archilRefusals({ ...SPEC, mount: { ...MOUNT, view: true, viewToken: VIEW_TOKEN } }).some(({ message }) => /mount\.view .*agents\/<agent>\/workspace/.test(message)), "a run folder takes no view");
	assert.deepEqual(computer.checkMount(PANE_MOUNT, ["archil"]), [], "the generic rule takes view");
	assert.ok(computer.checkMount({ ...PANE_MOUNT, view: "yes" }, ["archil"]).some(({ message }) => /mount\.view is true or false/.test(message)));
});

test("the workspace view mounts with a read-only disk user of its own: a view with no viewToken, with the folder's token as its viewToken, or a viewToken with no view, is refused before anything runs", async () => {
	const { viewToken: _viewToken, ...bare } = PANE_MOUNT;
	for (const [mount, words] of [
		[bare, /mount\.viewToken is required with mount\.view/],
		[{ ...PANE_MOUNT, viewToken: TOKEN }, /mount\.viewToken is mount\.token/],
		[{ ...bare, view: false, viewToken: VIEW_TOKEN }, /mount\.viewToken goes only with mount\.view/],
	]) {
		const found = computer.checkMount(mount, ["archil"]);
		assert.ok(found.some(({ message }) => words.test(message)), JSON.stringify(found));
		noToken(found, "a refusal");
	}
	assert.ok(archilRefusals({ ...SPEC, mount: { ...PANE_MOUNT, viewToken: "short" } }).some(({ message }) => /mount\.viewToken is not a disk token/.test(message)));
	noToken(archilLabels(PANE_MOUNT), "the pane's label");
});

test("archilLabels and recordedMount round-trip an agent's workspace with its view; the table reads /ws back only as the finished view of the same disk's shared folders", () => {
	const labels = archilLabels(PANE_MOUNT);
	assert.equal(labels[MOUNT_LABEL], JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, agent: "a1", place: "workspace", view: true }));
	noToken(labels, "the pane's label");
	const recorded = recordedMount({ ...LABELS, ...labels });
	assert.deepEqual(recorded, { kind: "archil", disk: MOUNT.disk, region: MOUNT.region, folder: PANE_MOUNT.folder, view: true });
	assert.equal(archilLabels({ ...PANE_MOUNT, view: false, viewToken: undefined })[MOUNT_LABEL], archilLabels(WORKSPACE_MOUNT)[MOUNT_LABEL], "no view: the label as before");
	for (const view of [false, "true", 1, null]) assert.equal(recordedMount({ ...LABELS, [MOUNT_LABEL]: JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, agent: "a1", place: "workspace", view }) }), undefined, `view ${JSON.stringify(view)} is never written`);
	assert.equal(recordedMount({ ...LABELS, [MOUNT_LABEL]: JSON.stringify({ kind: "archil", disk: MOUNT.disk, region: MOUNT.region, agent: "a1", view: true }) }), undefined, "a view goes with an agent's workspace alone");

	const own = `${MOUNT.disk}:/${PANE_MOUNT.folder}[${MOUNT.region}] /workspace fuse.archil rw,nosuid,nodev 0 0`;
	const client = (source) => `${source} /mnt/agentrun-view/disk fuse.archil rw 0 0`;
	const bound = (source, name, options = "ro,relatime") => `${source} /ws/${name} fuse.archil ${options} 0 0`;
	const root = (options = "ro,relatime") => `agentrun-view /ws tmpfs ${options} 0 0`;
	const viewAt = (source, options) => [client(source), root(), bound(source, "desk", options), bound(source, "repos", options)].join("\n");
	const read = (lines) => archilReadBack({ mounts: `${own}\n${lines}\n`, epoch: 3, served: true, recorded });
	const whole = `${MOUNT.disk}[${MOUNT.region}]`;
	assert.deepEqual(read(viewAt(whole)), computer.readBackOf(PANE_MOUNT, 3), "the view, as the client shows a whole disk");
	assert.deepEqual(read(viewAt(`${MOUNT.disk}:/`)), computer.readBackOf(PANE_MOUNT, 3));
	assert.deepEqual(read(`${client(whole)}\n${root()}`), computer.readBackOf(PANE_MOUNT, 3), "a disk with neither folder yet");
	assert.equal(read(viewAt(MOUNT.disk, "rw,relatime")).view, undefined, "a writable folder is no view");
	assert.equal(read(`${client(whole)}\n${root("rw,relatime")}`).view, undefined, "an unfinished /ws is no view");
	assert.equal(read(viewAt("dsk-0000000000000bad")).view, undefined, "another disk's is no view");
	assert.equal(read(`${viewAt(whole)}\n${bound(whole, "agents")}`).view, undefined, "another folder under /ws is no view");
	assert.equal(read(`${client(whole)}\n${whole} /ws fuse.archil ro,relatime 0 0`).view, undefined, "the whole disk at /ws, an earlier build's view, is no view");
	assert.equal(read("").view, undefined, "nothing at /ws");
	assert.deepEqual(computer.mountDrift(computer.readBackOf(PANE_MOUNT, 3), read("")), [`mount: declared archil ${MOUNT.disk}:/${PANE_MOUNT.folder} in ${MOUNT.region}, exclusive, the shared folders read-only at /ws, epoch 3, read back archil ${MOUNT.disk}:/${PANE_MOUNT.folder} in ${MOUNT.region}, exclusive, epoch 3`]);
});

test("archilMount with view: the helper's mount, then the package's view script as root (the token on its stdin alone, never in an argv or a word), then serve; never a revoke, even after a release of lower epochs", async () => {
	const root = paneRoot();
	assert.deepEqual(await archilMount({ root, mount: PANE_MOUNT, self: { id: "c", name: "c" }, releaseOlder: released([{ id: "old", name: "old" }]), timeoutMs: 1000 }), ok(undefined));
	assert.deepEqual(verbsOf(root), ["preflight", "mount", "view", "serve"]);
	assert.deepEqual(root.calls[2].argv, ["sh", "-c", computer.ARCHIL_VIEW, "sh", MOUNT.disk, MOUNT.region, "/ws", "/mnt/agentrun-view/disk", "/usr/bin/archil"]);
	assert.equal(root.calls[2].stdin, `${VIEW_TOKEN}\n`, "the view's own read-only token, never the folder's");
	assert.equal(root.calls[1].stdin, `${TOKEN}\n`, "the helper's mount: the folder's token");
	for (const call of root.calls) noToken(call.argv, "an argv");
	assert.ok(!computer.ARCHIL_VIEW.includes(TOKEN));
	// The script hands the token to the client in its exec's environment alone, mounts --read-only, and binds its folders read-only.
	assert.match(computer.ARCHIL_VIEW, /ARCHIL_MOUNT_TOKEN=\$token "\$archil" mount --read-only "\$disk" "\$at" --region "\$region"/);
	assert.match(computer.ARCHIL_VIEW, /mount --bind "\$at\/\$name" "\$view\/\$name" && mount -o remount,bind,ro "\$view\/\$name"/);
	assert.doesNotMatch(computer.ARCHIL_VIEW, /mount --bind "\$at" /, "never the whole disk");
	assert.ok(!/echo .*\$token|printf .*\$token/.test(computer.ARCHIL_VIEW), "the token is never printed");
	// No view asked: none mounted.
	const plain = paneRoot();
	await archilMount({ root: plain, mount: WORKSPACE_MOUNT, self: { id: "c", name: "c" }, releaseOlder: released(), timeoutMs: 1000 });
	assert.deepEqual(verbsOf(plain), ["preflight", "mount", "serve"]);
	// A view that fails fails the create in words with no token, even one the computer printed, and serve never runs.
	const refused = paneRoot({ view: { exitCode: 4, output: `agentrun-archil view: the disk is mounted, but it could not be bound read-only at /ws (${TOKEN} ${VIEW_TOKEN})` } });
	const failed = await archilMount({ root: refused, mount: PANE_MOUNT, self: { id: "c", name: "c" }, releaseOlder: released(), timeoutMs: 1000 });
	assert.equal(failed.ok, false);
	assert.match(failed.error.message, /^archil view in the computer failed \(exit 4\): .*read-only at \/ws/);
	noToken(failed, "the view's failure");
	assert.deepEqual(verbsOf(refused), ["preflight", "mount", "view"]);
});

test("the view's own archil client mounts the disk outside every folder computerd walks at its start (isolate.SystemSockets, probe.SocketRoots): a walk of the whole disk there, over the network, held every pane's hello past its timeout once the disk held a big tree", async () => {
  const root = paneRoot();
  assert.deepEqual(await archilMount({ root, mount: PANE_MOUNT, self: { id: "c", name: "c" }, releaseOlder: released(), timeoutMs: 1000 }), ok(undefined));
  const view = root.calls.find(({ argv }) => argv[2] === computer.ARCHIL_VIEW);
  const at = view.argv[7];
  const daemon = (path) => readFileSync(new URL(`../daemon/internal/${path}`, import.meta.url), "utf8");
  const walked = [/const SystemSockets = "([^"]+)"/.exec(daemon("isolate/isolate.go"))[1], ...JSON.parse(`[${/var SocketRoots = \[\]string\{([^}]*)\}/.exec(daemon("probe/sockets.go"))[1]}]`)];
  assert.ok(walked.includes("/run") && walked.includes("/workspace"), `the daemon's walked roots read: ${walked.join(" ")}`);
  const under = walked.filter((folder) => at === folder || at.startsWith(`${folder}/`));
  assert.deepEqual(under, [], `the view client's mountpoint ${at} is under no root computerd walks`);
  assert.notEqual(at, computer.WORKSPACE_VIEW);
});

test("archilMount with view, its folder held: the server's takeover runs with boxGone (no other computer of this provider records the folder), then one more mount; a refused takeover, or none, mounts nothing and forces nothing", async () => {
	let mounts = 0;
	const root = paneRoot({ mount: () => ok(mounts++ === 0 ? HELD_PANE : { exitCode: 0, output: "" }) });
	const asked = [];
	const takeOver = async ({ disk, folder, boxGone }) => {
		asked.push({ disk, folder, gone: await boxGone() });
		return ok(undefined);
	};
	const self = { id: "new", name: "new" };
	const holders = async () => ok([{ ref: self, state: "running" }]);
	assert.deepEqual(await archilMount({ root, mount: PANE_MOUNT, self, releaseOlder: released(), timeoutMs: 1000, takeOver, holders }), ok(undefined));
	assert.deepEqual(asked, [{ disk: MOUNT.disk, folder: PANE_MOUNT.folder, gone: true }], "only this computer records the folder: the holder's box is gone");
	assert.deepEqual(verbsOf(root), ["preflight", "mount", "mount", "view", "serve"], "never a revoke");

	// Another computer recording the folder (a paused box, or a live pane), or a listing that fails: nothing is mounted.
	for (const [what, listed] of [["another box", ok([{ ref: self, state: "running" }, { ref: { id: "paused", name: "paused" }, state: "paused" }])], ["a failed listing", fail("vendor", "list failed")]]) {
		const free = paneRoot({ mount: ok({ exitCode: 0, output: "" }) });
		let asks = 0;
		const kept = await archilMount({ root: free, mount: PANE_MOUNT, self, releaseOlder: released(), timeoutMs: 1000, holders: async () => listed, takeOver: async () => (asks++, ok(undefined)) });
		assert.match(kept.error.message, /^another computer may still be using this terminal's folder, so this one was not started and no file was changed: /, what);
		assert.deepEqual([verbsOf(free), asks], [["preflight"], 0], what);
	}

	const refusing = paneRoot({ mount: HELD_PANE });
	const words = "The folder agents/a1/workspace is checked out by a live client (1 delegation not orphaned): its pane is still running, so it is not taken.";
	const refused = await archilMount({ root: refusing, mount: PANE_MOUNT, self, releaseOlder: released(), timeoutMs: 1000, holders, takeOver: async () => fail("refused", words) });
	assert.deepEqual(refused, fail("refused", `the pane's folder ${PANE_MOUNT.folder} is held, and it was not taken over, so nothing is mounted: ${words}`));
	assert.deepEqual(verbsOf(refusing), ["preflight", "mount"]);

	const none = paneRoot({ mount: HELD_PANE });
	const unhandled = await archilMount({ root: none, mount: PANE_MOUNT, self, releaseOlder: released([{ id: "old", name: "old" }]), timeoutMs: 1000 });
	assert.deepEqual(unhandled, fail("refused", `the pane's folder ${PANE_MOUNT.folder} is held by another client, and nothing here may take it over`));
	assert.deepEqual(verbsOf(none), ["preflight", "mount"], "no takeover given: refused, never forced");

	// A twin of the claim's own epoch holding it: refused before any takeover.
	let tookOver = false;
	const twin = await archilMount({ root: paneRoot({ mount: HELD_PANE }), mount: PANE_MOUNT, self, releaseOlder: async () => ok({ released: [], kept: [self, { id: "twin", name: "twin" }], unproven: [] }), timeoutMs: 1000, holders, takeOver: async () => ((tookOver = true), ok(undefined)) });
	assert.match(twin.error.message, /held, and the run has twin at this claim's same epoch/);
	assert.equal(tookOver, false);
});

test("before a pane's first mount every state is asked for: one being deleted is waited for, one that ended is deleted first and read again, and a refusal names what still stands", async () => {
	const self = { id: "new", name: "new" };
	const other = (state, over) => ({ ref: { id: "m-old", name: "old" }, state, ...(over ? { over } : {}) });
	const ask = async (reads, { deleteHolder, goneWaitMs = 60 } = {}) => {
		let read = 0;
		const deleted = [];
		const root = paneRoot({ mount: ok({ exitCode: 0, output: "" }) });
		const result = await archilMount({
			root, mount: PANE_MOUNT, self, releaseOlder: released(), timeoutMs: 1000, goneWaitMs,
			holders: async () => {
				const now = reads[Math.min(read++, reads.length - 1)];
				return Array.isArray(now) ? ok([{ ref: self, state: "running" }, ...now]) : now;
			},
			...(deleteHolder ? { deleteHolder: async (ref) => (deleted.push(ref.id), deleteHolder()) } : {}),
		});
		return { result, gone: verbsOf(root).includes("mount"), deleted, reads: read };
	};
	const done = async () => ok(undefined);

	for (const state of ["running", "starting", "stopped", "paused"]) {
		const { result, gone, deleted } = await ask([[other(state)]], { deleteHolder: done });
		assert.equal(gone, false, state);
		assert.deepEqual(deleted, [], `${state}: never deleted`);
		assert.match(result.error.message, new RegExp(`; old \\(m-old\\) reads ${state}\\)$`));
	}

	const leaves = await ask([[other("being deleted", "deleting")], []], { deleteHolder: done });
	assert.deepEqual([leaves.gone, leaves.result.ok, leaves.deleted, leaves.reads], [true, true, [], 2]);
	const stays = await ask([[other("being deleted", "deleting")]], { deleteHolder: done });
	assert.deepEqual([stays.gone, stays.deleted], [false, []]);
	assert.match(stays.result.error.message, /old \(m-old\) reads being deleted\)$/);

	const ended = await ask([[other("ended or failed", "ended")], []], { deleteHolder: done });
	assert.deepEqual([ended.gone, ended.result.ok, ended.deleted], [true, true, ["m-old"]], "deleted, asked again, mounted");
	const going = await ask([[other("ended or failed", "ended")], [other("being deleted", "deleting")], []], { deleteHolder: async () => fail("timeout", "still there") });
	assert.deepEqual([going.gone, going.deleted], [true, ["m-old"]], "a delete under way is waited for");
	const kept = await ask([[other("ended or failed", "ended")]], { deleteHolder: async () => fail("vendor", "delete refused") });
	assert.deepEqual([kept.gone, kept.deleted], [false, ["m-old"]], "asked once");
	assert.match(kept.result.error.message, /old \(m-old\) reads ended or failed, and its delete failed: delete refused\)$/);

	// Beside one that may still run, nothing is deleted.
	const beside = await ask([[other("ended or failed", "ended"), { ref: { id: "m-2", name: "two" }, state: "paused" }]], { deleteHolder: done });
	assert.deepEqual([beside.gone, beside.deleted], [false, []]);
	const unread = await ask([fail("vendor", "read failed")], { deleteHolder: done });
	assert.equal(unread.gone, false);
	assert.match(unread.result.error.message, /could not be read: read failed\)$/);
});

test("two panes that start at the same moment and each see the other: exactly one mounts the folder, whichever looks first, never both and never none", async () => {
	for (const first of ["older", "younger", "both"]) {
		// The provider's own listing: both there from the start, and a refused create deletes its computer.
		const there = new Map([["m-1", 1], ["m-2", 2]]);
		const start = async (id, before) => {
			await before;
			const root = paneRoot({ mount: ok({ exitCode: 0, output: "" }) });
			const result = await archilMount({
				root, mount: PANE_MOUNT, self: { id, name: id }, releaseOlder: released(), timeoutMs: 1000, goneWaitMs: 8_000,
				holders: async () => ok([...there].map(([other, at]) => ({ ref: { id: other, name: other }, state: "running", ...(at > there.get(id) ? { younger: true } : {}) }))),
			});
			if (!result.ok) there.delete(id);
			return { id, mounted: verbsOf(root).includes("mount"), result };
		};
		const soon = () => new Promise((next) => setTimeout(next, 50));
		const ends = await Promise.all([start("m-1", first === "younger" ? soon() : undefined), start("m-2", first === "older" ? soon() : undefined)]);
		assert.deepEqual(ends.map(({ id, mounted, result }) => [id, mounted, result.ok]), [["m-1", true, true], ["m-2", false, false]], first);
		assert.match(ends[1].result.error.message, /no file was changed/);
	}
	// A younger one that stays (it never saw this one): refused after the wait, so never both.
	const root = paneRoot({ mount: ok({ exitCode: 0, output: "" }) });
	const stays = await archilMount({ root, mount: PANE_MOUNT, self: { id: "m-1", name: "m-1" }, releaseOlder: released(), timeoutMs: 1000, goneWaitMs: 60, holders: async () => ok([{ ref: { id: "m-2", name: "two" }, state: "running", younger: true }]) });
	assert.equal(stays.ok, false);
	assert.ok(!verbsOf(root).includes("mount"));
});

test("syncingClient: with a file of the folder not saved, a program's answer stays its own with one note; a write fails only at that file, or, where a link hides which file it wrote, in the sync that refused one", async () => {
	const words = "big is not saved; files deleted since are kept in the saved copy until it is";
	const saying = (more = {}) => async () => ({ ok: false, error: { code: "refused", message: words, unsaved: { paths: ["big", "d/x"], ...more } } });
	const client = () => fakeClient({ answer: (method) => ok(method === "process.read" ? { data: "", exited: true } : method === "process.signal" ? { note: "own" } : method === "exec.run" ? { exitCode: 3, stdout: "b3V0", stderr: "" } : {}) });
	for (const more of [{}, { found: true }]) {
		const syncing = syncingClient(client(), saying(more));
		assert.deepEqual(await syncing.call("exec.run", { argv: ["x"], timeoutMs: 1 }), ok({ exitCode: 3, stdout: "b3V0", stderr: "", note: words }));
		assert.deepEqual(await syncing.call("process.signal", { id: "p", signal: "TERM" }), ok({ note: "own" }), "a signal says nothing of the save");
		for (const [method, params] of [["process.start", { argv: ["x"] }], ["process.write", { id: "p" }], ["process.wait", { id: "p" }], ["process.read", { id: "p" }]]) assert.equal((await syncing.call(method, params)).value.note, words, method);
		for (const path of ["/workspace/big", "/workspace/d/../big", "/workspace//big"]) {
			const wrote = await syncing.call("files.write", { path, data: "" });
			assert.equal(wrote.ok, false, path);
			assert.equal(wrote.error.message, `files.write ran, but the run's folder could not be made durable: ${words}`);
		}
		assert.equal((await syncing.call("files.move", { from: "/workspace/t", to: "/workspace/d" })).ok, false, "a folder moved that holds it");
		assert.equal((await syncing.call("files.write", { path: "/workspace/bigger", data: "" })).ok, true, "another path landed");
		assert.equal((await syncing.call("files.move", { from: "/workspace/big", to: "/workspace/other" })).ok, true);
	}
	// Which file a path outside the folder, one in a folder with links, or a pushed archive wrote can't be told.
	for (const [more, path] of [[{ links: true }, "/workspace/other"], [{}, "/tmp/other"]]) {
		assert.equal((await syncingClient(client(), saying({ ...more, found: true })).call("files.write", { path, data: "" })).ok, false, path);
		assert.equal((await syncingClient(client(), saying(more)).call("files.write", { path, data: "" })).ok, true, path);
	}
	assert.equal((await syncingClient(client(), saying({ found: true })).call("tar.push.end", { id: "t" })).ok, false);
	assert.equal((await syncingClient(client(), saying()).call("tar.push.end", { id: "t" })).ok, true);
});

test("syncingClient: a failed save keeps a command call's own answer only for a caller that asked (keepAnswer)", async () => {
	const commands = [
		["exec.run", { argv: ["true"], timeoutMs: 1000 }, { exitCode: 1, stdout: "b3V0", stderr: "", timedOut: false, truncated: false }],
		["process.start", { argv: ["true"] }, { id: "p1", pid: 7 }],
		["process.read", { id: "p1", stream: "stdout", offset: 0 }, { data: "b3V0", nextOffset: 3, dropped: 0, exited: true, size: 3 }],
		["process.wait", { id: "p1", timeoutMs: 0 }, { running: false, exitCode: 0, signal: null }],
	];
	for (const [method, params, value] of commands) {
		const call = (options) => archilSyncing(fakeClient({ syncs: [ok({ exitCode: 1 })], answer: () => ok(value) })).call(method, params, options);
		const words = `${method} ran, but the run's folder could not be made durable: archil sync exited 1`;
		assert.deepEqual(await call(), { ok: false, error: { code: "refused", message: words } }, `${method}: not asked, the error alone`);
		const kept = await call({ keepAnswer: true });
		assert.deepEqual(kept, { ok: false, error: { code: "refused", message: words, unlanded: ["archil sync exited 1"], answer: value } }, method);
		// Printed, as a log or a crash report prints it, the error shows none of the answer it holds.
		for (const customInspect of [true, false]) assert.match(inspect(kept, { customInspect }), /answer: \[Getter\]/, method);
		const saved = await archilSyncing(fakeClient({ answer: () => ok(value) })).call(method, params, { keepAnswer: true });
		assert.deepEqual(saved, ok(value), `${method}: a good save answers as ever`);
	}
	// A call that failed on its own answers its own error, and nothing is kept of it.
	const failed = await archilSyncing(fakeClient({ syncs: [ok({ exitCode: 1 })], answer: () => fail("invalid", "no such program") })).call("process.start", { argv: ["x"] }, { keepAnswer: true });
	assert.deepEqual(failed, fail("invalid", "no such program"));
	// A caller that stopped waiting is told that, with nothing of a save that had not answered.
	const gone = new AbortController();
	gone.abort();
	const stopped = await archilSyncing(fakeClient({ answer: () => ok({ exitCode: 0 }) })).call("exec.run", { argv: ["true"], timeoutMs: 1000 }, { keepAnswer: true, signal: gone.signal });
	assert.deepEqual([stopped.ok, stopped.error.code, "answer" in stopped.error], [false, "aborted", false]);
	// A file left unsaved is a note beside the answer, as ever.
	const noting = syncingClient(fakeClient({ answer: () => ok({ exitCode: 0 }) }), async () => ({ ok: false, error: { code: "refused", message: "big.bin was not saved", unsaved: { paths: ["big.bin"] } } }));
	assert.deepEqual(await noting.call("exec.run", { argv: ["true"], timeoutMs: 1000 }, { keepAnswer: true }), ok({ exitCode: 0, note: "big.bin was not saved" }));
});

test("syncingClient: once saveFailed fires, a call makes no save and one waiting for a save waits no more: each answers as the computer did", async () => {
	const answer = ok({ running: false, exitCode: 3, signal: null });
	const failed = new AbortController();
	failed.abort();
	const client = fakeClient({ answer: () => answer });
	assert.deepEqual(await archilSyncing(client).call("process.wait", { id: "p1", timeoutMs: 0 }, { saveFailed: failed.signal }), answer);
	assert.deepEqual(client.methods(), ["process.wait"]);
	// Waiting for a save that never answers.
	const later = new AbortController();
	const stuck = syncingClient(fakeClient({ answer: () => answer }), () => new Promise(() => {}));
	const waiting = stuck.call("process.wait", { id: "p1", timeoutMs: 0 }, { saveFailed: later.signal });
	let settled = false;
	void waiting.then(() => (settled = true));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(settled, false);
	later.abort();
	assert.deepEqual(await waiting, answer);
});

const { folder: _folder, ...base } = MOUNT;
const shared = { ...base, shared: true, cwd: "agents/a1", hidden: [".private"], readOnly: ["desk"] };

test("a shared disk needs its agent cwd, distinct top-level names and claim labels, never a folder or view", () => {
	assert.deepEqual(archilRefusals({ ...SPEC, mount: shared }), []);
	assert.deepEqual(computer.checkMount(shared, ["archil"]), []);
	for (const change of [{ cwd: undefined }, { cwd: "agents/.." }, { cwd: "agents/a/b" }, { folder: MOUNT.folder },
		{ view: false }, { viewToken: TOKEN }, { hidden: ["../x"] }, { hidden: [".."] }, { hidden: ["repos"] },
		{ readOnly: ["agents"] }, { readOnly: [".private"] }, { readOnly: "x" }]) {
		const mount = { ...shared, ...change };
		const refused = archilRefusals({ ...SPEC, mount });
		assert.ok(refused.length);
		assert.ok(computer.checkMount(mount, ["archil"]).length);
		noToken(refused, "refusal");
	}
	assert.deepEqual(archilRefusals({ ...SPEC, mount: shared, labels: {} }).map(r => r.field), ["labels", "labels"]);
});

test("whole disk and folder labels and mount tables cannot stand in for each other", () => {
	const labels = { ...LABELS, ...archilLabels(shared) };
	const { token, ...source } = shared;
	noToken(labels, "labels");
	assert.deepEqual(recordedMount(labels), source);
	for (const extra of [{ agent: "a1" }, { folder: MOUNT.folder }, { cwd: "../x" }, { hidden: [".."] }, { token }, { view: true }]) {
		assert.equal(recordedMount({ ...labels, [MOUNT_LABEL]: JSON.stringify({ ...source, ...extra }) }), undefined);
	}
	const want = { ...source, epoch: 3, exclusive: false };
	assert.deepEqual(computer.readBackOf(shared, 3), want);
	const table = [`${base.disk}[${base.region}] /workspace fuse.archil rw,nosuid,nodev`,
		...["repos", "desk"].map(n => `${base.disk} /workspace/${n} fuse.archil ro,nosuid,nodev`),
		"agentrun-hidden /workspace/.private tmpfs ro,nosuid,nodev,mode=700"].join("\n");
	const read = (mounts, recorded = source) => archilReadBack({ mounts, epoch: 3, served: true, recorded });
	assert.deepEqual(read(table), want);
	for (const bad of [table.replace("repos", "else"), table.replace("ro,", "rw,"), table.replace("nodev", "dev"), table.replace("private", "visible"), table.replace(base.disk, "another"), table + "\n" + table]) {
		assert.ok(computer.mountDrift(want, read(bad)).length);
	}
	const exclusive = computer.readBackOf(MOUNT, 3);
	assert.ok(computer.mountDrift(exclusive, read(table, exclusive)).length);
	assert.ok(computer.mountDrift(want, read(`${base.disk}:/${MOUNT.folder} /workspace fuse.archil rw`)).length);
});

test("a disk's agent folder mounted alone is its own mount: labelled, read at its own path, never taken for the whole disk", async () => {
	const { token: _token, hidden: _hidden, readOnly: _readOnly, ...source } = shared;
	const alone = { ...source, token: TOKEN, alone: true };
	assert.deepEqual(computer.checkMount(alone, ["archil"]), []);
	for (const change of [{ hidden: ["server"] }, { readOnly: ["desk"] }, { alone: false }]) assert.ok(computer.checkMount({ ...alone, ...change }, ["archil"]).length);
	const labels = { ...LABELS, ...archilLabels(alone) };
	noToken(labels, "labels");
	const recorded = { ...source, alone: true };
	assert.deepEqual(recordedMount(labels), recorded);
	const want = { ...recorded, epoch: 3, exclusive: false };
	assert.deepEqual(computer.readBackOf(alone, 3), want);
	const row = `${base.disk}:/agents/a1[${base.region}] /workspace/agents/a1 fuse.archil rw,nosuid,nodev`;
	const read = (mounts, as = recorded) => archilReadBack({ mounts, epoch: 3, served: true, recorded: as });
	assert.deepEqual(read(row), want);
	assert.equal(read("proc /proc proc rw"), undefined);
	const whole = `${base.disk} /workspace fuse.archil rw,nosuid,nodev\n${base.disk} /workspace/repos fuse.archil ro,nosuid,nodev`;
	for (const bad of [row.replace("agents/a1[", "agents/a2["), `${row}\n${whole}`, row.replace("nodev", "dev")]) assert.ok(computer.mountDrift(want, read(bad)).length, bad);
	assert.ok(computer.mountDrift(want, read(whole, source)).length);
	const root = fakeRoot({});
	assert.equal((await archilMount({ root, mount: alone, self: { id: "one" }, timeoutMs: 1000, releaseOlder: () => assert.fail("no takeover") })).ok, true);
	assert.deepEqual(root.calls[1].argv, [ARCHIL_HELPER, "share", base.disk, base.region, source.cwd, "alone"]);
});

test("share goes directly to serve without takeover or force, even on a held error", async () => {
	for (const exitCode of [0, 4]) {
		const root = fakeRoot({ share: { exitCode, output: "held by another client " + TOKEN } });
		const answer = await archilMount({ root, mount: shared, self: { id: "one" }, timeoutMs: 1000,
			releaseOlder: () => assert.fail("no takeover"), egress: archilEgressOf("192.0.2.40:18100:42050") });
		assert.equal(answer.ok, exitCode === 0);
		assert.deepEqual(root.verbs(), exitCode ? ["preflight", "share"] : ["preflight", "share", "serve"]);
		assert.deepEqual(root.calls[1].argv, [ARCHIL_HELPER, "share", base.disk, base.region, shared.cwd, "readOnly=desk", "hidden=.private", "egress=192.0.2.40:18100:42050"]);
		assert.equal(root.calls[1].stdin, TOKEN + "\n");
		noToken(answer, "share result");
	}
});

test("a conflicting create in flight reports a different Archil mount without either credential", async () => {
	const { specDiffer } = await import("../dist/create-requests.js");
	for (const mount of [MOUNT, shared]) {
		const diff = specDiffer({ ...SPEC, mount }, { ...SPEC, mount: { ...mount, token: VIEW_TOKEN } });
		assert.match(diff.join(" "), /mount/);
		noToken(diff, "in-flight mismatch");
	}
});

test("a failed shared serve lets go, and invalid shared specs run no preflight", async () => {
	const root = fakeRoot({ serve: { exitCode: 4, output: "failed" } });
	const attempt = mount => archilMount({ mount, root, timeoutMs: 1000, releaseOlder: () => assert.fail() });
	for (const mount of [{ ...shared, cwd: undefined }, { ...shared, folder: MOUNT.folder }]) {
		assert.equal((await attempt(mount)).ok, false);
		assert.deepEqual(root.calls, []);
	}
	assert.equal((await attempt(shared)).ok, false);
	assert.deepEqual(root.verbs(), ["preflight", "share", "serve", "checkin"]);
});

test("a lost disk supersedes nonzero exit and sync errors, a failed read keeps its own code", async () => {
	const { sharedCommands } = await import("../dist/mount-archil.js");
	const lines = [`${base.disk} /workspace fuse.archil rw,nodev,nosuid`, `${base.disk} /workspace/repos fuse.archil ro,nodev,nosuid`].join("\n");
	for (const command of [ok({ exitCode: 7 }), fail("refused", "sync failed")]) {
		let before = true;
		const client = sharedCommands({ async call(method) {
			if (method === "files.read") return ok({ data: Buffer.from(before ? lines : "").toString("base64"), eof: true });
			before = false;
			return command;
		} }, { ...base, shared: true, cwd: "agents/a1" });
		const result = await client.call("exec.run", { argv: ["false"] });
		assert.match(result.error.message, /may be missing/);
	}
	const client = sharedCommands({ call: async () => fail("timeout", "cannot read") }, shared);
	assert.equal((await client.call("exec.run", { argv: ["false"] })).error.code, "timeout");
});

async function checkedClient() {
	const { sharedCommands } = await import("../dist/mount-archil.js");
	const lines = [base.disk + " /workspace fuse.archil rw,nodev,nosuid", base.disk + " /workspace/repos fuse.archil ro,nodev,nosuid"].join("\n");
	const box = { looks: 0, mounted: true, answer: ok({}) };
	box.client = sharedCommands({ async call(method, params) {
		if (method !== "files.read" || params.path !== "/proc/self/mounts") return box.answer;
		box.looks++;
		return ok({ data: Buffer.from(box.mounted ? lines : "").toString("base64"), eof: true });
	} }, { ...base, shared: true, cwd: "agents/a1" });
	return box;
}

for (const method of ["files.read", "files.write", "files.list"]) {
	test(method + " checks a shared disk exactly once on failure and never on success", async () => {
		const box = await checkedClient();
		const call = () => box.client.call(method, { path: "/workspace/agents/a1/file" });
		assert.equal(await call(), box.answer);
		assert.equal(box.looks, 0);
		box.answer = fail("not_found", "no file");
		assert.equal(await call(), box.answer);
		box.mounted = false;
		const lost = await call();
		assert.equal(lost.error.code, "stale");
		assert.match(lost.error.message, /disk is not mounted/);
		assert.equal(box.looks, 2);
	});
}

test("a long process checks its shared disk at start and on end or error, never on intermediate reads or waits", async () => {
	const box = await checkedClient();
	const call = method => box.client.call(method, { id: "p1" });
	await call("process.start");
	assert.equal(box.looks, 1);
	box.answer = ok({ exited: false, running: true });
	for (let i = 0; i < 100; i++) await call("process.read");
	await call("process.wait");
	assert.equal(box.looks, 1);
	box.answer = ok({ exited: true, running: false });
	await call("process.read");
	assert.equal(box.looks, 2);
	await call("process.wait");
	assert.equal(box.looks, 3);
	box.answer = fail("timeout", "no answer");
	assert.equal(await call("process.read"), box.answer);
	assert.equal(box.looks, 4);
	box.mounted = false;
	assert.match((await call("process.read")).error.message, /may be missing/);
	assert.equal(box.looks, 5);
});

test("shared lifecycle release delegates the final sync to the helper after programs end", async () => {
	const root = fakeRoot();
	const client = { call: () => assert.fail("nothing syncs before the programs end") };
	assert.deepEqual(await archilRelease({ root, client, shared: true, timeoutMs: 1000 }), ok(undefined));
	assert.deepEqual(root.calls.map(c => c.argv), [[ARCHIL_HELPER, "checkin", "end"]]);
});

test("explicit remount reports ended background programs once, with no helper output forwarded", async () => {
	const SELF = { id: "c", name: "c" };
	const root = fakeRoot({ share: { exitCode: 0, output: "Background programs were ended.\n" + TOKEN } });
	const notes = [];
	const result = await archilMount({ root, mount: shared, self: SELF, remount: true, onNote: note => notes.push(note), timeoutMs: 1000 });
	assert.equal(result.ok, true);
	assert.equal(root.calls[1].argv.at(-1), "restart");
	assert.deepEqual(notes, [{ computer: SELF.name, note: "Background programs were ended." }]);
});

test("on a host that can sleep, a sleep that ended programs before sync failed reports the note once and the sync error separately", async () => {
	const root = fakeRoot({ checkin: { exitCode: 4, output: "Background programs were ended.\nshared disk sync failed" } });
	const notes = [];
	const result = await archilRelease({ root, shared: true, timeoutMs: 1000, onNote: note => notes.push(note) });
	assert.deepEqual(notes, ["Background programs were ended."]);
	assert.match(result.error.message, /shared disk sync failed/);
	assert.doesNotMatch(result.error.message, /Background programs/);
});

test("a shared disk reads back from its table even when sync failed", () => {
	const { token, ...recorded } = { ...base, shared: true, cwd: "agents/a1" };
	const mounts = [base.disk + " /workspace fuse.archil rw,nodev,nosuid", base.disk + " /workspace/repos fuse.archil ro,nodev,nosuid"].join("\n");
	assert.deepEqual(archilReadBack({ mounts, recorded, served: false, epoch: 3 }), { ...recorded, epoch: 3, exclusive: false });
});

for (const stage of ["before", "cancel before", "after", "after abort", "after timeout", "file failure"]) {
	test(`a hung shared mount read is bounded (${stage})`, async t => {
		const { sharedCommands } = await import("../dist/mount-archil.js");
		const stop = new AbortController();
		const after = stage.startsWith("after");
		const file = stage === "file failure";
		let calls = 0;
		let readSignal;
		const client = sharedCommands({ async call(method, params, options) {
			if (method !== "files.read") {
				calls++;
				if (file) return fail("not_found", "no file");
				if (stage === "after abort" || stage === "after timeout") {
					stop.abort();
					return fail(stage === "after abort" ? "aborted" : "timeout", "stopped");
				}
				return ok({ exitCode: 0 });
			}
			if (after && !calls) {
				const lines = [base.disk + " /workspace fuse.archil rw,nodev,nosuid", base.disk + " /workspace/repos fuse.archil ro,nodev,nosuid"];
				return ok({ data: Buffer.from(lines.join("\n")).toString("base64"), eof: true });
			}
			readSignal = options?.signal;
			if (readSignal?.aborted) return fail("aborted", "the read began cancelled");
			if (stage === "cancel before") queueMicrotask(() => stop.abort());
			return new Promise(() => {});
		} }, { ...base, shared: true, cwd: "agents/a1" }, 25);
		let timer;
		const hung = new Promise(resolve => { timer = setTimeout(() => resolve(fail("refused", "the mount read never ended")), 500); });
		t.after(() => clearTimeout(timer));
		const call = file ? client.call("files.list", { path: "/workspace" }, { signal: stop.signal }) : client.call("exec.run", { argv: ["pwd"] }, { signal: stop.signal });
		const { error } = await Promise.race([call, hung]);
		assert.equal(calls, after || file ? 1 : 0);
		assert.match(error.message, after ? /not known.*may be missing/i : file ? /not known/i : /command did not start/i);
		assert.doesNotMatch(error.message, /not mounted|no longer mounted/i);
		assert.equal(error.code, stage === "cancel before" ? "aborted" : "timeout");
		assert.equal(readSignal.aborted, true);
	});
}

test("a refused exclusive save offers a read of the mount, and a successful save resets the evidence", async () => {
	const root = "rootfs / rootfs rw 0 0\n";
	const mounted = root + "disk:/work /workspace fuse.archil rw 0 0\n";
	for (const [table, eof, error, missing] of [
		[root, true, undefined, true],
		[mounted, true, "lstat /workspace: transport endpoint is not connected", true],
		[mounted, true, "device or resource busy", false],
		[mounted, true, undefined, false],
		[root, false, undefined, false],
		["", true, undefined, false],
	]) {
		let exitCode = 1;
		const calls = [];
		const client = { async call(method, params) {
			calls.push([method, params.path]);
			if (method === "mount.sync") return ok({ exitCode });
			if (method === "files.read") return ok({ data: Buffer.from(table).toString("base64"), eof });
			return error ? fail("invalid", error) : ok({ type: "dir" });
		} };
		const answers = [];
		const save = archilSync(client, undefined, async look => answers.push(look ? await look(AbortSignal.timeout(500)) : "reset"));
		assert.equal((await save()).error.code, "refused");
		exitCode = 0;
		assert.equal((await save()).ok, true);
		assert.deepEqual(answers, [missing, "reset"]);
		assert.deepEqual(calls[1], ["files.read", "/proc/self/mounts"]);
		if (table === mounted) assert.deepEqual(calls[2], ["files.stat", "/workspace"]);
	}
});

test("a missing sync socket offers the same mount check and preserves not_found", async () => {
	const calls = [];
	const client = { async call(method) {
		calls.push(method);
		if (method === "mount.sync") return fail("not_found", "no Archil sync server answers");
		if (method === "files.read") return ok({ data: Buffer.from("rootfs / rootfs rw 0 0\n").toString("base64"), eof: true });
		return ok({ type: "dir" });
	} };
	const told = [], checks = [];
	const save = archilSync(client, code => told.push(code), async look => checks.push(await look(AbortSignal.timeout(500))));
	assert.equal((await save()).error.code, "not_found");
	assert.deepEqual(told, ["not_found"]);
	assert.deepEqual(checks, [true]);
	assert.deepEqual(calls, ["mount.sync", "files.read", "files.stat"]);
});
