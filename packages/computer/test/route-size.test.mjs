// A sandbox's or a desktop's size: each provider's catalog by kind (its descriptor's sizes, and its exact types' sizes),
// the one size a request gets from it (sizes.ts sizeFit: by name, or CPUs and memory at least), and the router skipping,
// in words, a provider whose catalog can't hold it. Pure: fake providers made as Settings' own are, and the shipped
// descriptors' catalogs.
import assert from "node:assert/strict";
import test from "node:test";
import { defineProvider, entryOf, PROVIDERS, providerSizes, routeComputer, sizeCatalog, sizeFit } from "../dist/index.js";

const SANDBOX = { kind: "linux", groups: ["exec", "files", "processes"], isolation: "microvm" };
const DESKTOP = { kind: "desktop", groups: ["screen", "input.pointer", "input.keys"], isolation: "vm" };
const entry = (id, more = {}, capabilities = [SANDBOX]) =>
	entryOf(defineProvider({ id, label: id.toUpperCase(), keys: [], metered: true, mounts: [], network: ["none"], capabilities, load: async () => ({}), ...more }));
const everyone = (providers) => ({ providers, ready: () => undefined });
const route = (ask, providers, kind = "sandbox") => routeComputer({ kind, prefer: "fast", ...ask }, everyone(providers), [], { maxAgeDays: 7 });
const reasons = (skipped) => Object.fromEntries(skipped.map((skip) => [skip.provider, skip.reason]));
const by = Object.fromEntries(PROVIDERS.map((one) => [one.id, one]));

const RANGE = { range: { cpus: { least: 0.25, most: 16 }, memoryGb: { least: 0.25, most: 64 } } };
const PLANS = { types: [{ name: "small", cpus: 1, memoryGb: 2 }, { name: "big", cpus: 4, memoryGb: 16 }, { name: "mid", cpus: 2, memoryGb: 8 }] };

test("a range gives the size asked, raised to its least and to whole CPUs where it takes only those, never past its most", () => {
	const ranged = sizeCatalog(RANGE, []);
	assert.deepEqual(sizeFit({ cpus: 8, memoryGb: 16 }, ranged, "R"), { fit: { via: "range", cpus: 8, memoryGb: 16 } });
	assert.deepEqual(sizeFit({ cpus: 0.1 }, ranged, "R"), { fit: { via: "range", cpus: 0.25 } }, "raised to the least it gives");
	assert.match(sizeFit({ cpus: 32 }, ranged, "R").reason, /^R gives no computer of 32 CPUs or more: its sizes are 0\.25 to 16 CPUs/);
	const whole = sizeCatalog({ range: { cpus: { least: 1, most: 16, whole: true }, memoryGb: { least: 1, most: 64, whole: true }, memoryGbPerCpu: 4 } }, []);
	assert.deepEqual(sizeFit({ cpus: 2.5, memoryGb: 3.2 }, whole, "G"), { fit: { via: "range", cpus: 3, memoryGb: 4 } });
	assert.deepEqual(sizeFit({ memoryGb: 24 }, whole, "G"), { fit: { via: "range", cpus: 6, memoryGb: 24 } }, "more CPUs where a CPU holds at most 4 GB");
	assert.deepEqual(sizeFit({ cpus: 1, memoryGb: 24 }, whole, "G"), { fit: { via: "range", cpus: 6, memoryGb: 24 } });
});

test("named sizes: the smallest that holds the CPUs and memory asked, or the one named; neither, why in words", () => {
	const plans = sizeCatalog(PLANS, []);
	assert.deepEqual(sizeFit({ cpus: 2 }, plans, "P"), { fit: { via: "type", name: "mid", cpus: 2, memoryGb: 8 } });
	assert.deepEqual(sizeFit({ cpus: 1, memoryGb: 10 }, plans, "P"), { fit: { via: "type", name: "big", cpus: 4, memoryGb: 16 } });
	assert.deepEqual(sizeFit({ size: "small" }, plans, "P"), { fit: { via: "type", name: "small", cpus: 1, memoryGb: 2 } });
	assert.equal(sizeFit({ size: "huge" }, plans, "P").reason, 'P has no size "huge": its sizes are small (1 CPUs, 2 GB); big (4 CPUs, 16 GB); mid (2 CPUs, 8 GB)');
	assert.match(sizeFit({ cpus: 8 }, plans, "P").reason, /^P gives no computer of 8 CPUs or more: its sizes are small/);
	assert.deepEqual(sizeFit({}, plans, "P"), { fit: { via: "default" } }, "no size asked: the provider's own");
});

