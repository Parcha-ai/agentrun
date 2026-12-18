import assert from "node:assert/strict";
import test from "node:test";
import { HostError } from "../dist/host.js";
import { create as lambda } from "../dist/lambda.js";
import { create as daytona } from "../dist/daytona.js";
import { create as fly } from "../dist/fly.js";
import { fakeLambda, offer } from "./fake-lambda.mjs";

const apiKey = "fake-test-key";
const ctx = { signal: new AbortController().signal, deadline: Date.now() + 60_000 };
const stamp = "2026-01-01T00:00:00.000Z";

function reply(expected, result) {
	return async (url, init) => {
		assert.equal(String(url), expected);
		assert.equal(init.method, "GET");
		assert.equal(init.redirect, "error");
		assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + apiKey);
		assert.ok(init.signal);
		return Response.json(result);
	};
}

// AbortSignal.timeout uses an internal timer. Drive it from the same clock as the deadline.
function clock(t) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	t.mock.method(AbortSignal, "timeout", (ms) => {
		const timer = new AbortController();
		setTimeout(() => timer.abort(new DOMException("timed out", "TimeoutError")), ms);
		return timer.signal;
	});
}

for (const [name, make] of [
	["Daytona", (fetch) => daytona({ apiKey, organizationId: "own", fetch })],
	["Fly", (fetch) => fly({ apiToken: apiKey, app: "test", fetch })],
	["Lambda", (fetch) => lambda({ ...fakeLambda().options, fetch })],
]) {
	test(name + " bounds a direct capacity request by the caller's deadline", async (t) => {
		clock(t);
		const started = Promise.withResolvers();
		const provider = await make((_url, { signal }) => {
			started.resolve(signal);
			return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
		});
		const caller = new AbortController();
		const reading = provider.available({ signal: caller.signal, deadline: Date.now() + 50 });
		const signal = await started.promise;
		t.mock.timers.tick(49);
		assert.equal(signal.aborted, false);
		t.mock.timers.tick(1);
		assert.equal(signal.aborted, true);
		await assert.rejects(reading, { name: "TimeoutError" });
		assert.equal(caller.signal.aborted, false);
	});

	test(name + " skips a capacity request whose deadline already passed", async () => {
		let requests = 0;
		const provider = await make(async () => { requests++; return Response.json({}); });
		await assert.rejects(provider.available({ ...ctx, deadline: Date.now() - 1 }), { name: "TimeoutError" });
		assert.equal(requests, 0);
	});
}

test("Lambda reports the catalog's instance prices, empty regions, counts and architecture with one GET", async () => {
	const f = fakeLambda();
	f.types = {
		gpu_1x_gh200: offer("gpu_1x_gh200", [], 250),
		gpu_1x_h100_pcie: offer("gpu_1x_h100_pcie", ["west"], 375),
	};
	const rows = await (await lambda(f.options)).available(ctx);
	assert.deepEqual(f.reads.map((read) => read.path), ["/instance-types"]);
	assert.deepEqual(rows.map((r) => [r.type, r.gpu, r.regions_with_capacity, r.arch, r.usd_per_hour, r.billing]), [
		["gpu_1x_gh200", { type: "GH200", count: 1 }, [], "arm64", 2.5, "per hour, from launch"],
		["gpu_1x_h100_pcie", { type: "H100-PCIe", count: 1 }, ["west"], "amd64", 3.75, "per hour, from launch"],
	]);
	assert.equal(rows[1].cpus, 26);
	assert.equal(rows[1].memory_gb, 225);
});

test("a Lambda start consumes a matching fresh private choice, never a stale or mismatched one", async () => {
	for (const mode of ["fresh", "expired", "other"]) {
		const f = fakeLambda();
		const provider = await lambda(f.options);
		const [row] = await provider.available(ctx);
		const choice = { row, expires: f.now + (mode === "expired" ? -1 : 4000) };
		if (mode === "other") choice.row = { ...row, type: "gpu_1x_a10" };
		await provider.host.create({ name: "computer-0123456789ab", labels: {}, image: "lambda-stack", gpu: { type: "H100", count: 1 },
			backstopAt: "2026-01-02T00:00:00.000Z", lifetimeMs: 600000, egress: true, choice }, { timeoutMs: 30000 });
		assert.equal(f.reads.filter((read) => read.path === "/instance-types").length, mode === "fresh" ? 1 : 2);
		assert.equal(f.launches[0].instance_type_name, "gpu_1x_h100_pcie");
	}
});

