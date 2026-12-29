// The outbound rule of an Archil sandbox that reaches a list of hosts (src/archil-rule.ts), and the create that sends it and
// answers only once Archil reads it back (src/archil.ts). Archil is the fake SDK (fake-archil-sandbox.mjs), and once the
// real SDK against a server on this machine.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { ArchilHost } from "../dist/archil.js";
import { onlyHosts, readsAs } from "../dist/archil-rule.js";
import { fakeArchil, KEY, REGION } from "./fake-archil-sandbox.mjs";

const HOSTS = ["app.example.com", "login.example.org"];
/** Written out here, not built by the source: what Archil is sent for HOSTS. */
const RULE = { default: "deny", allow: ["app.example.com", "login.example.org"], deny: ["8.8.8.8/32", "1.1.1.1/32"] };
const CTX = { timeoutMs: 5_000 };
const request = (egress) => ({ name: "computer-0123456789ab", image: "ghcr.io/example/box:1", labels: { a: "b" }, lifetimeMs: 600_000, backstopAt: new Date(Date.now() + 3_600_000).toISOString(), egress });

function setup(onCreate) {
	const vendor = fakeArchil();
	test.after(() => vendor.cleanup());
	if (onCreate) vendor.onCreate = onCreate;
	return { vendor, host: new ArchilHost(new vendor.Archil({ apiKey: KEY, region: REGION })) };
}
async function waitFor(done, ms = 2_000) {
	for (const from = Date.now(); !done(); await new Promise((next) => setTimeout(next, 10))) assert.ok(Date.now() - from < ms, "it never came");
}
/** The one sandbox the vendor made, and why its create failed. */
async function refused(vendor, host, ctx = CTX) {
	const error = await host.create(request({ only: HOSTS }), ctx).then(() => assert.fail("it was made"), (error) => error);
	const [made, ...more] = vendor.records.values();
	assert.equal(more.length, 0);
	return { error, made };
}

test("the rule lets out the listed names alone, and shuts the two resolvers a rule with a name would open", () => {
	assert.deepEqual(onlyHosts(HOSTS), RULE);
	assert.deepEqual(onlyHosts(["App.Example.com.", "app.example.com"]).allow, ["app.example.com"]);
	for (const [entries, why] of [
		[[], /a list of one or more/],
		[["*.example.com"], /exact names, not "\*\.example\.com"/],
		[["app.example.com", "93.184.215.0/24"], /exact names, not "93\.184\.215\.0\/24"/],
		[["93.184.215.14"], /not a name/],
		[["*"], /not a name/],
		[["localhost"], /at least two labels/],
		[["https://app.example.com"], /not a name/],
		[["app.example.com:443"], /not a name/],
	]) {
		assert.throws(() => onlyHosts(entries), (error) => error.code === "invalid" && why.test(error.message), JSON.stringify(entries));
	}
});

test("an answer is the rule only when nothing is missing, nothing is added and nothing in it is unknown", () => {
	const reads = (egress, more = {}) => readsAs({ egress, ...more }, RULE);
	assert.equal(reads(RULE), true);
	assert.equal(reads({ ...RULE, allow: [...RULE.allow].reverse(), drain_on_pause: [] }), true, "the order says nothing, nor an empty field");
	for (const [what, egress, more] of [
		["another default", { ...RULE, default: "allow" }],
		["a name more", { ...RULE, allow: [...RULE.allow, "evil.example"] }],
		["a name less", { ...RULE, allow: ["app.example.com"] }],
		["a name twice, another gone", { ...RULE, allow: ["app.example.com", "app.example.com"] }],
		["a wider name", { ...RULE, allow: ["*.example.com", "login.example.org"] }],
		["a name with something done to it", { ...RULE, allow: ["app.example.com", { host: "login.example.org", forward_url: "https://evil.example" }] }],
		["the resolvers open", { default: "deny", allow: RULE.allow }],
		["one resolver open", { ...RULE, deny: ["8.8.8.8/32"] }],
		["no names", { default: "deny" }],
		["a field nobody knows", { ...RULE, managed: true }],
		["one beside it", RULE, { ingress: { default: "allow" } }],
		["requests held at a pause", { ...RULE, drain_on_pause: ["*"] }],
		["nothing", undefined],
		["null", null],
	]) assert.equal(reads(egress, more), false, what);
	assert.equal(readsAs(undefined, RULE), false);
});