test("a fixed default is a size too: an ask within it is that size, past it skipped; on a tie, the default; no catalog, its unsized words", () => {
	const fixed = sizeCatalog({ default: { name: "2c-4g", cpus: 2, memoryGb: 4, diskGb: 10 } }, []);
	assert.deepEqual(sizeFit({ cpus: 1 }, fixed, "D"), { fit: { via: "default", name: "2c-4g", cpus: 2, memoryGb: 4, diskGb: 10 } });
	assert.equal(sizeFit({ cpus: 8 }, fixed, "D").reason, "D gives no computer of 8 CPUs or more: its sizes are 2c-4g (2 CPUs, 4 GB, 10 GB disk)");
	const tied = sizeCatalog({ default: { name: "default", cpus: 1, memoryGb: 1 } }, [{ name: "small", cpus: 1, memoryGb: 1, diskGb: 3 }]);
	assert.deepEqual(sizeFit({ cpus: 1 }, tied, "T"), { fit: { via: "default", name: "default", cpus: 1, memoryGb: 1 } }, "the default over an exact type of the same size: nothing pinned");
	assert.equal(sizeFit({ cpus: 1 }, sizeCatalog(undefined, []), "N", "its operator sets every one").reason, "N gives each computer the size it makes: its operator sets every one");
});

test("the router: a size picks only providers whose catalog holds it, each pick says the size it gets, each other one why", () => {
	const modal = entry("modal", { sizes: { sandbox: RANGE } });
	const plans = entry("plans", { sizes: { sandbox: PLANS } });
	const fixed = entry("fixed", { sizes: { sandbox: { default: { name: "2c-4g", cpus: 2, memoryGb: 4 } } } });
	const none = entry("none", { unsized: "its snapshot fixes it" });
	const { picks, skipped } = route({ cpus: 8, memoryGb: 16 }, [modal, plans, fixed, none]);
	assert.deepEqual(picks.map(({ provider, size }) => ({ provider, size })), [{ provider: "modal", size: { via: "range", cpus: 8, memoryGb: 16 } }]);
	assert.deepEqual(Object.keys(reasons(skipped)).sort(), ["fixed", "none", "plans"]);
	assert.equal(reasons(skipped).none, "NONE gives each computer the size it makes: its snapshot fixes it");
	const small = route({ cpus: 2 }, [modal, plans, fixed, none]);
	assert.deepEqual(Object.fromEntries(small.picks.map(({ provider, size }) => [provider, size])), {
		fixed: { via: "default", name: "2c-4g", cpus: 2, memoryGb: 4 },
		modal: { via: "range", cpus: 2 },
		plans: { via: "type", name: "mid", cpus: 2, memoryGb: 8 },
	});
	assert.deepEqual(route({}, [modal, plans, none]).picks.map((pick) => pick.size), [undefined, undefined, undefined]);
});

test("without a size the router ranks declared defaults at the table price", () => {
	const providers = [by.modal, by.groundbox, by.render, by.agent37, by.daytona];
	const at = "2026-01-01T00:00:00Z";
	const table = providers.map(({ id }, i) => ({ provider: id, kind: "sandbox", measuredAt: at, measuredFrom: "us", conformancePassedAt: at, bootMs: 10 + i, usdPerHour: (5 - i) / 10 }));
	const { picks, skipped } = routeComputer({ kind: "sandbox", prefer: "cheap" }, everyone(providers), table, { maxAgeDays: 7 });
	assert.deepEqual(skipped, []);
	assert.deepEqual(picks.map(({ provider, size, why }) => [provider, size, why.usdPerHour]), [
		["daytona", { via: "default", name: "default", cpus: 1, memoryGb: 1 }, 0.1],
		["agent37", { via: "default", name: "cpu-2x4", cpus: 2, memoryGb: 4, diskGb: 4, usdPerHour: 0.006466 }, 0.2],
		["render", { via: "default", name: "2c-4g", cpus: 2, memoryGb: 4, diskGb: 40 }, 0.3],
		["groundbox", { via: "default", name: "default", cpus: 2, memoryGb: 4 }, 0.4],
		["modal", { via: "default", name: "default", cpus: 2, memoryGb: 4 }, 0.5],
	]);
});