// GpuCapacityResponse and GpuCapacity from @daytonaio/api-client 0.242.0,
// plus the per-size breakdown returned by the capacity endpoint.
function capacity(gpuType, ...availableSandboxes) {
	return { gpuType, availableOnDemand: 8, availableSpot: 16, availableSandboxes };
}
const box = (gpuCount, onDemand) => ({ gpuCount, onDemand, spot: 4 });

test("Daytona lists each on-demand sandbox size in earth and starts only its exact snapshot over exec", async () => {
	const data = { observedAt: stamp, capacity: [
		capacity("H100", box(1, 0), box(2, 1)),
		capacity("H200", box(1, 2), box(2, 0), box(4, 1)),
		capacity("B200", box(1, 0), box(8, 1)),
	] };
	const fetch = reply("https://app.daytona.io/api/organizations/own/gpu-capacity", data);
	const provider = daytona({ apiKey, organizationId: "own", fetch, connect: "exec" });
	const rows = await provider.available({ ...ctx, organizationId: "other" });
	const row = (type, count) => ({ type, gpu: { type, count }, arch: "amd64", observed_at: stamp, regions_with_capacity: ["earth"], billing: "Daytona reports capacity without an hourly price." });
	assert.deepEqual(rows, [row("H100", 2), row("H200", 1), row("H200", 4), row("B200", 8)].map((r) => ({ ...r, startable: false })));
	data.capacity = [capacity("H100", box(1, 0))];
	assert.deepEqual(await provider.available(ctx), []);
	data.capacity[0].availableSandboxes[0].onDemand = 1;
	const [startable] = await provider.available(ctx);
	assert.deepEqual(startable, row("H100", 1));
	assert.equal(Object.hasOwn(startable, "usd_per_hour"), false);
	const dial = daytona({ apiKey, organizationId: "own", fetch, connect: "dial" });
	assert.deepEqual(await dial.available(ctx), [{ ...row("H100", 1), startable: false }]);
});

test("Daytona resolves the key's organization once per provider, even on concurrent reads, and always refreshes capacity", async () => {
	const base = "https://example.test/api";
	let lookups = 0, reads = 0;
	for (const id of ["one", "two"]) {
		const fetch = async (url, init) => {
			assert.equal(init.signal.aborted, false);
			if (url === base + "/api-keys/current") {
				lookups++;
				return reply(url, { organizationId: id })(url, init);
			}
			reads++;
			return reply(base + "/organizations/" + id + "/gpu-capacity", { observedAt: stamp, capacity: [] })(url, init);
		};
		const provider = daytona({ apiKey, apiUrl: base, fetch });
		await Promise.all([provider.available({ ...ctx, organizationId: "other" }), provider.available(ctx)]);
		await provider.available(ctx);
	}
	assert.equal(lookups, 2);
	assert.equal(reads, 6);
});

