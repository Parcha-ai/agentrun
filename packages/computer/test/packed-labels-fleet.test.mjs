// A packed host's machines as another server, or this one after a restart, reads them: only from their stored tags. A
// machine packed plain ("p", as every server before the dictionary stored it) and one packed against the dictionary ("d")
// side by side on a host with Modal's shape (10 tags, a byte cap, labels that may also be stored as given), each listed,
// converged on by a second create of its request, and swept past its deadline by a fresh provider; a foreign machine and
// one whose agentrun-0 is no packed map are never read as ours. Then two hostile shapes the codec must refuse: a JSON
// bomb past the 1 MiB it inflates, and a map spliced from two machines' parts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { deflateRawSync } from "node:zlib";
import { HostedProvider } from "../dist/hosted/provider.js";
import { packLabels, unpackLabels } from "../dist/hosted/values.js";
import { sweep } from "../dist/index.js";
import { fakeHost } from "./fake-host.mjs";

const dir = mkdtempSync(join(tmpdir(), "packed-fleet-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 300, listedStableMs: 0, mountMs: 2_000 };
const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
const RUN_A = "11111111-1111-4111-8111-111111111111";
const RUN_B = "22222222-2222-4222-8222-222222222222";
const labelsOf = (run) => ({ "agentrun.run": run, "agentrun.epoch": "1", "agentrun.run.server": "467664d1adce", "agentrun.run.start": "1797552000000", team: "fleet" });
const bytesOf = (labels) => Object.entries(labels).reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0);
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};

/** A packed host over the fake whose create refuses labels past `room`, as Modal's does. */
function packedHost(fake, room) {
	return {
		...fake.host,
		facts: { ...fake.host.facts, lifetime: "janitor", labels: room },
		requests: [],
		async create(req, ctx) {
			this.requests.push(req);
			if (Object.keys(req.labels).length > room.count || bytesOf(req.labels) > room.bytes) throw new Error(`400: tags past ${room.count} and ${room.bytes} bytes`);
			return fake.host.create(req, ctx);
		},
	};
}

// What a server before the dictionary stored for run A's request "req-a", packed by main's packer: frozen, so the reader is
// held to those bytes rather than to whatever this packer writes plain. Its deadlines are fixed in 2030.
const FROZEN_P_MAP = { "agentrun.run": RUN_A, "agentrun.epoch": "1", "agentrun.run.server": "467664d1adce", "agentrun.run.start": "1797552000000", team: "fleet", "agentrun.computer": "1", "agentrun.computer.name": "computer-6dc4b0f065ca", "agentrun.computer.deadline": "2030-01-01T00:10:00.000Z", "agentrun.computer.image": "img", "agentrun.computer.max-deadline": "2030-01-02T00:00:00.000Z" };
const FROZEN_P = {
	agentrun: "computer-6dc4b0f065ca",
	"agentrun-0": "pbYzRCoMwDEX_Jc9WUqd163fsaW9ZG51g6-jqGIz9-6hMFNYLCdybnPsG6tnHMPsyzB40yJ_Esuq0jqtdBcVG8X0yt8TtwzQPDk8OoKFWrVK1lWQN_z1FCjHR7altmgoXQQGRyYGGbmSOe8ZM7j7HpVbm8tKTY9CweqGsqa_YoWoMZQHLZMfBJ6jCAwqUAuUZUUvUiCUiXrLc4KhP0OD67N3RS-S6q9SNW_fnCwp",
};
const withoutDeadlines = ({ "agentrun.computer.deadline": _, "agentrun.computer.max-deadline": __, ...rest }) => rest;