test("a vendor that prices each size is priced by the size a pick gets: Agent37's default and its largest, unmeasured or measured with no price; a measured price stays the row's", () => {
	const at = "2026-01-01T00:00:00Z";
	const measured = (more = {}) => [{ provider: "agent37", kind: "sandbox", measuredAt: at, measuredFrom: "us", conformancePassedAt: at, bootMs: 10, ...more }];
	const price = (ask, table) => {
		const [pick] = routeComputer({ kind: "sandbox", prefer: "cheap", ...ask }, everyone([by.agent37]), table, { maxAgeDays: 7 }).picks;
		return pick.unmeasured ? pick.usdPerHour : pick.why.usdPerHour;
	};
	for (const table of [[], measured()]) {
		assert.equal(price({}, table), 0.006466, "the default cpu-2x4: (2 x 0.80 + 4 x 0.70 + 4 x 0.08) / 730");
		assert.equal(price({ size: "cpu-4x32" }, table), 0.037699, "cpu-4x32: (4 x 0.80 + 32 x 0.70 + 24 x 0.08) / 730");
		assert.equal(price({ cpus: 4, memoryGb: 16 }, table), 0.021041);
	}
	assert.equal(price({ size: "cpu-4x32" }, measured({ usdPerHour: 0.5 })), 0.5);
	const flat = entry("flat", { usdPerHour: 3, sizes: { sandbox: { types: [{ name: "small", cpus: 1, memoryGb: 2 }, { name: "big", cpus: 4, memoryGb: 16, usdPerHour: 7 }] } } });
	const flatPrice = (ask) => route(ask, [flat]).picks[0].usdPerHour;
	assert.deepEqual([flatPrice({ size: "big" }), flatPrice({ size: "small" }), flatPrice({})], [7, 3, 3], "a size with no price of its own takes the provider's");
	const words = "sizes.sandbox.types is a list of named sizes, each {name, cpus, memoryGb, diskGb?} above 0 and usdPerHour? a finite list price, 0 or more";
	for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "3"]) {
		assert.throws(() => entry("bad", { sizes: { sandbox: { types: [{ name: "one", cpus: 1, memoryGb: 1, usdPerHour: bad }] } } }), (error) => error.message.includes(words), String(bad));
	}
});

test("a default plan is still sent as a named type when requested, and listed once", () => {
	for (const [id, name, cpus, memoryGb] of [
		["agent37", "cpu-2x4", 2, 4],
		["render", "2c-4g", 2, 4],
		["cloudflare", "standard-3", 2, 8],
		["northflank", "nf-compute-200", 2, 4],
		["vercel", "cpu-2x4", 2, 4],
	]) {
		const provider = by[id];
		const [plan] = provider.sizes.sandbox.types.filter((one) => one.name === name);
		assert.deepEqual(provider.sizes.sandbox.default, plan, id);
		assert.equal(providerSizes(provider, "sandbox").types.filter((one) => one.name === name).length, 1, id);
		assert.deepEqual(route({}, [provider]).picks[0].size, { via: "default", ...plan }, id);
		for (const ask of [{ size: name }, { cpus, memoryGb }]) {
			assert.deepEqual(route(ask, [provider]).picks[0].size, { via: "type", ...plan }, id);
		}
	}
});

test("a desktop is sized by its own catalog: a provider sizing sandboxes alone gives a desktop none to pick", () => {
	const both = entry("both", { sizes: { sandbox: RANGE, desktop: { types: [{ name: "medium", cpus: 2, memoryGb: 8 }] } } }, [SANDBOX, DESKTOP]);
	const sandboxOnly = entry("sbonly", { sizes: { sandbox: RANGE } }, [SANDBOX, DESKTOP]);
	const desktop = route({ cpus: 2 }, [both, sandboxOnly], "desktop");
	assert.deepEqual(desktop.picks.map(({ provider, size }) => [provider, size]), [["both", { via: "type", name: "medium", cpus: 2, memoryGb: 8 }]]);
	assert.equal(reasons(desktop.skipped).sbonly, "SBONLY gives each computer the size it makes; it declares no sizes to pick among");
	assert.deepEqual(route({ cpus: 2 }, [both], "sandbox").picks[0].size, { via: "range", cpus: 2 }, "the sandbox's catalog for a sandbox");
	assert.deepEqual(providerSizes(both, "browser"), { types: [] }, "a browser takes no size");
	assert.throws(() => entry("ph", { sizes: { phone: RANGE } }), /sizes keeps no phone: only a sandbox or a desktop is sized/);
});

