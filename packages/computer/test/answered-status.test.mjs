// The HTTP status a vendor's API answered a failed call with (ComputerError.status) reaches the caller through every
// layer a real provider's create goes through: a hosted provider's REST client, its HostError (orThrow), the bounded host
// call that reads what a host threw (race, hostCall), and Orgo's upload and its delete of a create given up on. A status
// comes from a field alone (a HostError's, or an SDK error's own `status`, `statusCode` or `response.status`), never
// from words. Serve reads it to say whether a provider answered (provider-error-words.ts).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DaytonaProvider } from "../dist/daytona.js";
import { HostError } from "../dist/host.js";
import { hostCall, orThrow, statusOfError, withStatusOf } from "../dist/hosted/process.js";
import { orgoRest, orgoTerminalChannel } from "../dist/orgo-channel.js";
import { API as ORGO_API, fakeOrgoApi, fakeOrgoChannel, KEY as ORGO_KEY, WORKSPACE } from "./fake-orgo.mjs";

const orgo = await import("../dist/orgo.js");

const dir = mkdtempSync(join(tmpdir(), "computer-answered-status-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const DAEMON = join(dir, "computerd");
writeFileSync(DAEMON, Buffer.from("a stand-in for computerd, linux/amd64\n"));

const HOST = { descriptor: { id: "daytona" } };

test("statusOfError: a HostError's status, or an SDK error's integer status, statusCode or response.status; never words", () => {
	assert.equal(statusOfError(new HostError("vendor", "POST /sandbox: 500", 500)), 500);
	assert.equal(statusOfError(new HostError("vendor", "POST /sandbox: 500 answered")), undefined, "a HostError with no status has none, whatever its words");
	assert.equal(statusOfError(Object.assign(new Error("boom"), { status: 503 })), 503);
	assert.equal(statusOfError(Object.assign(new Error("boom"), { statusCode: 500 })), 500);
	assert.equal(statusOfError(Object.assign(new Error("boom"), { response: { status: 502 } })), 502);
	for (const error of [new Error("the server answered 500"), { status: "500" }, { status: 500.5 }, { status: 99 }, { status: 600 }, { response: "500" }, null, "500", 500]) {
		assert.equal(statusOfError(error), undefined, JSON.stringify(error));
	}
});

test("orThrow keeps the failure's status on its HostError; withStatusOf puts a thrown error's status on a failure", () => {
	let thrown;
	try {
		orThrow({ ok: false, error: { code: "vendor", vendor: "daytona", message: "POST /sandbox: 500 {}", status: 500 } });
	} catch (error) {
		thrown = error;
	}
	assert.ok(thrown instanceof HostError);
	assert.equal(thrown.status, 500);
	const failed = { ok: false, error: { code: "vendor", vendor: "daytona", message: "the box image: 500" } };
	assert.deepEqual(withStatusOf(failed, thrown), { ok: false, error: { ...failed.error, status: 500 } });
	assert.equal(withStatusOf(failed, new Error("answered 500")), failed, "no status said, the failure as it was");
});

test("a host call that throws an error with a status fails with it, at once, after the race, or late; one with none has none", async () => {
	const sdk = Object.assign(new Error("Internal Server Error"), { statusCode: 500 });
	const atOnce = await hostCall(HOST, "create", () => {
		throw sdk;
	}, 1_000);
	assert.equal(atOnce.error?.status, 500, JSON.stringify(atOnce));
	const raced = await hostCall(HOST, "create", async () => {
		throw new HostError("vendor", "POST /sandbox: 500 {}", 500);
	}, 1_000);
	assert.equal(raced.error?.status, 500, JSON.stringify(raced));
	assert.equal(raced.error?.code, "vendor");
	const late = [];
	let reject;
	const given = await hostCall(HOST, "create", () => new Promise((_, no) => (reject = no)), 1, undefined, (result) => late.push(result));
	assert.equal(given.error?.code, "timeout");
	reject(sdk);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(late[0]?.error?.status, 500, JSON.stringify(late));
	const none = await hostCall(HOST, "create", async () => {
		throw new TypeError("fetch failed: the server answered 500");
	}, 1_000);
	assert.equal(none.ok, false);
	assert.equal("status" in none.error, false, JSON.stringify(none));
});

test("a real Daytona create its API answers 500 for fails with status 500; one never answered has no status", async () => {
	const daytona = (answer) =>
		new DaytonaProvider({
			apiKey: "daytona_fake_computer_key_0123456789",
			apiUrl: "https://api.daytona.test/api",
			daemonPath: DAEMON,
			fetch: async (url, init = {}) => {
				const at = new URL(url);
				if (init.method === "GET" && at.pathname === "/api/sandbox") return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });
				if (init.method === "POST" && at.pathname === "/api/sandbox") return answer();
				return new Response(null, { status: 204 });
			},
			timeouts: { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, mountMs: 2_000, retryMs: 1 },
		});
	const spec = { image: "agentrun-debian", lifetimeMs: 600_000, network: "none" };
	const answered = await daytona(() => new Response(JSON.stringify({ statusCode: 500, message: "internal error" }), { status: 500, headers: { "content-type": "application/json" } })).create(spec, { requestId: "r-500" });
	assert.equal(answered.ok, false);
	assert.equal(answered.error.status, 500, JSON.stringify(answered));
	const unanswered = await daytona(() => {
		throw new TypeError("fetch failed");
	}).create(spec, { requestId: "r-none" });
	assert.equal(unanswered.ok, false);
	assert.equal(unanswered.error.status, undefined, JSON.stringify(unanswered));
});

test("a real Orgo create whose daemon upload Orgo answers 500 for fails with status 500 once the computer is deleted", async () => {
	const api = fakeOrgoApi();
	const fetch = async (url, init = {}) =>
		new URL(url).pathname.endsWith("/files/upload") ? new Response(JSON.stringify({ error: "Upload failed" }), { status: 500, headers: { "content-type": "application/json" } }) : api.fetch(url, init);
	const rest = orgoRest({ apiKey: ORGO_KEY, apiUrl: ORGO_API, fetch });
	// The fake channel stands in for the computer's shell; its upload is Orgo's own, over the REST call that answers 500.
	const channel = Object.assign(fakeOrgoChannel(), { upload: orgoTerminalChannel({ rest, workspace: async () => ({ ok: true, value: WORKSPACE }) }).upload });
	const provider = orgo.create({ apiKey: ORGO_KEY, workspaceId: WORKSPACE, apiUrl: ORGO_API, fetch, channel, daemonPath: DAEMON, timeouts: { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 500, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5 } });
	const made = await provider.create({ image: "linux", lifetimeMs: 30 * 60_000, network: "none", labels: { "agentrun.run": "run-1", "agentrun.epoch": "1" } }, { requestId: "orgo-upload-500" });
	assert.equal(made.ok, false);
	assert.match(made.error.message, /was deleted/, made.error.message);
	assert.equal(made.error.status, 500, JSON.stringify(made));
	assert.equal(made.error.vendor, made.error.code === "vendor" ? "orgo" : undefined);
});
