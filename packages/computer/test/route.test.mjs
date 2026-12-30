// The router's choice of a computer (route.ts), over fake providers made the way Settings' own are (defineProvider,
// entryOf) and a table of made-up measurements: which providers are offered for a request, by the rules Settings offers
// them by, the order they are tried in, fast or cheap, the caller's region first and the unmeasured last, and why each
// one dropped was dropped. No vendor, no environment, and no clock: a pass's age is the table's own (its newest row),
// which the shipped table's case proves with the clock mocked a year apart.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { DaytonaProvider } from "../dist/daytona.js";
import { defineProvider, descriptorProblems, dialVolumes, entryOf, gpuStartingImage, ISOLATIONS, PHONE_HARNESS, PROVIDERS, ROUTE_TABLE } from "../dist/index.js";
import { ISOLATION_NEEDS, ISOLATION_RANK, offerRefusal, routeComputer } from "../dist/route.js";

const SANDBOX = { kind: "linux", groups: ["exec", "files", "processes"], isolation: "microvm" };
const DESKTOP = { kind: "desktop", groups: ["screen", "input.pointer", "input.keys"], isolation: "vm" };
const KEEPS = { keepsState: true, resume: false };

/** A fake provider entry: id, and its configurations; everything else as a provider with no keys declares it. */
const entry = (id, capabilities, more = {}) =>
	entryOf(defineProvider({ id, label: id.toUpperCase(), keys: [], metered: true, mounts: [], network: ["none"], capabilities, load: async () => ({}), ...more }));

const OPTIONS = { maxAgeDays: 7 };
const PASSED = "2026-12-03T00:00:00Z";
const row = (provider, more = {}) => ({ provider, kind: "sandbox", measuredFrom: "us-east", measuredAt: "2026-12-04T00:00:00Z", bootMs: 1000, rttMs: 50, conformancePassedAt: PASSED, ...more });
const everyone = (providers) => ({ providers, ready: () => undefined });
const ids = (picks) => picks.map((pick) => pick.provider);
const reasons = (skipped) => Object.fromEntries(skipped.map((skip) => [skip.provider, skip.reason]));

test("volumes asked: only a configuration that declares volumes is picked, every other skipped saying so; of the shipped ones, Modal's sandboxes alone declare them (Daytona's mount lets no file be deleted)", () => {
	const providers = [entry("vols", [{ ...SANDBOX, volumes: { via: "vols" } }]), entry("plain", [SANDBOX])];
	const asked = routeComputer({ kind: "sandbox", volumes: true, prefer: "fast" }, everyone(providers), [], OPTIONS);
	assert.deepEqual(ids(asked.picks), ["vols"]);
	assert.deepEqual(reasons(asked.skipped), { plain: "PLAIN's sandbox mounts no named volumes: it declares none" });
	assert.deepEqual(ids(routeComputer({ kind: "sandbox", prefer: "fast" }, everyone(providers), [], OPTIONS).picks), ["plain", "vols"]);
	const shipped = PROVIDERS.filter((one) => one.capabilities.some((configuration) => configuration.volumes !== undefined)).map((one) => one.id);
	assert.deepEqual(shipped.sort(), ["modal"]);
});