test("a declared default size applies when the operator names that same image", () => {
	const desktop = entry("fixed", {
		defaultImage: { desktop: "fixed-image" },
		sizes: { desktop: { default: { name: "default", cpus: 2, memoryGb: 4, diskGb: 10 } } },
	}, [DESKTOP]);
	const ask = { cpus: 2, memoryGb: 4 };
	const known = { ...desktop, namedImage: "fixed-image" };
	assert.deepEqual(route(ask, [known], "desktop").picks[0]?.size, { via: "default", name: "default", cpus: 2, memoryGb: 4, diskGb: 10 });
	const custom = { ...desktop, namedImage: "custom-image" };
	assert.deepEqual(route(ask, [custom], "desktop").picks, []);
	assert.deepEqual(providerSizes(custom, "desktop", "fixed-image").types, [], "a custom operator image keeps its unknown size");
});

test("an exact type's size is in its provider's catalog, and a size that fits it picks that type's configuration and pinned image", () => {
	const typed = entry("daytonaish", { sizes: { sandbox: { default: { name: "2c-4g", cpus: 2, memoryGb: 4 } } } }, [SANDBOX, { ...SANDBOX, type: "cpu-4x8", image: "snap-build", size: { cpus: 4, memoryGb: 8, diskGb: 20 } }]);
	assert.deepEqual(providerSizes(typed, "sandbox").types.map(({ name, via }) => [name, via]), [["cpu-4x8", "configuration"], ["2c-4g", "default"]]);
	const [pick] = route({ cpus: 3 }, [typed]).picks;
	assert.deepEqual([pick.setting, pick.size], [{ type: "cpu-4x8", image: "snap-build" }, { via: "configuration", name: "cpu-4x8", cpus: 4, memoryGb: 8, diskGb: 20 }]);
	assert.deepEqual(route({ size: "cpu-4x8" }, [typed]).picks[0].setting, { type: "cpu-4x8", image: "snap-build" });
	assert.equal(route({ cpus: 1 }, [typed]).picks[0].setting, undefined, "the default size: no exact type");
	assert.throws(() => defineProvider({ id: "x", label: "X", keys: [], metered: true, mounts: [], network: ["none"], capabilities: [{ ...SANDBOX, size: { cpus: 1, memoryGb: 1 } }], load: async () => ({}) }), /size needs its exact type/);
});