test("a plain machine an old server stored and a dictionary machine side by side are each listed, converged on and swept by a fresh provider; a foreign machine and a broken packed one never are", async (t) => {
	// The clock starts at the frozen deadlines' day for the whole row: a create's convergence and the janitor both read
	// deadlines against it, so the row never depends on the real date. It runs at real speed from there, so a wait the
	// provider measures with Date.now() still runs out and fails the row rather than hanging it.
	t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2030-01-01T00:00:00.000Z") });
	let last = performance.now();
	const ticking = setInterval(() => {
		const at = performance.now();
		t.mock.timers.tick(at - last);
		last = at;
	}, 5);
	t.after(() => clearInterval(ticking));
	const fake = fakeHost();
	const roomy = { count: 10, bytes: 1 << 20, packed: { unpacked: true } };
	const maker = new HostedProvider(packedHost(fake, roomy), { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const refA = made(await maker.create({ ...SPEC, labels: labelsOf(RUN_A) }, { requestId: "req-a" }));
	const refB = made(await maker.create({ ...SPEC, labels: labelsOf(RUN_B) }, { requestId: "req-b" }));
	const machineA = fake.live().find((machine) => machine.id === refA.id);
	const machineB = fake.live().find((machine) => machine.id === refB.id);
	// A is the machine the frozen tags describe, but for its deadlines: give it those tags.
	assert.deepEqual(withoutDeadlines(unpackLabels(machineA.labels)), withoutDeadlines(FROZEN_P_MAP));
	assert.deepEqual(unpackLabels(FROZEN_P), FROZEN_P_MAP, "the frozen plain tags read back");
	machineA.labels = FROZEN_P;
	// B gets the same fixed deadlines, so a sweep's time decides both. Then a byte cap between B's dictionary size and its
	// plain size: plain doesn't fit it, the dictionary does.
	const mapB = { ...unpackLabels(machineB.labels), "agentrun.computer.deadline": FROZEN_P_MAP["agentrun.computer.deadline"], "agentrun.computer.max-deadline": FROZEN_P_MAP["agentrun.computer.max-deadline"] };
	const plain = bytesOf(packLabels(mapB, refB.name).labels);
	const dictionary = bytesOf(packLabels(mapB, refB.name, { count: 10, bytes: plain - 1, packed: {} }).labels);
	assert.ok(dictionary < plain, `${dictionary} < ${plain}`);
	const room = { count: 10, bytes: Math.floor((plain + dictionary) / 2), packed: { unpacked: true } };
	machineB.labels = packLabels(mapB, refB.name, room).labels;
	assert.equal(machineB.labels["agentrun-0"][0], "d");
	const foreign = fake.add({ labels: { other: "x" } });
	const broken = fake.add({ labels: { agentrun: refB.name, "agentrun-0": "dAAAAd" } });

	const host = packedHost(fake, room);
	const fresh = new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const listed = Object.fromEntries(made(await fresh.list({})).map((info) => [info.ref.id, info]));
	assert.equal(listed[foreign.id], undefined, "a foreign machine is never ours");
	assert.equal(listed[broken.id], undefined, "nor one whose packed map does not read");
	assert.equal(listed[refA.id]?.labels["agentrun.run"], RUN_A, "the plain machine reads back its run");
	assert.equal(listed[refB.id]?.labels["agentrun.run"], RUN_B, "the dictionary machine reads back its run");
	assert.deepEqual(made(await fresh.list({ "agentrun.run": RUN_A })).map((info) => info.ref.id), [refA.id]);
	assert.deepEqual(made(await fresh.list({ "agentrun.run": RUN_B })).map((info) => info.ref.id), [refB.id]);

	// A second create of each request finds its machine: no other create reaches the host.
	assert.equal(made(await fresh.create({ ...SPEC, labels: labelsOf(RUN_A) }, { requestId: "req-a" })).id, refA.id);
	assert.equal(made(await fresh.create({ ...SPEC, labels: labelsOf(RUN_B) }, { requestId: "req-b" })).id, refB.id);
	assert.equal(host.requests.length, 0, "no create reached the host");

	// Swept only past their deadlines, and then both; the foreign and the broken machine never. Both sweeps are given their
	// time (a deadline past now and its cap reads as unreadable and is swept, failing closed), and neither filters by a
	// label: the foreign and the broken machine are left because the provider never reads them as its own.
	const before = new Date("2030-01-01T00:00:00.000Z");
	const past = new Date("2030-01-01T01:00:00.000Z");
	assert.deepEqual(made(await sweep(fresh, { now: before })).deleted, [], "nothing before a deadline");
	made(await sweep(new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }), { now: past }));
	const live = new Set(fake.live().map((machine) => machine.id));
	assert.equal(live.has(refA.id), false, "the plain machine is swept past its deadline");
	assert.equal(live.has(refB.id), false, "the dictionary machine is swept past its deadline");
	assert.equal(live.has(foreign.id), true, "the foreign machine is left");
	assert.equal(live.has(broken.id), true, "the broken packed machine is left");
});