test("volumes a server refuses (its machines dial it: dialVolumes) are skipped in its words; dialVolumes words name the connect setting and exec; a descriptor never says refused itself", () => {
	const modal = PROVIDERS.find((one) => one.id === "modal");
	const dialed = { ...modal, ...dialVolumes(modal) };
	const words = dialed.capabilities.find((one) => one.volumes !== undefined)?.volumes?.refused;
	assert.match(words ?? "", /^Modal's machines here dial this server.*set modalConnect to exec/);
	// As a server has it: the entry's configurations refused after its descriptor was made (entryHere).
	const plain = entry("vols", [{ ...SANDBOX, volumes: { via: "vols" } }]);
	const here = { ...plain, capabilities: plain.capabilities.map((one) => ({ ...one, volumes: { ...one.volumes, refused: words } })) };
	const asked = routeComputer({ kind: "sandbox", volumes: true, prefer: "fast" }, everyone([here]), [], OPTIONS);
	assert.deepEqual([ids(asked.picks), reasons(asked.skipped)], [[], { vols: words }]);
	assert.deepEqual(ids(routeComputer({ kind: "sandbox", prefer: "fast" }, everyone([here]), [], OPTIONS).picks), ["vols"], "a start with no volumes still goes there");
	assert.match(descriptorProblems({ ...modal, capabilities: dialed.capabilities }).join("; "), /volumes.refused is a server's/);
});

test("a provider that serves no such kind is skipped with why; its unserved words where it has them", () => {
	const providers = [entry("box", [SANDBOX]), entry("screen", [DESKTOP]), entry("nodesk", [SANDBOX], { unserved: { desktop: "its window manager can't start" } })];
	const table = [row("box", { kind: "desktop" }), row("screen", { kind: "desktop" }), row("nodesk", { kind: "desktop" })];
	const { picks, skipped } = routeComputer({ kind: "desktop", prefer: "fast" }, everyone(providers), table, OPTIONS);
	assert.deepEqual(ids(picks), ["screen"]);
	assert.deepEqual(reasons(skipped), {
		box: "BOX: kind desktop is a desktop machine, not a linux one; kind desktop needs groups screen, input.pointer, input.keys, which the provider does not declare",
		nodesk: "NODESK gives no desktop computer: its window manager can't start",
	});
	// One whose configuration is of the kind, and which gives no agent one all the same.
	const listed = entry("listed", [{ kind: "browser", groups: ["cdp"], isolation: "microvm" }], { unserved: { browser: "no setting gives it a list" } });
	const browser = routeComputer({ kind: "browser", prefer: "fast" }, everyone([listed]), [row("listed", { kind: "browser" })], OPTIONS);
	assert.deepEqual([browser.picks, reasons(browser.skipped)], [[], { listed: "LISTED gives no browser computer: no setting gives it a list" }]);
	const none = routeComputer({ kind: "none", prefer: "fast" }, everyone(providers), [], OPTIONS);
	assert.deepEqual(none.picks, []);
	assert.equal(none.skipped.length, 3);
	assert.match(none.skipped[0].reason, /kind none is no computer/);
});

test("a GPU is had from a sandbox that declares that type and count, as checkGpu reads it", () => {
	const providers = [entry("plain", [SANDBOX]), entry("small", [{ ...SANDBOX, gpu: { types: ["T4"], max: 1 } }]), entry("big", [{ ...SANDBOX, gpu: { types: ["T4", "A100"], max: 8 } }])];
	const table = [row("plain"), row("small"), row("big")];
	const t4 = routeComputer({ kind: "sandbox", gpu: { type: "T4", count: 1 }, prefer: "fast" }, everyone(providers), table, OPTIONS);
	assert.deepEqual(ids(t4.picks), ["big", "small"]);
	assert.match(reasons(t4.skipped).plain, /^PLAIN: this provider offers no GPU/);
	const four = routeComputer({ kind: "sandbox", gpu: { type: "A100", count: 4 }, prefer: "fast" }, everyone(providers), table, OPTIONS);
	assert.deepEqual(ids(four.picks), ["big"]);
	assert.match(reasons(four.skipped).small, /gpu.type "A100" is not one this provider offers: T4/);
	const desk = routeComputer({ kind: "desktop", gpu: { type: "T4", count: 1 }, prefer: "fast" }, everyone([entry("screen", [DESKTOP])]), [], OPTIONS);
	assert.deepEqual(desk.picks, []);
	assert.deepEqual(desk.skipped, [{ provider: "screen", reason: "only a sandbox computer takes a gpu, not a desktop one" }]);
});

test("a kept computer is had where the kind's default configuration declares persistence", () => {
	const providers = [
		entry("fresh", [SANDBOX]),
		entry("keeps", [{ ...SANDBOX, persistence: KEEPS }]),
		// Its kept configuration is not the one a setting naming no image gets: Settings refuses persistent on it.
		entry("elsewhere", [{ ...SANDBOX, image: "plain" }, { ...SANDBOX, image: "kept", persistence: KEEPS }], { defaultImage: { sandbox: "plain" } }),
	];
	const table = [row("fresh"), row("keeps"), row("elsewhere")];
	const kept = routeComputer({ kind: "sandbox", persistent: true, prefer: "fast" }, everyone(providers), table, OPTIONS);
	assert.deepEqual(ids(kept.picks), ["keeps"]);
	assert.deepEqual(reasons(kept.skipped), {
		fresh: "FRESH's default sandbox keeps no computer for an agent between runs: it declares no persistence",
		elsewhere: "ELSEWHERE's default sandbox keeps no computer for an agent between runs: it declares no persistence",
	});
	assert.deepEqual(ids(routeComputer({ kind: "sandbox", persistent: false, prefer: "fast" }, everyone(providers), table, OPTIONS).picks), ["elsewhere", "fresh", "keeps"]);
});

test("ready's refusal skips a provider in the caller's words; a kind refusal is said before it", () => {
	const providers = [entry("a", [SANDBOX]), entry("b", [SANDBOX]), entry("screen", [DESKTOP])];
	const asked = [];
	const ready = (id) => (asked.push(id), id === "b" ? "B needs B_API_KEY saved" : id === "screen" ? "never said" : undefined);
	const { picks, skipped } = routeComputer({ kind: "sandbox", prefer: "fast" }, { providers, ready }, [row("a"), row("b")], OPTIONS);
	assert.deepEqual(ids(picks), ["a"]);
	assert.deepEqual(reasons(skipped).b, "B needs B_API_KEY saved");
	assert.match(reasons(skipped).screen, /^SCREEN: kind sandbox is a linux machine/);
	assert.deepEqual(asked, ["a", "b"]);
});

test("a measured provider needs a conformance pass within maxAgeDays of the table's newest row; the latest of its rows counts", () => {
	const providers = [entry("fresh", [SANDBOX]), entry("stale", [SANDBOX]), entry("edge", [SANDBOX]), entry("mixed", [SANDBOX])];
	const table = [
		row("fresh"),
		row("stale", { conformancePassedAt: "2026-11-20T00:00:00Z" }),
		row("edge", { conformancePassedAt: "2026-11-28T12:00:00Z" }),
		row("mixed", { conformancePassedAt: "2026-10-01T00:00:00Z", measuredFrom: "eu-west" }),
		row("mixed", { conformancePassedAt: "2026-12-01T00:00:00Z" }),
		// The sweep's newest row, of a kind and provider no request here asks: it alone dates the table.
		row("elsewhere", { kind: "desktop", measuredAt: "2026-12-05T00:00:00Z" }),
	];
	const { picks, skipped } = routeComputer({ kind: "sandbox", prefer: "fast" }, everyone(providers), table, OPTIONS);
	assert.deepEqual(ids(picks), ["edge", "fresh", "mixed"]);
	assert.deepEqual(reasons(skipped), {
		stale: "its sandbox last passed conformance on 2026-11-20T00:00:00Z, 15 days before the table's newest measurement (2026-12-05T00:00:00Z), more than 7",
	});
	// The same table a day older (its newest row gone): edge is still within 7 days, stale is 14 days out.
	const older = routeComputer({ kind: "sandbox", prefer: "fast" }, everyone(providers), table.slice(0, -1), OPTIONS);
	assert.match(reasons(older.skipped).stale, /14 days before the table's newest measurement \(2026-12-04T00:00:00Z\)/);
	assert.deepEqual(ids(older.picks), ["edge", "fresh", "mixed"]);
});

test("a pass more than maxAgeDays older than the table's newest row is skipped, however the rows are dated against the clock", () => {
	const providers = [entry("kept", [SANDBOX]), entry("dropped", [SANDBOX])];
	const table = [
		row("kept", { measuredAt: "2030-01-20T00:00:00Z", conformancePassedAt: "2030-01-20T00:00:00Z" }),
		row("dropped", { measuredAt: "2030-01-01T00:00:00Z", conformancePassedAt: "2030-01-01T00:00:00Z" }),
	];
	const { picks, skipped } = routeComputer({ kind: "sandbox", prefer: "fast" }, everyone(providers), table, { maxAgeDays: 14 });
	assert.deepEqual(ids(picks), ["kept"], "a table dated in the future still judges by its own dates");
	assert.deepEqual(reasons(skipped), { dropped: "its sandbox last passed conformance on 2030-01-01T00:00:00Z, 19 days before the table's newest measurement (2030-01-20T00:00:00Z), more than 14" });
	// Exactly maxAgeDays counts.
	const edge = routeComputer({ kind: "sandbox", prefer: "fast" }, everyone(providers), [table[0], row("dropped", { measuredAt: "2030-01-06T00:00:00Z", conformancePassedAt: "2030-01-06T00:00:00Z" })], { maxAgeDays: 14 });
	assert.deepEqual(ids(edge.picks), ["dropped", "kept"], "one rank, by id");
	assert.deepEqual(edge.skipped, []);
});

test("a row the sweep measured with no pass is offered after every unmeasured provider, demoted saying why", () => {
	const providers = [entry("passed", [SANDBOX]), entry("never", [SANDBOX]), entry("unread", [SANDBOX]), entry("blank", [SANDBOX]), entry("slowblank", [SANDBOX])];
	const table = [
		row("passed", { bootMs: 5000 }),
		row("never", { conformancePassedAt: undefined, bootMs: 900 }),
		row("unread", { conformancePassedAt: "not a date", bootMs: 100 }),
		row("slowblank", { kind: "desktop" }),
	];
	const { picks, skipped } = routeComputer({ kind: "sandbox", prefer: "fast" }, everyone(providers), table, OPTIONS);
	assert.deepEqual(skipped, []);
	assert.deepEqual(ids(picks), ["passed", "blank", "slowblank", "unread", "never"], "passed, then unmeasured by id, then demoted by their own rank");
	assert.deepEqual(picks.at(-1), { provider: "never", unmeasured: false, inRegion: false, why: table[1], demoted: "its sandbox has no conformance pass on record" });
	assert.equal(picks[0].demoted, undefined, "a pick that passed carries no demotion");
	// A pass on another kind's row is no pass for this one.
	const other = routeComputer({ kind: "sandbox", prefer: "fast" }, everyone([entry("x", [SANDBOX, DESKTOP])]), [row("x", { conformancePassedAt: undefined }), row("x", { kind: "desktop" })], OPTIONS);
	assert.deepEqual(other.picks.map((pick) => [pick.provider, pick.demoted]), [["x", "its sandbox has no conformance pass on record"]]);
	// A refusal of the provider's own (its kind, its keys) still skips it, before any demotion.
	const keyless = routeComputer({ kind: "sandbox", prefer: "fast" }, { providers, ready: (id) => (id === "never" ? "NEVER needs NEVER_KEY" : undefined) }, table, OPTIONS);
	assert.deepEqual(reasons(keyless.skipped), { never: "NEVER needs NEVER_KEY" });
});

test("the shipped table ranks the same however long after its sweep the clock reads: from the US, modal and daytona lead the sandboxes", (t) => {
	const route = ([kind, region]) => routeComputer({ kind, prefer: "fast", ...(region === undefined ? {} : { region }) }, everyone(PROVIDERS), ROUTE_TABLE, { maxAgeDays: 14 });
	const at = (iso) => {
		mock.timers.enable({ apis: ["Date"], now: new Date(iso) });
		try {
			assert.equal(new Date().toISOString(), new Date(iso).toISOString(), "the clock is mocked");
			return [["sandbox", "us"], ["sandbox"], ["desktop"], ["browser"]].map(route);
		} finally {
			mock.timers.reset();
		}
	};
	t.after(() => mock.timers.reset());
	const sweep = at("2026-12-06T00:00:00Z");
	const later = at("2027-06-01T00:00:00Z");
	assert.deepEqual(later, sweep);
	const [sandbox] = later;
	assert.deepEqual(ids(sandbox.picks).slice(0, 2), ["modal", "daytona"]);
	assert.ok(!sandbox.skipped.some((skip) => /conformance/.test(skip.reason)), JSON.stringify(sandbox.skipped));
	// maritime's row has no pass: offered, after every unmeasured sandbox, with why.
	const maritime = sandbox.picks.find((pick) => pick.provider === "maritime");
	assert.ok(maritime, JSON.stringify(sandbox));
	assert.equal(sandbox.picks.at(-1), maritime);
	assert.equal(maritime.demoted, "its sandbox has no conformance pass on record");
	assert.ok(sandbox.picks.some((pick) => pick.unmeasured), "an unmeasured sandbox ranks before it");
});

test("fast ranks by boot then round trip; cheap by price, an unknown price after every known, then boot", () => {
	const providers = ["quick", "near", "cheap", "dear", "unpriced"].map((id) => entry(id, [SANDBOX]));
	const table = [
		// Of one boot time, the lesser round trip first, though its id sorts after.
		row("quick", { bootMs: 300, rttMs: 10, usdPerHour: 0.5 }),
		row("near", { bootMs: 300, rttMs: 90, usdPerHour: 0.2 }),
		row("cheap", { bootMs: 2000, rttMs: 5, usdPerHour: 0.05 }),
		row("dear", { bootMs: 800, rttMs: 20, usdPerHour: 0.2 }),
		row("unpriced", { bootMs: 100, rttMs: 1 }),
	];
	const fast = routeComputer({ kind: "sandbox", prefer: "fast" }, everyone(providers), table, OPTIONS);
	assert.deepEqual(ids(fast.picks), ["unpriced", "quick", "near", "dear", "cheap"]);
	const cheap = routeComputer({ kind: "sandbox", prefer: "cheap" }, everyone(providers), table, OPTIONS);
	assert.deepEqual(ids(cheap.picks), ["cheap", "near", "dear", "quick", "unpriced"]);
});

test("each pick carries the row it ranked by: the numbers, where and when they were measured", () => {
	const table = [row("a", { bootMs: 720, rttMs: 16, usdPerHour: 0.1, measuredFrom: "us-east", measuredAt: "2026-12-04T09:00:00Z" })];
	const { picks } = routeComputer({ kind: "sandbox", prefer: "fast", region: "us-east" }, everyone([entry("a", [SANDBOX])]), table, OPTIONS);
	assert.deepEqual(picks, [{ provider: "a", unmeasured: false, inRegion: true, why: table[0] }]);
});

test("rows from the request's region rank first, then the rest; of a provider's rows, its region's, else its latest", () => {
	const providers = ["local", "far", "both"].map((id) => entry(id, [SANDBOX]));
	const table = [
		row("local", { bootMs: 900, measuredFrom: "eu-west" }),
		row("far", { bootMs: 100, measuredFrom: "us-east" }),
		row("both", { bootMs: 50, measuredFrom: "us-east", measuredAt: "2026-12-04T00:00:00Z" }),
		row("both", { bootMs: 700, measuredFrom: "eu-west", measuredAt: "2026-12-01T00:00:00Z" }),
		row("both", { bootMs: 40, measuredFrom: "ap-south", measuredAt: "2026-12-05T00:00:00Z" }),
	];
	const eu = routeComputer({ kind: "sandbox", prefer: "fast", region: "eu-west" }, everyone(providers), table, OPTIONS);
	assert.deepEqual(eu.picks.map((pick) => [pick.provider, pick.inRegion, pick.why.bootMs]), [["both", true, 700], ["local", true, 900], ["far", false, 100]]);
	// No region asked, or one nothing was measured from: every provider by its latest row, all one group.
	for (const region of [undefined, "sa-east"]) {
		const any = routeComputer({ kind: "sandbox", prefer: "fast", region }, everyone(providers), table, OPTIONS);
		assert.deepEqual(any.picks.map((pick) => [pick.provider, pick.inRegion, pick.why.measuredFrom]), [["both", false, "ap-south"], ["far", false, "us-east"], ["local", false, "eu-west"]]);
	}
});

test("a flat list price fills a missing price for a measured provider and never replaces a sweep price", () => {
	const providers = [entry("flat", [SANDBOX], { usdPerHour: 3 }), entry("other", [SANDBOX], { usdPerHour: 5 })];
	const table = [row("flat"), row("other", { usdPerHour: 2 })];
	const { picks } = routeComputer({ kind: "sandbox", prefer: "cheap" }, everyone(providers), table, OPTIONS);
	assert.deepEqual(picks.map((one) => [one.provider, one.why.usdPerHour]), [["other", 2], ["flat", 3]]);
	assert.equal(table[0].usdPerHour, undefined);
});

test("a descriptor's list price is a finite number of USD per hour, 0 or more: anything else is a descriptor problem, never a pick's price", () => {
	const phone = PHONE_HARNESS;
	assert.equal(phone.usdPerHour, 3);
	assert.deepEqual(descriptorProblems(phone), []);
	assert.deepEqual(descriptorProblems({ ...phone, usdPerHour: 0 }), []);
	const words = "usdPerHour is a list price in USD per hour: a finite number, 0 or more";
	for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "3"]) assert.deepEqual(descriptorProblems({ ...phone, usdPerHour: bad }), [words], String(bad));
	assert.throws(() => defineProvider({ ...phone, usdPerHour: -1 }), new RegExp(words));
});

test("a provider with no row is picked last, unmeasured, after even a slow measured one", () => {
	const providers = ["zeta", "slow", "alpha"].map((id) => entry(id, [SANDBOX]));
	const { picks, skipped } = routeComputer({ kind: "sandbox", prefer: "cheap", region: "us-east" }, everyone(providers), [row("slow", { bootMs: 60_000, measuredFrom: "eu-west" })], OPTIONS);
	assert.deepEqual(picks, [{ provider: "slow", unmeasured: false, inRegion: false, why: row("slow", { bootMs: 60_000, measuredFrom: "eu-west" }) }, { provider: "alpha", unmeasured: true }, { provider: "zeta", unmeasured: true }]);
	assert.deepEqual(skipped, []);
});

test("ties break by provider id, whatever order the providers and the table come in", () => {
	const names = ["delta", "alpha", "charlie", "bravo"];
	const table = names.map((id) => row(id));
	const orders = [names, [...names].reverse(), ["charlie", "alpha", "delta", "bravo"]];
	for (const order of orders) {
		for (const prefer of ["fast", "cheap"]) {
			const { picks } = routeComputer({ kind: "sandbox", prefer }, everyone(order.map((id) => entry(id, [SANDBOX]))), [...table].reverse(), OPTIONS);
			assert.deepEqual(ids(picks), ["alpha", "bravo", "charlie", "delta"], `${prefer} ${order}`);
		}
	}
});

test("an image is had from a provider that offers it for the kind by name; the configuration it selects is the one its GPUs and keep are read from", () => {
	const providers = [
		entry("named", [{ ...DESKTOP, image: "linux" }, { ...DESKTOP, image: "windows" }], { defaultImage: { desktop: "linux" } }),
		entry("linuxonly", [{ ...DESKTOP, image: "linux" }]),
		entry("plain", [DESKTOP]),
	];
	const windows = routeComputer({ kind: "desktop", image: "windows", prefer: "fast" }, everyone(providers), [], OPTIONS);
	assert.deepEqual(ids(windows.picks), ["named"]);
	assert.deepEqual(reasons(windows.skipped), {
		linuxonly: 'LINUXONLY has no desktop image "windows": its desktop images are linux',
		plain: 'PLAIN has no desktop image "windows": it offers none to choose',
	});
	assert.deepEqual(ids(routeComputer({ kind: "desktop", prefer: "fast" }, everyone(providers), [], OPTIONS).picks), ["linuxonly", "named", "plain"], "no image: each one's default");
	// The GPUs and the keep are the selected configuration's: here only its "cuda" image has them.
	const cuda = entry("cuda", [{ ...SANDBOX, image: "base" }, { ...SANDBOX, image: "cuda", gpu: { types: ["L4"], max: 1 }, persistence: KEEPS }], { defaultImage: { sandbox: "base" } });
	const gpu = { type: "L4", count: 1 };
	assert.match(reasons(routeComputer({ kind: "sandbox", gpu, prefer: "fast" }, everyone([cuda]), [], OPTIONS).skipped).cuda, /^CUDA: this provider offers no GPU/);
	assert.deepEqual(ids(routeComputer({ kind: "sandbox", image: "cuda", gpu, persistent: true, prefer: "fast" }, everyone([cuda]), [], OPTIONS).picks), ["cuda"]);
	assert.deepEqual(reasons(routeComputer({ kind: "sandbox", image: "base", persistent: true, prefer: "fast" }, everyone([cuda]), [], OPTIONS).skipped), { cuda: `CUDA's "base" sandbox keeps no computer for an agent between runs: it declares no persistence` });
});

test("an isolation need is met at its level or above: container < gvisor < microvm = vm < machine; a GPU computer's is its GPUs' where they say one", () => {
	assert.deepEqual(Object.keys(ISOLATION_RANK).sort(), [...ISOLATIONS].sort(), "every isolation a configuration may declare has a rank");
	assert.deepEqual([...ISOLATION_NEEDS], ["container", "gvisor", "microvm", "vm", "machine"]);
	const providers = ["container", "gvisor", "microvm", "vm", "machine", "host"].map((isolation) => entry(isolation, [{ ...SANDBOX, isolation }]));
	const picked = (isolation) => ids(routeComputer({ kind: "sandbox", isolation, prefer: "fast" }, everyone(providers), [], OPTIONS).picks);
	assert.deepEqual(picked("container"), ["container", "gvisor", "machine", "microvm", "vm"], "host meets no need");
	assert.deepEqual(picked("gvisor"), ["gvisor", "machine", "microvm", "vm"]);
	assert.deepEqual(picked("microvm"), ["machine", "microvm", "vm"]);
	assert.deepEqual(picked("vm"), ["machine", "microvm", "vm"], "a microVM is a VM's level");
	assert.deepEqual(picked("machine"), ["machine"]);
	const { skipped } = routeComputer({ kind: "sandbox", isolation: "microvm", prefer: "fast" }, everyone(providers), [], OPTIONS);
	assert.deepEqual(reasons(skipped).container, "CONTAINER: its sandbox is isolated by container, less than microvm");
	// A VM whose GPU computers run on gVisor (as Modal's do).
	const gpus = entry("gpus", [{ ...SANDBOX, isolation: "vm", gpu: { types: ["T4"], max: 1, isolation: "gvisor" } }]);
	assert.deepEqual(ids(routeComputer({ kind: "sandbox", isolation: "vm", prefer: "fast" }, everyone([gpus]), [], OPTIONS).picks), ["gpus"]);
	const withGpu = routeComputer({ kind: "sandbox", isolation: "vm", gpu: { type: "T4", count: 1 }, prefer: "fast" }, everyone([gpus]), [], OPTIONS);
	assert.deepEqual(reasons(withGpu.skipped), { gpus: "GPUS: its sandbox with GPUs is isolated by gvisor, less than vm" });
	assert.deepEqual(ids(routeComputer({ kind: "sandbox", isolation: "gvisor", gpu: { type: "T4", count: 1 }, prefer: "fast" }, everyone([gpus]), [], OPTIONS).picks), ["gpus"]);
});

test("over the real providers: an H100 can also be a Lambda VM", () => {
	const gpu = { type: "H100", count: 1 };
	const h100 = routeComputer({ kind: "sandbox", gpu, prefer: "fast" }, everyone(PROVIDERS), [], OPTIONS);
	assert.deepEqual(ids(h100.picks), ["daytona", "lambda", "modal"]);
	assert.match(reasons(h100.skipped).e2b, /^E2B: this provider offers no GPU/);
	const eight = routeComputer({ kind: "sandbox", gpu: { type: "H100", count: 8 }, prefer: "fast" }, everyone(PROVIDERS), [], OPTIONS);
	assert.deepEqual(ids(eight.picks), ["lambda", "modal"], "Daytona gives one");
	const vm = routeComputer({ kind: "sandbox", gpu, isolation: "vm", prefer: "fast" }, everyone(PROVIDERS), [], OPTIONS);
	assert.deepEqual(ids(vm.picks), ["lambda"]);
	assert.deepEqual([reasons(vm.skipped).daytona, reasons(vm.skipped).modal], ["Daytona: its sandbox with GPUs is isolated by container, less than vm", "Modal: its sandbox with GPUs is isolated by gvisor, less than vm"]);
	// Every real configuration declares one, so a need is read off each provider with no vendor call.
	for (const one of PROVIDERS) for (const configuration of one.capabilities) assert.ok(ISOLATIONS.includes(configuration.isolation), `${one.id}: ${configuration.isolation}`);
});

test("over the real providers: GPUs and an image are judged together, as the provider's check() judges them: Daytona's GPU computers start from its GPU snapshot or its default alone, so a snapshot the operator names gives none when asked by name, and a GPU start that names no image starts from the GPU snapshot", (t) => {
	const gpu = { type: "H100", count: 1 };
	const daytona = PROVIDERS.find((one) => one.id === "daytona");
	const dir = mkdtempSync(join(tmpdir(), "route-daytona-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const daemonPath = join(dir, "computerd");
	writeFileSync(daemonPath, "a stand-in for computerd\n");
	const provider = new DaytonaProvider({ apiKey: "fake-test-key", apiUrl: "https://api.daytona.test/api", daemonPath, fetch: async () => assert.fail("no request") });
	// The image serve starts a Daytona sandbox from (computer-for-claim.ts specOf): the image asked; with none, the
	// operator's snapshot, else the kind's default, and for a GPU computer the GPU snapshot where that is not one its GPUs
	// start from (gpuStartingImage). The router says yes exactly where check() takes that image with the GPUs.
	const config = daytona.capabilities.find((one) => one.gpu !== undefined);
	for (const named of [undefined, "my-snapshot", "daytona-gpu", "default"]) {
		const entry = named === undefined ? daytona : { ...daytona, namedImage: named };
		for (const asked of named === undefined ? [undefined] : [undefined, named]) {
			const image = asked ?? gpuStartingImage(config, named ?? daytona.defaultImage.sandbox);
			const checked = provider.check({ image, lifetimeMs: 600_000, network: "none", gpu });
			const refused = offerRefusal({ kind: "sandbox", gpu, ...(asked === undefined ? {} : { image: asked }) }, entry);
			assert.equal(refused === undefined, checked.length === 0, `named ${named}, asked ${asked}: the router says ${refused}, check() of ${image} ${JSON.stringify(checked)}`);
		}
	}
	const snapshot = { ...daytona, namedImage: "my-snapshot" };
	assert.equal(offerRefusal({ kind: "sandbox", image: "my-snapshot", gpu }, snapshot), 'Daytona: a GPU computer here starts from daytona-gpu or default alone, not "my-snapshot"');
	assert.equal(offerRefusal({ kind: "sandbox", image: "my-snapshot" }, snapshot), undefined, "with no GPU, the snapshot is one of Daytona's");
	// A GPU start that names no image, on a server whose operator names its box snapshot (AGENTRUN_DAYTONA_SNAPSHOT):
	// Daytona is a pick, its computer made from the GPU snapshot, not refused for the box snapshot it never starts from.
	assert.equal(gpuStartingImage(config, "my-snapshot"), "daytona-gpu");
	assert.equal(gpuStartingImage(config, "default"), "default", "an image its GPUs start from is kept");
	assert.equal(offerRefusal({ kind: "sandbox", gpu }, snapshot), undefined);
	assert.ok(ids(routeComputer({ kind: "sandbox", gpu, prefer: "fast" }, everyone([snapshot, ...PROVIDERS.filter((one) => one.id !== "daytona")]), [], OPTIONS).picks).includes("daytona"));
	const routed = routeComputer({ kind: "sandbox", image: "my-snapshot", gpu, prefer: "fast" }, everyone([snapshot, ...PROVIDERS.filter((one) => one.id !== "daytona")]), [], OPTIONS);
	// The snapshot is Daytona's by name: no other provider takes it as its caller's own (a Modal registry pull).
	assert.deepEqual(routed.picks, [], "no provider gives an H100 from my-snapshot");
	assert.match(reasons(routed.skipped).daytona, /starts from daytona-gpu or default alone, not "my-snapshot"/);
	assert.equal(reasons(routed.skipped).modal, 'Modal names no image "my-snapshot"; Daytona names it');
	// A name no provider has is each one's caller's own where it takes those: Modal's registry pull, Daytona's snapshot.
	const pulled = routeComputer({ kind: "sandbox", image: "python:3.12-slim", prefer: "fast" }, everyone(PROVIDERS), [], OPTIONS);
	assert.deepEqual(ids(pulled.picks), PROVIDERS.filter((one) => one.images !== undefined).map((one) => one.id).sort());
	// Modal's GPU computers take any of its images, and E2B gives none: only Daytona declares the images its GPUs start from.
	assert.deepEqual(PROVIDERS.flatMap((one) => one.capabilities.filter((configuration) => configuration.gpu?.images !== undefined).map(() => one.id)), ["daytona"]);
});

test("over the real providers: each one is picked or skipped with a reason, and a browser is never a sandbox", () => {
	const { picks, skipped } = routeComputer({ kind: "browser", prefer: "fast" }, everyone(PROVIDERS), [], OPTIONS);
	assert.equal(picks.length + skipped.length, PROVIDERS.length);
	const browsers = PROVIDERS.filter((one) => one.kinds.includes("browser")).map((one) => one.id).sort();
	assert.deepEqual(ids(picks), browsers);
	assert.ok(picks.every((pick) => pick.unmeasured));
	assert.ok(skipped.every((skip) => typeof skip.reason === "string" && skip.reason.length > 0));
});