test("Daytona's sizes: its default 1 CPU / 1 GB, and its three sized snapshots, picked by the CPUs and memory asked", () => {
	const daytona = by.daytona;
	assert.deepEqual(providerSizes(daytona, "sandbox").types.map(({ name, via, cpus, memoryGb, diskGb }) => [name, via, cpus, memoryGb, diskGb]), [
		["daytona-small", "configuration", 1, 1, 3],
		["daytona-medium", "configuration", 2, 4, 8],
		["daytona-large", "configuration", 4, 8, 10],
		["default", "default", 1, 1, undefined],
	]);
	assert.equal(route({ cpus: 1 }, [daytona]).picks[0].setting, undefined, "1 CPU: its default, nothing pinned");
	const [medium] = route({ cpus: 2 }, [daytona]).picks;
	assert.deepEqual([medium.setting, medium.size], [{ type: "daytona-medium", image: "daytona-medium" }, { via: "configuration", name: "daytona-medium", cpus: 2, memoryGb: 4, diskGb: 8 }]);
	assert.deepEqual(route({ size: "daytona-large" }, [daytona]).picks[0].setting, { type: "daytona-large", image: "daytona-large" });
	const imaged = route({ image: "daytona-large" }, [daytona]).picks[0];
	assert.deepEqual([imaged.setting, imaged.size], [{ type: "daytona-large", image: "daytona-large" }, undefined], "a type's pinned image selects that type, as its name does");
	for (const cpus of [1, 3]) {
		const one = route({ image: "daytona-large", cpus }, [daytona]).picks[0];
		assert.deepEqual([one.setting, one.size], [{ type: "daytona-large", image: "daytona-large" }, { via: "configuration", name: "daytona-large", cpus: 4, memoryGb: 8, diskGb: 10 }], `${cpus} CPUs: the type's own size holds it`);
	}
	assert.deepEqual(route({ type: "daytona-medium", cpus: 1 }, [daytona]).picks[0].size, { via: "configuration", name: "daytona-medium", cpus: 2, memoryGb: 4, diskGb: 8 }, "a type by name: its own size, never the default's");
	assert.equal(reasons(route({ image: "daytona-small", cpus: 2 }, [daytona]).skipped).daytona, 'Daytona\'s sandbox image "daytona-small" is its "daytona-small" type, which is not the size asked: that is "daytona-medium"');
	assert.equal(reasons(route({ type: "daytona-small", cpus: 2 }, [daytona]).skipped).daytona, 'Daytona\'s sandbox type "daytona-small" is not the size asked: that is "daytona-medium"');
	// Another name is the caller's own snapshot (needs.image): routed with no type of Daytona's pinned.
	const own = route({ image: "nope" }, [daytona]);
	assert.deepEqual([own.picks.map((pick) => pick.provider), own.picks[0].setting, own.skipped], [["daytona"], undefined, []]);
	assert.match(reasons(route({ cpus: 8 }, [daytona]).skipped).daytona, /^Daytona gives no computer of 8 CPUs or more: its sizes are daytona-small \(1 CPUs, 1 GB, 3 GB disk\); daytona-medium/);
});

test("a GPU computer whose size its GPUs fix (perGpu) and that sizes none per call is that size alone", () => {
	const gpu = { types: ["H100"], max: 1, perGpu: { cpus: 16, memoryMb: 100 * 1024, diskMb: 400 * 1024 } };
	const daytona = entry("gpuish", { sizes: { sandbox: { default: { name: "2c-4g", cpus: 2, memoryGb: 4 } } } }, [{ ...SANDBOX, gpu }]);
	const asked = { gpu: { type: "H100", count: 1 } };
	assert.deepEqual(route({ ...asked, cpus: 8 }, [daytona]).picks[0].size, { via: "default", name: "1xH100", cpus: 16, memoryGb: 100, diskGb: 400 });
	assert.match(reasons(route({ ...asked, cpus: 32 }, [daytona]).skipped).gpuish, /no computer of 32 CPUs or more: its sizes are 1xH100 \(16 CPUs, 100 GB, 400 GB disk\)/);
});

test("the catalog shows GPUs too: Daytona's with what comes with each, Modal's sized by its range; a size and a GPU go together", () => {
	const modal = providerSizes(by.modal, "sandbox");
	assert.equal(modal.gpus.length, 12);
	assert.deepEqual(modal.gpus.find((one) => one.type === "H100"), { type: "H100", max: 8 }, "no perGpu: the range sizes a GPU computer");
	assert.deepEqual(providerSizes(by.daytona, "sandbox").gpus, [{ type: "H100", max: 1, perGpu: { cpus: 16, memoryGb: 100, diskGb: 400 } }]);
	const [modalEntry, daytonaEntry] = [by.modal, by.daytona];
	const h100 = { gpu: { type: "H100", count: 1 }, cpus: 16, memoryGb: 64 };
	const { picks } = route(h100, [modalEntry, daytonaEntry]);
	assert.deepEqual(Object.fromEntries(picks.map(({ provider, size }) => [provider, size])), {
		modal: { via: "range", cpus: 16, memoryGb: 64 },
		daytona: { via: "default", name: "1xH100", cpus: 16, memoryGb: 100, diskGb: 400 },
	}, "Modal: the GPUs and the size asked, both; Daytona: its GPUs' fixed size, which holds the ask");
	assert.equal(reasons(route({ ...h100, cpus: 24 }, [daytonaEntry]).skipped).daytona, "Daytona gives no computer of 24 CPUs with 64 GB or more: its sizes are 1xH100 (16 CPUs, 100 GB, 400 GB disk)");
	assert.match(reasons(route({ gpu: { type: "T4", count: 1 }, cpus: 4, memoryGb: 16 }, [modalEntry, daytonaEntry]).skipped).daytona, /T4/);
	assert.deepEqual(route({ gpu: { type: "T4", count: 1 }, cpus: 4, memoryGb: 16 }, [modalEntry]).picks[0].size, { via: "range", cpus: 4, memoryGb: 16 });
});