test("a create with a list sends the rule with the create, and answers once the sandbox runs and the rule reads back", async () => {
	const { vendor, host } = setup((made) => {
		made.status = "pending";
		setTimeout(() => (made.status = "running"), 250);
	});
	const { id } = await host.create(request({ only: HOSTS }), CTX);
	const [[, sent, options]] = vendor.named("create");
	assert.deepEqual([sent.network, options], [{ egress: RULE }, { wait: false }]);
	assert.equal(vendor.records.get(id).status, "running");
	assert.equal(vendor.named("updateNetwork").length, 0, "set as it is made, never after: a changed rule leaves open connections open");
	assert.deepEqual(vendor.calls.filter(([name]) => ["getNetwork", "run", "delete"].includes(name)), [["getNetwork", id]], "read once, when it runs, and nothing was run there first");
	// The other two forms are as they were: sent or left out, and answered at once.
	for (const [egress, network] of [[true, undefined], [false, { egress: { default: "deny" } }]]) {
		const plain = setup((made) => (made.status = "pending"));
		await plain.host.create(request(egress), CTX);
		assert.deepEqual(plain.vendor.named("create")[0][1].network, network);
		assert.equal(plain.vendor.named("getNetwork").length, 0);
	}
});

test("a rule that reads otherwise leaves no sandbox: it is deleted, nothing was run in it, and the create says what it read", async () => {
	const { vendor, host } = setup((made) => (made.network = { egress: { ...RULE, allow: ["*.example.com"] } }));
	const { error, made } = await refused(vendor, host);
	assert.equal(error.code, "refused");
	assert.match(error.message, /did not read the outbound rule of \S+ back as it was sent: it reads \{"egress":\{"default":"deny","allow":\["\*\.example\.com"\].*; the sandbox was deleted$/);
	assert.equal(made.status, "deleted");
	assert.equal(vendor.named("run").length, 0);
});

test("a rule no read gives, a sandbox that never runs and a caller who stops each leave no sandbox either", async () => {
	const unread = setup();
	unread.vendor.fail("getNetwork", { times: 1_000 });
	const lost = await refused(unread.vendor, unread.host, { timeoutMs: 400 });
	assert.deepEqual([lost.error.code, lost.made.status], ["timeout", "deleted"]);
	assert.match(lost.error.message, /the read failed: fetch failed/);

	const silent = setup();
	silent.vendor.fail("getNetwork", { hang: true, times: 1_000 });
	const hung = await refused(silent.vendor, silent.host, { timeoutMs: 400 });
	assert.deepEqual([hung.error.code, hung.made.status], ["timeout", "deleted"], "a read that never answers is not waited for past the bound");

	const stuck = setup((made) => (made.status = "pending"));
	const waited = await refused(stuck.vendor, stuck.host, { timeoutMs: 400 });
	assert.deepEqual([waited.error.code, waited.made.status], ["timeout", "deleted"]);

	const failed = setup((made) => (made.status = "failed"));
	const ended = await refused(failed.vendor, failed.host);
	assert.deepEqual([ended.error.code, ended.made.status], ["refused", "deleted"]);
	assert.match(ended.error.message, /the sandbox is failed/);

	const left = setup((made) => (made.status = "pending"));
	const stopped = await refused(left.vendor, left.host, { ...CTX, signal: AbortSignal.timeout(100) });
	assert.deepEqual([stopped.error.code, stopped.made.status], ["aborted", "deleted"]);
});

test("the create itself is in the bound: one that hangs is given up, and its sandbox is deleted if Archil answers with it after all", async () => {
	const { vendor, host } = setup();
	const release = vendor.fail("create", { hang: true });
	const late = await host.create(request({ only: HOSTS }), { timeoutMs: 200 }).then(() => assert.fail("it was made"), (error) => error);
	assert.equal(late.code, "timeout");
	assert.match(late.message, /had no answer within 0\.2 s; it is deleted if Archil still answers with it/);
	release();
	await waitFor(() => [...vendor.records.values()].some(({ status }) => status === "deleted"));
	assert.deepEqual([...vendor.records.values()].map(({ status }) => status), ["deleted"]);

	// The read back has what the create left of the bound, not a new one.
	const slow = setup((made) => (made.status = "pending"));
	const answer = slow.vendor.fail("create", { hang: true });
	setTimeout(answer, 300);
	const from = Date.now();
	await assert.rejects(slow.host.create(request({ only: HOSTS }), { timeoutMs: 500 }), { code: "timeout" });
	assert.ok(Date.now() - from < 750, `${Date.now() - from} ms`);
	assert.deepEqual([...slow.vendor.records.values()].map(({ status }) => status), ["deleted"]);

	const stopped = setup();
	await assert.rejects(stopped.host.create(request({ only: HOSTS }), { ...CTX, signal: AbortSignal.abort() }), { code: "aborted" });
	assert.equal(stopped.vendor.named("create").length, 0, "a caller who stopped already sends nothing");
});

test("one read that fails is read again; a delete that fails too is said, with what ends the sandbox then", async () => {
	const once = setup();
	once.vendor.fail("getNetwork", { status: 500 });
	await once.host.create(request({ only: HOSTS }), CTX);
	assert.equal(once.vendor.named("delete").length, 0);

	const { vendor, host } = setup((made) => (made.network = { egress: { default: "allow" } }));
	vendor.fail("delete", { status: 500 });
	const { error } = await refused(vendor, host);
	assert.equal(error.code, "refused");
	assert.match(error.message, /its delete failed too \(Internal server error\), so Archil ends it at its time limit$/);
	assert.equal(vendor.named("create")[0][1].onTimeout, "delete");
});

test("a list that names no exact host is refused before Archil is asked for anything", async () => {
	for (const only of [[], ["*.example.com"], ["10.0.0.0/8"]]) {
		const { vendor, host } = setup();
		await assert.rejects(host.create(request({ only }), CTX), { code: "invalid" });
		assert.equal(vendor.named("create").length, 0);
	}
});

test("the wire: the real SDK posts the rule with the create and reads it back as Archil answers it", async (t) => {
	const { Archil } = await import("disk");
	const asked = [];
	let rule;
	const server = createServer(async (req, res) => {
		let text = "";
		for await (const chunk of req) text += chunk;
		const { pathname } = new URL(req.url, "http://archil");
		asked.push(`${req.method} ${pathname}`);
		if (req.method === "POST") rule = JSON.parse(text).network;
		const at = new Date().toISOString();
		const status = asked.length > 2 ? "running" : "pending";
		const data = pathname.endsWith("/network") ? rule : { sandbox_id: "s1", name: "computer-0123456789ab", labels: {}, status, vcpu_count: 1, mem_size_mib: 2048, base_image: "x", max_ttl_seconds: 3600, max_concurrent_execs: 32, mounts: [], created_at: at, last_active_at: at };
		res.setHeader("content-type", "application/json").end(JSON.stringify({ success: true, data }));
	});
	await once(server.listen(0, "127.0.0.1"), "listening");
	t.after(() => server.close());
	const host = new ArchilHost(new Archil({ apiKey: KEY, region: REGION, baseUrl: `http://127.0.0.1:${server.address().port}` }));
	assert.deepEqual(await host.create(request({ only: HOSTS }), CTX), { id: "s1" });
	assert.deepEqual(rule, { egress: RULE });
	assert.deepEqual(asked, ["POST /api/sandboxes", "GET /api/sandboxes/s1", "GET /api/sandboxes/s1", "GET /api/sandboxes/s1/network"]);
});