test("a JSON bomb is no packed map: a few KB that inflate past the 1 MiB a packed map holds read as undefined in either form, never inflated whole", () => {
	const stored = (wrap, payload) => ({ agentrun: "computer-000000000000", "agentrun-0": `${wrap}${payload.toString("base64url")}${wrap}` });
	for (const wrap of ["p", "d"]) {
		assert.equal(unpackLabels(stored(wrap, deflateRawSync(Buffer.alloc(4 << 20)))), undefined, `${wrap}: 4 MiB of zeros`);
		assert.equal(unpackLabels(stored(wrap, deflateRawSync(Buffer.from(`{"a":"${"x".repeat(4 << 20)}"}`)))), undefined, `${wrap}: valid JSON past the bound`);
	}
});

test("a map spliced from two machines' parts never reads as the other machine's: its name label is not its owner, and mixed parts read as undefined or as neither machine's map", () => {
	// The two maps differ at both ends, so each machine's every part is its own.
	const mapOf = (run, last) => ({ "agentrun.run": run, "agentrun.computer": "1", "agentrun.computer.name": "computer-0123456789ab", "agentrun.computer.network": `allow:${"pypi.org,".repeat(30)}${last}` });
	const a = mapOf(RUN_A, "a.example.org");
	const b = mapOf(RUN_B, "b.example.net");
	// The fewest labels the map still packs into: the dictionary's parts, fewer than plain's.
	const plainParts = Object.keys(packLabels(a, "computer-aaaaaaaaaaaa", { packed: { valueBytes: 40 } }).labels).length;
	const room = { count: plainParts - 1, packed: { valueBytes: 40 } };
	const packedA = packLabels(a, "computer-aaaaaaaaaaaa", room).labels;
	const packedB = packLabels(b, "computer-bbbbbbbbbbbb", room).labels;
	assert.equal(packedA["agentrun-0"][0], "d");
	const parts = Object.keys(packedA).filter((key) => key !== "agentrun");
	assert.ok(parts.length > 1 && parts.every((key) => packedA[key] !== packedB[key]), "every part differs");
	assert.deepEqual(unpackLabels({ ...packedA, agentrun: packedB.agentrun }), a, "B's name on A's parts still reads A's map");
	assert.deepEqual(unpackLabels({ ...packedB, agentrun: packedA.agentrun }), b, "and A's name on B's parts B's");
	// Each part from the other machine in turn: undefined, or a map that is neither whole map and whose run is the one the
	// part carrying it stored (the first part holds agentrun.run), never a third.
	for (const key of parts) {
		for (const [mine, theirs] of [[packedA, packedB], [packedB, packedA]]) {
			const spliced = unpackLabels({ ...mine, [key]: theirs[key] });
			if (spliced === undefined) continue;
			const carrier = key === "agentrun-0" ? theirs : mine;
			assert.ok(!isDeepStrictEqual(spliced, a) && !isDeepStrictEqual(spliced, b), `${key}: ${JSON.stringify(spliced)}`);
			assert.equal(spliced["agentrun.run"], unpackLabels(carrier)["agentrun.run"], key);
		}
	}
});