test("Modal offers its published 336 GiB ceiling and skips larger requests", () => {
	for (const kind of ["sandbox", "desktop"]) {
		assert.equal(route({ memoryGb: 336 }, [by.modal], kind).picks[0]?.size?.memoryGb, 336);
		const tooLarge = route({ memoryGb: 512 }, [by.modal], kind);
		assert.deepEqual(tooLarge.picks, []);
		assert.match(reasons(tooLarge.skipped).modal, /336/);
	}
});

test("the shipped catalogs (size catalog 12-07): each well formed; Modal a range for both kinds, its default the size its create gives with none asked; the unhonored ones unsized", async () => {
	const modalRange = { cpus: { least: 0.25, most: 128 }, memoryGb: { least: 0.125, most: 336 } };
	const { DEFAULT_CPUS, DEFAULT_MEMORY_MB } = await import("../dist/drift.js");
	const modalDefault = { name: "default", cpus: DEFAULT_CPUS, memoryGb: DEFAULT_MEMORY_MB / 1024 };
	assert.deepEqual(by.modal.sizes, { sandbox: { range: modalRange, default: modalDefault }, desktop: { range: modalRange, default: modalDefault } }, "modal.ts create sizes a computer asked none at DEFAULT_CPUS and DEFAULT_MEMORY_MB");
	assert.deepEqual(sizeFit({ cpus: 2, memoryGb: 4 }, providerSizes(by.modal, "sandbox"), "Modal"), { fit: { via: "range", cpus: 2, memoryGb: 4 } }, "an ask the range holds is sized as asked, never the default");
	assert.deepEqual(sizeFit({ cpus: 8, memoryGb: 16 }, providerSizes(by.modal, "sandbox"), "Modal"), { fit: { via: "range", cpus: 8, memoryGb: 16 } });
	assert.deepEqual(sizeFit({ cpus: 4, memoryGb: 8 }, providerSizes(by.modal, "desktop"), "Modal"), { fit: { via: "range", cpus: 4, memoryGb: 8 } });
	for (const id of ["e2b", "boxd", "freestyle", "morph", "sprites", "docker"]) {
		assert.equal(by[id].sizes, undefined, `${id} declares no sizes`);
		assert.match(sizeFit({ cpus: 2 }, providerSizes(by[id], "sandbox"), by[id].label, by[id].unsized).reason, /gives each computer the size it makes: \S/, `${id} says why it takes none`);
	}
	assert.match(by.docker.unsized, /AGENTRUN_BOX_CPUS/);
	const names = (id, kind = "sandbox") => providerSizes(by[id], kind).types.map((one) => one.name);
	assert.deepEqual(names("cloudflare"), ["standard-1", "standard-2", "standard-3", "standard-4"]);
	assert.deepEqual(names("vercel"), ["cpu-1x2", "cpu-2x4", "cpu-4x8", "cpu-6x12", "cpu-8x16"]);
	assert.deepEqual(names("instabox"), ["cpu-2x4", "cpu-4x8", "cpu-8x16", "cpu-16x32", "cpu-32x64"]);
	assert.deepEqual(names("render").length, 4);
	assert.deepEqual(names("orgo", "desktop"), ["small", "cpu-1x4", "medium", "large", "xl"]);
	assert.deepEqual(by.groundbox.sizes.desktop, by.groundbox.sizes.sandbox);
	assert.deepEqual(providerSizes(by.modal, "browser"), { types: [] }, "a browser has no size catalog");
	assert.throws(() => defineProvider({ ...by.modal, load: async () => ({}), sizes: { sandbox: { range: { cpus: { least: 2, most: 1 }, memoryGb: { least: 1, most: 2 } } } } }), /sizes\.sandbox\.range/);
	assert.throws(() => defineProvider({ ...by.modal, load: async () => ({}), sizes: { desktop: { types: [{ name: "a", cpus: 1, memoryGb: 1 }, { name: "a", cpus: 2, memoryGb: 2 }] } } }), /two of sizes\.desktop\.types have one name/);
});