for (const stop of ["abort", "deadline"]) {
	test("one Daytona caller's " + stop + " leaves the shared organization lookup running for the other", async (t) => {
		clock(t);
		const lookup = Promise.withResolvers();
		let lookups = 0, reads = 0, lookupSignal;
		const provider = daytona({ apiKey, fetch: async (url, { signal }) => {
			if (url.endsWith("/api-keys/current")) {
				lookups++;
				lookupSignal = signal;
				return lookup.promise;
			}
			assert.ok(url.endsWith("/organizations/own/gpu-capacity"));
			reads++;
			return Response.json({ observedAt: stamp, capacity: [capacity("H100", box(1, 1))] });
		} });
		const first = new AbortController();
		const a = provider.available({ signal: first.signal, deadline: Date.now() + 50 }).catch((error) => error);
		const b = provider.available({ signal: new AbortController().signal, deadline: Date.now() + 100 });
		if (stop === "abort") first.abort();
		else t.mock.timers.tick(50);
		assert.equal(lookupSignal.aborted, false);
		// Cancellation must settle the first call even while the lookup is still pending.
		const error = await Promise.race([a, new Promise((resolve) => setImmediate(resolve))]);
		assert.equal(error?.name, stop === "abort" ? "AbortError" : "TimeoutError");
		lookup.resolve(Response.json({ organizationId: "own" }));
		assert.deepEqual((await b).map((row) => row.gpu), [{ type: "H100", count: 1 }]);
		assert.equal(lookups, 1);
		assert.equal(reads, 1);
	});

	test("Daytona discards a stalled organization lookup after its last caller's " + stop, async (t) => {
		clock(t);
		const signals = [];
		const retry = Promise.withResolvers();
		const provider = daytona({ apiKey, fetch: async (url, { signal }) => {
			if (url.endsWith("/api-keys/current")) {
				signals.push(signal);
				return signals.length === 1 ? new Promise(() => {}) : retry.promise;
			}
			assert.ok(url.endsWith("/organizations/own/gpu-capacity"));
			return Response.json({ observedAt: stamp, capacity: [capacity("H100", box(1, 1))] });
		} });
		const first = new AbortController();
		const a = provider.available({ signal: first.signal, deadline: Date.now() + 50 });
		if (stop === "abort") first.abort();
		else t.mock.timers.tick(50);
		// Retry before the abandoned lookup's rejection has had a chance to clear the new one.
		const b = provider.available(ctx);
		const results = Promise.allSettled([a, b]);
		assert.equal(signals.length, 2);
		assert.equal(signals[0].aborted, true);
		assert.equal(signals[1].aborted, false);
		retry.resolve(Response.json({ organizationId: "own" }));
		const [cancelled, fresh] = await results;
		assert.equal(cancelled.reason.name, stop === "abort" ? "AbortError" : "TimeoutError");
		assert.deepEqual(fresh.value.map((row) => row.gpu), [{ type: "H100", count: 1 }]);
		assert.deepEqual(await provider.available(ctx), fresh.value);
		assert.equal(signals.length, 2);
	});
}

test("Daytona retries an expired shared lookup once for late callers with time left", async (t) => {
	clock(t);
	const lookups = [];
	let reads = 0;
	const provider = daytona({ apiKey, timeouts: { requestMs: 100 }, fetch: async (url, { signal }) => {
		if (url.endsWith("/api-keys/current")) {
			lookups.push(signal);
			return lookups.length === 1 ? new Promise(() => {}) : Response.json({ organizationId: "own" });
		}
		assert.ok(url.endsWith("/organizations/own/gpu-capacity"));
		reads++;
		return Response.json({ observedAt: stamp, capacity: [capacity("H100", box(1, 1))] });
	} });
	const ask = (ms) => provider.available({ signal: new AbortController().signal, deadline: Date.now() + ms });
	const first = assert.rejects(ask(100), { name: "TimeoutError" });
	t.mock.timers.tick(95);
	const late = Promise.all([ask(200), ask(300)]);
	assert.equal(lookups.length, 1);
	t.mock.timers.tick(5);
	await first;
	const rows = await late;
	assert.deepEqual(lookups.map((s) => s.aborted), [true, false]);
	for (const [row] of rows) assert.deepEqual(row.gpu, { type: "H100", count: 1 });
	assert.equal(reads, 2);
});

test("Daytona stops after one retry even when the caller has time for more", async (t) => {
	clock(t);
	let lookups = 0;
	const provider = daytona({ apiKey, timeouts: { requestMs: 100 }, fetch: async () => {
		lookups++;
		return new Promise(() => {});
	} });
	const reading = assert.rejects(provider.available({ ...ctx, deadline: Date.now() + 500 }), { name: "TimeoutError" });
	for (let i = 0; i < 3; i++) {
		t.mock.timers.tick(100);
		await new Promise(setImmediate);
	}
	assert.equal(lookups, 2);
	await reading;
});

test("Daytona times out a stalled organization lookup on its own budget and retries it", async (t) => {
	clock(t);
	let lookups = 0, stalled;
	const provider = daytona({ apiKey, timeouts: { requestMs: 100 }, fetch: async (url, { signal }) => {
		if (url.endsWith("/api-keys/current")) {
			if (++lookups === 1) {
				stalled = signal;
				return new Promise(() => {});
			}
			return Response.json({ organizationId: "own" });
		}
		return Response.json({ observedAt: stamp, capacity: [] });
	} });
	const reading = provider.available({ ...ctx, deadline: Date.now() + 100 });
	t.mock.timers.tick(100);
	assert.equal(stalled.aborted, true);
	await assert.rejects(reading, { name: "TimeoutError" });
	assert.deepEqual(await provider.available(ctx), []);
	assert.equal(lookups, 2);
});

test("Daytona fails closed on invalid organization IDs and retries a failed lookup on the next read", async () => {
	const base = "https://app.daytona.io/api";
	const lookup = base + "/api-keys/current";
	const results = [Response.json({ detail: "not-a-secret" }, { status: 503 }), Response.json({}), Response.json({ organizationId: "../other" }), Response.json({ organizationId: "own" })];
	const calls = [];
	const fetch = async (url) => {
		calls.push(url);
		return url === lookup ? results.shift() : Response.json({ observedAt: stamp, capacity: [] });
	};
	await assert.rejects(daytona({ apiKey, organizationId: "../other", fetch }).available(ctx), /organization/i);
	assert.deepEqual(calls, []);
	const provider = daytona({ apiKey, fetch });
	for (let i = 0; i < 3; i++) await assert.rejects(provider.available(ctx), /organization/i);
	assert.deepEqual(await provider.available(ctx), []);
	assert.deepEqual(calls, [lookup, lookup, lookup, lookup, base + "/organizations/own/gpu-capacity"]);
});

test("an aborted Daytona lookup cannot start a capacity request", async () => {
	const controller = new AbortController();
	const calls = [];
	const provider = daytona({ apiKey, fetch: async (url) => {
		calls.push(url);
		controller.abort();
		return Response.json({ organizationId: "own" });
	} });
	await assert.rejects(provider.available({ ...ctx, signal: controller.signal }), { name: "AbortError" });
	assert.deepEqual(calls, ["https://app.daytona.io/api/api-keys/current"]);
});

test("incomplete Daytona capacity is unknown, even with a positive aggregate", async () => {
	const valid = capacity("H100", box(1, 1));
	for (const entry of [{ ...valid, availableSandboxes: undefined }, capacity("H100", box(1, -1)), capacity("H100", box(0, 1)), capacity("", box(1, 1))]) {
		const fetch = async () => Response.json({ observedAt: stamp, capacity: [valid, entry] });
		await assert.rejects(daytona({ apiKey, organizationId: "own", fetch }).available(ctx), /invalid GPU capacity/i);
	}
});

test("Fly asks for the matching shared CPU size and reports only regions with positive capacity", async () => {
	const fetch = reply("https://api.machines.dev/v1/platform/regions?size=shared-cpu-4x", {
		Regions: [{ code: "ams", capacity: 3 }, { code: "iad", capacity: 0 }],
	});
	const [row] = await fly({ apiToken: apiKey, app: "test", fetch }).available({ ...ctx, cpus: 3, memoryGb: 5 });
	assert.equal(row.cpus, 4);
	assert.equal(row.type, "shared-cpu-4x");
	assert.deepEqual(row.regions_with_capacity, ["ams"]);
});

test("vendor errors and invalid catalogs fail without exposing the response body", async () => {
	for (const status of [200, 503]) {
		const fetch = async () => Response.json({ detail: "not-a-secret" }, { status });
		const providers = [fly({ apiToken: apiKey, app: "test", fetch }), daytona({ apiKey, organizationId: "own", fetch }), await lambda({ ...fakeLambda().options, fetch })];
		for (const provider of providers) await assert.rejects(provider.available(ctx), (error) => !error.message.includes("not-a-secret"));
	}
});

test("the hosted provider forwards a private choice to the machine, with a fresh read only on a capacity race", async () => {
	const f = fakeLambda();
	const provider = await lambda(f.options);
	const [row] = await provider.available(ctx);
	const choice = { row, expires: f.now + 5000 };
	const spec = { gpu: { type: "H100", count: 1 }, image: "lambda-stack", lifetimeMs: 600_000, network: "none" };
	let seen;
	const create = provider.host.create.bind(provider.host);
	provider.host.create = async (request, context) => {
		seen = request.choice;
		throw new HostError("refused", "stop before launch");
	};
	await provider.create(spec, { requestId: "private", choice });
	assert.deepEqual(seen, choice);
	f.failures.push("instance-operations/launch/insufficient-capacity");
	await create({ ...spec, name: "computer-0123456789ab", labels: {}, backstopAt: "2026-01-02T00:00:00.000Z", egress: true, choice },
		{ timeoutMs: 30000 });
	assert.equal(f.reads.filter((read) => read.path === "/instance-types").length, 2);
	assert.deepEqual(f.launches.map((launch) => launch.region_name), ["west", "east"]);
	assert.ok(f.launches[1].at - f.launches[0].at >= 12000);
});

test("Fly uses its default or the exact named machine and refuses a shape it cannot offer", async () => {
	const calls = [];
	const fetch = async (url) => {
		calls.push(new URL(url).searchParams.get("size"));
		return Response.json({ Regions: [] });
	};
	const provider = fly({ apiToken: apiKey, app: "test", fetch });
	assert.deepEqual((await provider.available(ctx))[0].regions_with_capacity, []);
	await provider.available({ ...ctx, size: "shared-cpu-6x12" });
	await assert.rejects(provider.available({ ...ctx, cpus: 9 }));
	assert.deepEqual(calls, ["shared-cpu-2x", "shared-cpu-6x"]);
});

test("the live catalog keeps every GPU shape, including unstartable types and counts, but omits CPU-only instances", async () => {
	const f = fakeLambda();
	const eight = offer("gpu_8x_h200", ["north", "south"], 3250);
	eight.instance_type.specs = { gpus: 8, vcpus: 208, memory_gib: 1800 };
	const unsupportedCount = offer("gpu_3x_b200", [], 1800);
	unsupportedCount.instance_type.specs.gpus = 3;
	const cpu = offer("cpu_8x_general", ["east"], 50);
	cpu.instance_type.specs.gpus = 0;
	f.types = { ...f.types, eight, unsupportedCount, cpu };
	const rows = await (await lambda(f.options)).available(ctx);
	assert.deepEqual(rows.map((r) => r.type), ["gpu_1x_h100_pcie", "gpu_8x_h200", "gpu_3x_b200"]);
	assert.equal(Object.hasOwn(rows[0], "startable"), false);
	assert.deepEqual(rows[1], {
		type: "gpu_8x_h200", gpu: { type: "H200", count: 8 }, cpus: 208, memory_gb: 1800, arch: "amd64",
		regions_with_capacity: ["north", "south"], usd_per_hour: 32.5, billing: "per hour, from launch", startable: false,
	});
	assert.equal(rows[2].startable, false);
	assert.deepEqual(rows[2].regions_with_capacity, []);
});

test("a catalog-only H100 variant cannot launch through either a fresh choice or the direct capacity read", async () => {
	const f = fakeLambda();
	f.types = { "gpu_1x_h100-next": offer("gpu_1x_h100-next", ["south"], 100) };
	const provider = await lambda(f.options);
	const [row] = await provider.available(ctx);
	const request = {
		name: "computer-0123456789ab", labels: {}, image: "lambda-stack", gpu: { type: "H100", count: 1 },
		backstopAt: "2026-01-02T00:00:00.000Z", lifetimeMs: 600000, egress: true,
	};
	await assert.rejects(provider.host.create(request, { timeoutMs: 30000 }), /No Lambda capacity/);
	assert.equal(row.startable, false);
	const choice = { row, expires: f.now + 4000 };
	await assert.rejects(provider.host.create({ ...request, choice }, { timeoutMs: 30000 }), /No Lambda capacity/);
	assert.equal(f.launches.length, 0);
});
