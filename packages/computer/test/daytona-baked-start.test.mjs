// Daytona's built bake (MachineBake.build) and the create that starts from it, against an injected fetch alone: the
// image built by Daytona's declarative build FROM the spec's snapshot's own digest-pinned image with the daemon and
// baked-start in it (push access, one S3 put of the context, POST /snapshots, its state polled); the hook's find,
// images and forget on /snapshots, and the warm pool it keeps on its own bake's snapshot alone (warmPool); the create
// with no env, so a pool may serve it, and the machine its POST answers; a whole command in one process/execute (run);
// and the bridge's first line written before the log stream opens (Daytona's session log is a file read from its
// start: session/execute.go:51 creates it before the command runs, session/log.go:43 opens it on each upgrade,
// util/log_reader.go:15-26 reads from offset 0; daytonaio/daytona@b5a5d9e7). Nothing reaches the network.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bakeDockerfile } from "../dist/daytona-bake.js";
import { DaytonaProvider } from "../dist/daytona.js";
import { AttachHub, MemoryMachineTokens } from "../dist/index.js";
import { DAYTONA } from "../dist/descriptors/daytona.js";
import { bakedStart, shellLine } from "../dist/hosted/scripts.js";
import { untar } from "../dist/tar.js";

const KEY = "daytona_fake_computer_key_0123456789";
const API = "https://api.daytona.test/api";
const STORAGE = "https://storage.daytona.test";
const TOOLBOX = "https://proxy.daytona.test/toolbox";
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, mountMs: 2_000, retryMs: 1 };
const DIGEST = `registry.daytona.test/daytona/agentrun-box@sha256:${"a".repeat(64)}`;
const PUSH = { storageUrl: STORAGE, accessKey: "fake-test-key", secret: "not-a-secret/fake+storage", sessionToken: "not-a-secret-session-token", bucket: "daytona-volume-builds", region: "us-east-1", organizationId: "org-0001" };
const NAME = "agentrun-seed-0123abcd-456789abcdef";
const DAEMON_BYTES = Buffer.from("a stand-in for computerd, linux/amd64\n");
const SHA256 = createHash("sha256").update(DAEMON_BYTES).digest("hex");
const SCRIPT = bakedStart();
const SCRIPT_SHA = createHash("sha256").update(SCRIPT).digest("hex");
const ENTRY = { path: "/opt/agentrun/baked-start", script: SCRIPT };
const CALL = { timeoutMs: 5_000 };

const dir = mkdtempSync(join(tmpdir(), "computer-daytona-built-"));
const DAEMON = join(dir, "computerd");
writeFileSync(DAEMON, DAEMON_BYTES);
const stray = [];
const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
before(() => {
	globalThis.fetch = async (url) => {
		stray.push(["fetch", String(url)]);
		throw new Error("a test reached the global fetch");
	};
	globalThis.WebSocket = function WebSocket(url) {
		stray.push(["WebSocket", String(url)]);
		throw new Error("a test reached the global WebSocket");
	};
});
after(() => {
	globalThis.fetch = real.fetch;
	globalThis.WebSocket = real.WebSocket;
	rmSync(dir, { recursive: true, force: true });
	assert.deepEqual(stray, [], "no request ever left for a real host");
});

/**
 * A fetch that records every request (its body as bytes or JSON) and answers it from `routes`, "<METHOD> <host><path>"
 * or "<METHOD> <path>" to a reply ({ status, body }) or a function of the request; anything else 401.
 */
function recorder(routes = {}) {
	const requests = [];
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		const raw = init.body;
		const body = typeof raw === "string" ? JSON.parse(raw) : raw === undefined ? undefined : Buffer.from(raw);
		const request = { method: init.method, url: String(url), host: at.host, path: at.pathname, query: at.searchParams, headers: { ...(init.headers ?? {}) }, redirect: init.redirect, body };
		requests.push(request);
		const route = routes[`${init.method} ${at.host}${at.pathname}`] ?? routes[`${init.method} ${at.pathname}`];
		const reply = typeof route === "function" ? route(request) : (route ?? { status: 401, body: { statusCode: 401, message: "Invalid credentials" } });
		const status = reply.status ?? 200;
		return new Response(reply.body === undefined || status === 204 ? null : JSON.stringify(reply.body), { status, headers: { "content-type": "application/json" } });
	};
	return { requests, fetch };
}

const provider = (fetch, options = {}) => new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch, timeouts: TIMEOUTS, pause: async () => {}, ...options });
const base = (fields = {}) => ({ id: "snap-base", name: "agentrun-debian", imageName: DIGEST, state: "active", cpu: 2, gpu: 0, mem: 4, disk: 10, entrypoint: ["sleep", "infinity"], ...fields });
const snapshot = (fields = {}) => ({ id: "snap-built", name: NAME, imageName: "", state: "active", cpu: 2, gpu: 0, mem: 4, disk: 10, ...fields });
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
/** What a build or a find of the bake answers: its name, and the snapshot's id as this build's own (BakedImage.build). */
const BUILT = { image: NAME, build: "snap-built" };
/** A log stream that opens at once and sends nothing. */
const opening = () => {
	const listeners = {};
	queueMicrotask(() => listeners.open?.({}));
	return { binaryType: "", addEventListener: (type, listener) => (listeners[type] = listener), close: () => listeners.close?.({ code: 1000 }) };
};
const buildReq = (image = "agentrun-debian") => ({ name: NAME, image, daemon: new Uint8Array(DAEMON_BYTES), sha256: SHA256, entrypoint: ENTRY });

/** A build's routes: the base snapshot, push access, the put, the POST, and the built snapshot read `states` in turn. */
function buildRoutes({ states = ["pending", "building", "active"], post } = {}) {
	const left = [...states];
	return {
		"GET /api/snapshots/agentrun-debian": { body: base() },
		"GET /api/object-storage/push-access": { body: PUSH },
		[`PUT storage.daytona.test/daytona-volume-builds/${PUSH.organizationId}`]: { status: 200 },
		"POST /api/snapshots": post ?? ((request) => ({ body: snapshot({ state: "pending", buildInfo: { dockerfileContent: request.body.buildInfo.dockerfileContent } }) })),
		[`GET /api/snapshots/${NAME}`]: () => ({ body: snapshot({ state: left.length > 1 ? left.shift() : left[0] }) }),
		[`DELETE /api/snapshots/snap-built`]: { status: 200 },
	};
}

/** The put's route is by path prefix: the tar's hash is in it. */
function withPut(routes) {
	const rec = recorder(routes);
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		if (init.method === "PUT" && at.host === "storage.daytona.test" && at.pathname.startsWith(`/${PUSH.bucket}/${PUSH.organizationId}/`)) {
			rec.requests.push({ method: "PUT", url: String(url), host: at.host, path: at.pathname, headers: { ...init.headers }, redirect: init.redirect, body: Buffer.from(init.body) });
			return new Response(null, { status: 200 });
		}
		return rec.fetch(url, init);
	};
	return { requests: rec.requests, fetch };
}

test("Daytona bakes on exec alone: a hook with build, find, images and forget, no snapshot of a machine; its scope a hash of the API, target and key, never the key; names are unique", () => {
	const { fetch } = recorder();
	const exec = provider(fetch).host;
	assert.equal(typeof exec.bake?.build, "function");
	assert.equal(typeof exec.bake.find, "function");
	assert.equal(typeof exec.bake.images, "function");
	assert.equal(typeof exec.bake.forget, "function");
	assert.equal(exec.bake.snapshot, undefined, "no seed machine is ever snapshotted");
	assert.equal(exec.facts.uniqueNames, true, "Daytona refuses a sandbox name it holds (409)");
	assert.match(exec.bake.scope, /^[0-9a-f]{64}$/);
	assert.equal(exec.bake.scope.includes(KEY), false);
	assert.equal(exec.bake.scope, createHash("sha256").update(`daytona\n${API}\n\n${KEY}`).digest("hex"));
	assert.notEqual(provider(fetch, { apiKey: `${KEY}x` }).host.bake.scope, exec.bake.scope, "another key, another scope");
	assert.notEqual(provider(fetch, { target: "eu" }).host.bake.scope, exec.bake.scope, "another target, another scope");
	const dial = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch, timeouts: TIMEOUTS, connect: "dial", dial: { url: "http://127.0.0.1:8080", tokens: new MemoryMachineTokens(), hub: new AttachHub({ helloMs: 1_000 }) } });
	assert.equal(dial.host.bake, undefined, "dial: no bake (its desktop starts by agentrun-dial)");
});

test("a build: the base snapshot read, push access, one signed put of the context (the daemon and baked-start, root's, 0755), then POST /snapshots with a five-line Dockerfile FROM the base's digest, polled to active", async () => {
	const { requests, fetch } = withPut(buildRoutes());
	const built = await provider(fetch).host.bake.build(buildReq(), CALL);
	assert.deepEqual(built, BUILT);
	const order = requests.map(({ method, host, path }) => `${method} ${host === "storage.daytona.test" ? "storage" : path}`);
	assert.deepEqual(order.slice(0, 4), ["GET /api/snapshots/agentrun-debian", "GET /api/object-storage/push-access", "PUT storage", "POST /api/snapshots"]);
	assert.ok(order.slice(4).every((one) => one === `GET /api/snapshots/${NAME}`), order.join(", "));
	assert.equal(order.length, 7, "polled until active");
	const put = requests.find(({ method }) => method === "PUT");
	const hash = createHash("sha256").update(put.body).digest("hex").slice(0, 32);
	assert.equal(put.path, `/${PUSH.bucket}/${PUSH.organizationId}/${hash}/context.tar`);
	assert.equal(put.redirect, "error");
	assert.match(put.headers.authorization, /^AWS4-HMAC-SHA256 Credential=fake-test-key\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
	assert.equal(Object.values(put.headers).some((value) => String(value).includes(KEY)), false, "the storage never sees the Daytona key");
	const entries = untar(put.body).map(({ name, type, mode, body }) => ({ name, type, mode, body: Buffer.from(body ?? []) }));
	assert.deepEqual(
		entries.map(({ name, type, mode }) => [name, type, mode]),
		[
			["computerd", "file", 0o755],
			["baked-start", "file", 0o755],
		],
	);
	assert.deepEqual(entries[0].body, DAEMON_BYTES);
	assert.equal(entries[1].body.toString("utf8"), SCRIPT);
	for (const request of requests.filter(({ host }) => host === "api.daytona.test")) {
		assert.equal(request.headers.Authorization, `Bearer ${KEY}`);
		const sent = JSON.stringify(request.body ?? "");
		for (const secret of [PUSH.secret, PUSH.sessionToken, PUSH.accessKey]) assert.equal(sent.includes(secret), false, "Daytona is never sent the storage keys");
	}
	const posted = requests.find(({ method, path }) => method === "POST" && path === "/api/snapshots").body;
	assert.deepEqual(posted.buildInfo.dockerfileContent.split("\n").filter(Boolean), [
		`FROM ${DIGEST}`,
		"COPY computerd /opt/agentrun/computerd",
		"COPY baked-start /opt/agentrun/baked-start",
		`RUN p=; [ "$(id -u)" = 0 ] || p="sudo -n"; printf '%s  %s\\n' ${SHA256} /opt/agentrun/computerd ${SCRIPT_SHA} /opt/agentrun/baked-start | sha256sum -c - && $p chown 0:0 /opt/agentrun /opt/agentrun/computerd /opt/agentrun/baked-start && $p chmod 0755 /opt/agentrun /opt/agentrun/computerd /opt/agentrun/baked-start`,
		'ENTRYPOINT ["sh", "/opt/agentrun/baked-start"]',
	]);
	assert.deepEqual(posted.buildInfo.contextHashes, [hash]);
	assert.equal(posted.name, NAME);
	// The Dockerfile's ENTRYPOINT is the image's: Daytona refuses an entrypoint field beside a build (400 "Cannot specify
	// an entrypoint when using a build info entry", read live 12-03).
	assert.equal("entrypoint" in posted, false, "no entrypoint field beside buildInfo");
	assert.equal(posted.cpu, 2);
	assert.equal(posted.memory, 4);
	assert.equal(posted.disk, 10);
	assert.equal("regionId" in posted, false, "no target, no region");
});

test("a base image whose USER is not root still bakes: the build's chown and chmod go through passwordless sudo, as a create's install does; as root, straight", () => {
	const run = bakeDockerfile(DIGEST, SHA256, SCRIPT_SHA, "/opt/agentrun/baked-start")
		.split("\n")
		.find((line) => line.startsWith("RUN "))
		.slice("RUN ".length);
	for (const [uid, want] of [
		["1000", ["sudo -n chown 0:0 /opt/agentrun /opt/agentrun/computerd /opt/agentrun/baked-start", "sudo -n chmod 0755 /opt/agentrun /opt/agentrun/computerd /opt/agentrun/baked-start"]],
		["0", ["chown 0:0 /opt/agentrun /opt/agentrun/computerd /opt/agentrun/baked-start", "chmod 0755 /opt/agentrun /opt/agentrun/computerd /opt/agentrun/baked-start"]],
	]) {
		// The build's own shell, with id, sudo, chown, chmod and sha256sum stood in for: each writes what it was asked.
		const dir = mkdtempSync(join(tmpdir(), "bake-run-"));
		try {
			const log = join(dir, "log");
			const shim = (name, body) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
			shim("id", `echo ${uid}`);
			shim("sudo", `echo "sudo $*" >> "${log}"; [ "$1" = -n ] && shift; exec "$@"`);
			shim("chown", `echo "chown $*" >> "${log}"`);
			shim("chmod", `echo "chmod $*" >> "${log}"`);
			shim("sha256sum", "cat > /dev/null");
			const ran = spawnSync("/bin/sh", ["-c", run], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: "utf8" });
			assert.equal(ran.status, 0, ran.stderr);
			const lines = readFileSync(log, "utf8").trim().split("\n");
			const asked = uid === "0" ? lines : lines.filter((line) => line.startsWith("sudo "));
			assert.deepEqual(asked, want, `uid ${uid}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("a build from a base that is not pinned to a digest, not active, or Daytona's default is unsupported, before push access is asked", async () => {
	for (const [image, fields] of [
		["agentrun-debian", { imageName: "registry.daytona.test/daytona/agentrun-box:latest" }],
		["agentrun-debian", { imageName: "" }],
		["agentrun-debian", { state: "inactive" }],
		["default", {}],
	]) {
		const { requests, fetch } = withPut({ ...buildRoutes(), "GET /api/snapshots/agentrun-debian": { body: base(fields) } });
		const thrown = await provider(fetch)
			.host.bake.build(buildReq(image), CALL)
			.then(
				() => assert.fail("must throw"),
				(error) => error,
			);
		assert.equal(thrown.code, "unsupported", `${image} ${JSON.stringify(fields)}: ${thrown.message}`);
		assert.equal(
			requests.some(({ path }) => path === "/api/object-storage/push-access"),
			false,
			"no push access asked",
		);
	}
});

test("a build whose name Daytona holds (409) polls that snapshot; one whose build fails is deleted and throws vendor in Daytona's state", async () => {
	const taken = withPut(buildRoutes({ post: { status: 409, body: { statusCode: 409, message: "Snapshot with name already exists" } } }));
	assert.deepEqual(await provider(taken.fetch).host.bake.build(buildReq(), CALL), BUILT);
	const failed = withPut(buildRoutes({ states: ["building", "build_failed"] }));
	const thrown = await provider(failed.fetch)
		.host.bake.build(buildReq(), CALL)
		.then(
			() => assert.fail("must throw"),
			(error) => error,
		);
	assert.equal(thrown.code, "vendor");
	assert.match(thrown.message, /build_failed/);
	assert.ok(failed.requests.some(({ method, path }) => method === "DELETE" && path === "/api/snapshots/snap-built"));
});

test("find: an active snapshot is the image; an inactive one is activated and none for now; a failed one deleted; none named, none", async () => {
	const cases = [
		[{ body: snapshot() }, BUILT, []],
		[{ body: snapshot({ state: "inactive" }) }, undefined, ["POST /api/snapshots/snap-built/activate"]],
		[{ body: snapshot({ state: "error" }) }, undefined, ["DELETE /api/snapshots/snap-built"]],
		[{ body: snapshot({ state: "build_failed" }) }, undefined, ["DELETE /api/snapshots/snap-built"]],
		[{ body: snapshot({ state: "building" }) }, undefined, []],
		[{ status: 404, body: { statusCode: 404, message: "Snapshot not found" } }, undefined, []],
	];
	for (const [reply, expected, calls] of cases) {
		const { requests, fetch } = recorder({ [`GET /api/snapshots/${NAME}`]: reply, "POST /api/snapshots/snap-built/activate": { body: snapshot() }, "DELETE /api/snapshots/snap-built": { status: 200 } });
		assert.deepEqual(await provider(fetch).host.bake.find(NAME, CALL), expected, JSON.stringify(reply));
		assert.deepEqual(
			requests.slice(1).map(({ method, path }) => `${method} ${path}`),
			calls,
		);
	}
});

test("images: every page of /snapshots by the prefix, held to names that start with it (Daytona's name filter is a substring), each with its last use", async () => {
	const pages = [
		{ items: [snapshot({ id: "s1", name: "agentrun-seed-0123abcd-111111111111", lastUsedAt: "2026-11-01T00:00:00.000Z" }), snapshot({ id: "s2", name: "x-agentrun-seed-0123abcd-222222222222" })], total: 3, page: 1, totalPages: 2 },
		{ items: [snapshot({ id: "s3", name: "agentrun-seed-0123abcd-333333333333", lastUsedAt: null, createdAt: "2026-10-01T00:00:00.000Z" })], total: 3, page: 2, totalPages: 2 },
	];
	const { requests, fetch } = recorder({ "GET /api/snapshots": (request) => ({ body: pages[Number(request.query.get("page")) - 1] }) });
	const listed = await provider(fetch).host.bake.images("agentrun-seed-0123abcd-", CALL);
	assert.deepEqual(listed, [
		{ image: "s1", name: "agentrun-seed-0123abcd-111111111111", lastUsedAt: new Date("2026-11-01T00:00:00.000Z"), lastUseOf: "use" },
		{ image: "s3", name: "agentrun-seed-0123abcd-333333333333", lastUsedAt: new Date("2026-10-01T00:00:00.000Z"), lastUseOf: "making" },
	]);
	assert.equal(requests.some(({ path }) => path === "/api/sandbox" || path === "/api/warm-pools"), false, "no use asked for: no sandbox or pool read");
	assert.deepEqual(
		requests.map(({ query }) => [query.get("name"), query.get("page")]),
		[
			["agentrun-seed-0123abcd-", "1"],
			["agentrun-seed-0123abcd-", "2"],
		],
	);
});

test("images { use: true }: each snapshot's sandboxes (GET /sandbox, any label, every page; destroyed ones not counted, stopped and archived ones counted) and warm pools (GET /warm-pools), by name or id; a read that fails, is not a page, runs past 50 pages, or meets a sandbox naming no snapshot answers the listing with no use read and says why on onNote", async () => {
	const snaps = { items: ["111111111111", "222222222222", "333333333333", "444444444444", "555555555555"].map((tail, i) => snapshot({ id: `s${i + 1}`, name: `agentrun-seed-0123abcd-${tail}`, lastUsedAt: "2026-11-01T00:00:00.000Z" })), totalPages: 1 };
	const sandboxPages = {
		"": { items: [{ id: "a", state: "started", snapshot: "agentrun-seed-0123abcd-111111111111" }, { id: "b", state: "destroyed", snapshot: "agentrun-seed-0123abcd-222222222222" }, { id: "c", state: "archived", snapshot: "s4" }], nextCursor: "c2" },
		c2: { items: [{ id: "d", state: "stopped", snapshot: "agentrun-seed-0123abcd-111111111111" }], nextCursor: "" },
	};
	const pools = [{ id: "p1", snapshot: "agentrun-seed-0123abcd-333333333333", pool: 0, target: "us" }];
	const routes = (sandbox) => ({ "GET /api/snapshots": { body: snaps }, "GET /api/sandbox": sandbox, "GET /api/warm-pools": { body: pools } });
	const { requests, fetch } = recorder(routes((request) => ({ body: sandboxPages[request.query.get("cursor") ?? ""] })));
	const listed = await provider(fetch).host.bake.images("agentrun-seed-", CALL, { use: true });
	assert.deepEqual(
		listed.map(({ image, inUse, sandboxes, pools: pooled }) => [image, inUse, sandboxes, pooled]),
		[
			["s1", true, 2, 0],
			["s2", false, 0, 0],
			["s3", true, 0, 1],
			["s4", true, 1, 0],
			["s5", false, 0, 0],
		],
	);
	assert.deepEqual(requests.filter(({ path }) => path === "/api/sandbox").map(({ query }) => [query.get("labels"), query.get("cursor")]), [[null, null], [null, "c2"]], "no label filter, every page");
	for (const [what, sandbox, words, poolsAnswer] of [
		["a failed listing", { status: 403, body: { message: "Forbidden" } }, /Forbidden|403/],
		["not a page", { body: { nope: true } }, /not a page of sandboxes/],
		["a sandbox naming no snapshot", { body: { items: [{ id: "x", state: "started" }] } }, /the sandbox x names no snapshot/],
		["past 50 pages", { body: { items: [], nextCursor: "more" } }, /past 50 pages/],
		["a pool naming no snapshot", { body: { items: [] } }, /the pool p9 names no snapshot/, [{ id: "p9", pool: 1, target: "us" }]],
	]) {
		const notes = [];
		const failing = recorder({ ...routes(sandbox), ...(poolsAnswer === undefined ? {} : { "GET /api/warm-pools": { body: poolsAnswer } }) });
		const unread = await provider(failing.fetch, { onNote: (note) => notes.push(note) }).host.bake.images("agentrun-seed-", CALL, { use: true });
		assert.equal(unread.length, 5, what);
		assert.equal(unread.some((one) => "inUse" in one), false, `${what}: no use read, so no other group's is swept`);
		assert.ok(notes.some(({ note }) => note.startsWith("the use of the baked images was not read") && words.test(note)), `${what}: ${JSON.stringify(notes)}`);
	}
});

test("forget deletes a bake's snapshot by its id, and refuses any name not shaped as a bake's: never agentrun-box-*, a documents or GPU snapshot", async () => {
	const { requests, fetch } = recorder({ [`GET /api/snapshots/${NAME}`]: { body: snapshot() }, "DELETE /api/snapshots/snap-built": { status: 200 } });
	await provider(fetch).host.bake.forget(NAME, CALL);
	assert.deepEqual(
		requests.map(({ method, path }) => `${method} ${path}`),
		[`GET /api/snapshots/${NAME}`, "DELETE /api/snapshots/snap-built"],
	);
	for (const name of ["agentrun-box-91bc4d1eed97", "agentrun-documents-91bc4d1eed97", "agentrun-archil-gpu-h100-91bc4d1eed97", "agentrun-debian", `${NAME}-x`]) {
		const held = recorder({ [`GET /api/snapshots/${name}`]: { body: snapshot({ id: "snap-other", name }) }, "DELETE /api/snapshots/snap-other": { status: 200 } });
		await assert.rejects(provider(held.fetch).host.bake.forget(name, CALL), /not a bake's/, name);
		assert.equal(
			held.requests.some(({ method }) => method === "DELETE"),
			false,
			`${name}: nothing deleted`,
		);
	}
	const gone = recorder({ [`GET /api/snapshots/${NAME}`]: { status: 404, body: { statusCode: 404, message: "Snapshot not found" } } });
	await provider(gone.fetch).host.bake.forget(NAME, CALL);
});

test("create: no env of ours (a pool serves only a create with none), the machine is read from the POST's answer, and its toolbox URL with it: no GET of the sandbox before its first command", async () => {
	const created = { id: "sb-0001", name: "computer-0123456789ab", state: "started", labels: { "agentrun.computer": "1" }, toolboxProxyUrl: TOOLBOX, createdAt: "2026-12-03T00:00:00.000Z", autoDestroyAt: "2026-12-03T00:10:00.000Z", cpu: 2, memory: 4, disk: 10 };
	const { requests, fetch: answered } = recorder({ "POST /api/sandbox": { body: created }, "POST /toolbox/sb-0001/process/session": { body: {} } });
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		if (init.method === "POST" && at.pathname.endsWith("/exec")) return new Response(JSON.stringify({ cmdId: "cmd-1" }), { status: 200 });
		if (init.method === "DELETE") return new Response(null, { status: 204 });
		return answered(url, init);
	};
	const host = provider(fetch, { webSocket: opening }).host;
	const answer = await host.create({ name: created.name, image: NAME, labels: { "agentrun.computer": "1" }, lifetimeMs: 600_000, egress: false, backstopAt: "2026-12-03T00:15:00.000Z" }, CALL);
	assert.equal(answer.id, "sb-0001");
	assert.equal(answer.machine.id, "sb-0001");
	assert.equal(answer.machine.state, "running");
	assert.deepEqual(answer.machine.createdAt, new Date(created.createdAt));
	const post = requests.find(({ method, path }) => method === "POST" && path === "/api/sandbox");
	assert.deepEqual(post.body.env, {}, "no env: a warm pool serves only a create with none (CreateWarmPool, api.json)");
	assert.equal(post.body.snapshot, NAME);
	const proc = await host.exec("sb-0001", ["computerd", "stdio"], CALL);
	await proc.kill();
	assert.equal(
		requests.some(({ method, path }) => method === "GET" && path === "/api/sandbox/sb-0001"),
		false,
		"the toolbox URL came with the POST's answer",
	);
});

test("the bridge's first line is written before its log stream opens: exec answers once the command runs, and the stream (a file read from its start) gives what came before", async () => {
	const order = [];
	let open;
	const sandbox = { id: "sb-0001", name: "computer-0123456789ab", state: "started", labels: {}, toolboxProxyUrl: TOOLBOX };
	const rec = recorder({ "GET /api/sandbox/sb-0001": { body: sandbox }, "POST /toolbox/sb-0001/process/session": { body: {} } });
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		if (init.method === "POST" && at.pathname.endsWith("/exec")) {
			order.push("exec");
			return new Response(JSON.stringify({ cmdId: "cmd-1" }), { status: 200 });
		}
		if (init.method === "POST" && at.pathname.endsWith("/command/cmd-1/input")) {
			order.push(`input ${JSON.parse(init.body).data.trim()}`);
			return new Response(null, { status: 204 });
		}
		if (init.method === "DELETE") return new Response(null, { status: 204 });
		return rec.fetch(url, init);
	};
	const webSocket = () => {
		const listeners = {};
		order.push("socket");
		open = () => {
			order.push("open");
			listeners.open?.({});
		};
		return { binaryType: "", addEventListener: (type, listener) => (listeners[type] = listener), close: () => listeners.close?.({ code: 1000 }) };
	};
	const host = provider(fetch, { webSocket }).host;
	const proc = await host.exec("sb-0001", ["computerd", "stdio"], CALL);
	assert.deepEqual(order, ["exec", "socket"], "exec answered with the stream asked for, not open");
	await proc.write(Buffer.from('{"hello":1}\n'));
	assert.deepEqual(order, ["exec", "socket", 'input {"hello":1}'], "written before the open");
	open();
	assert.deepEqual(order.at(-1), "open");
	await proc.kill();
});

test("a bridge whose log stream never opens ends as a failure within its bound, never hanging its reader", async () => {
	const sandbox = { id: "sb-0001", name: "computer-0123456789ab", state: "started", labels: {}, toolboxProxyUrl: TOOLBOX };
	const rec = recorder({ "GET /api/sandbox/sb-0001": { body: sandbox }, "POST /toolbox/sb-0001/process/session": { body: {} } });
	const fetch = async (url, init = {}) => {
		const at = new URL(url);
		if (init.method === "POST" && at.pathname.endsWith("/exec")) return new Response(JSON.stringify({ cmdId: "cmd-1" }), { status: 200 });
		if (init.method === "DELETE") return new Response(null, { status: 204 });
		if (init.method === "GET" && /\/process\/session\/[^/]+$/.test(at.pathname)) return new Response(JSON.stringify({ commands: [{ id: "cmd-1" }] }), { status: 200 });
		return rec.fetch(url, init);
	};
	const webSocket = () => ({ binaryType: "", addEventListener: () => {}, close: () => {} });
	const host = provider(fetch, { webSocket }).host;
	const began = Date.now();
	const proc = await host.exec("sb-0001", ["computerd", "stdio"], { timeoutMs: 200 });
	// framedExec: a stream that broke fails wait() in its words (ExecPieces.events); it never hangs.
	await assert.rejects(proc.wait(), /opening the log stream did not answer within 0\.2 s/);
	assert.ok(Date.now() - began < 2_000, `${Date.now() - began} ms`);
});

test("run: a whole command is one POST of process/execute, its line piped to the shell with no input after it, bounded in seconds; its output whole, as stdout; never retried", async () => {
	const sandbox = { id: "sb-0001", name: "computer-0123456789ab", state: "started", labels: {}, toolboxProxyUrl: TOOLBOX };
	const argv = ["sh", "-c", "echo \"sha256 $1\"; exit 7", "sh", "it's"];
	const answered = recorder({ "GET /api/sandbox/sb-0001": { body: sandbox }, "POST /toolbox/sb-0001/process/execute": { body: { exitCode: 7, result: "sha256 it's\nwords\n" } } });
	const host = provider(answered.fetch).host;
	assert.equal(typeof host.run, "function");
	assert.deepEqual(await host.run("sb-0001", argv, { timeoutMs: 4_500 }), { exitCode: 7, stdout: "sha256 it's\nwords\n", stderr: "" });
	const posts = answered.requests.filter(({ method }) => method === "POST");
	assert.deepEqual(
		posts.map(({ path }) => path),
		["/toolbox/sb-0001/process/execute"],
	);
	// The toolbox pipes the command into the shell's stdin (apps/daemon/pkg/toolbox/process/execute.go): a child that
	// reads its stdin must never read the rest of the line, so the line's own input is none.
	assert.deepEqual(posts[0].body, { command: `${shellLine(argv)} </dev/null`, timeout: 5 });
	for (const status of [500, 502]) {
		const failing = recorder({ "GET /api/sandbox/sb-0001": { body: sandbox }, "POST /toolbox/sb-0001/process/execute": { status, body: { message: "upstream" } } });
		await assert.rejects(provider(failing.fetch).host.run("sb-0001", argv, CALL), new RegExp(String(status)));
		assert.equal(failing.requests.filter(({ method }) => method === "POST").length, 1, `${status}: never sent twice, a second start of init is never risked`);
	}
	const dial = new DaytonaProvider({ apiKey: KEY, apiUrl: API, daemonPath: DAEMON, fetch: answered.fetch, timeouts: TIMEOUTS, connect: "dial", dial: { url: "http://127.0.0.1:8080", tokens: new MemoryMachineTokens(), hub: new AttachHub({ helloMs: 1_000 }) } });
	assert.equal(dial.host.run, undefined, "dial: no command of the adapter's runs in the machine");
});

test("on connect exec a Daytona bridge carries ready: ready && stdio, one session command (HostFacts.readyInBridge)", () => {
	const { fetch } = recorder();
	assert.equal(provider(fetch).host.facts.readyInBridge, true);
});

// --- the warm pool on a bake's snapshot (warmPool): its own bake's alone ---

/** fd101f0d: the account's permanent pool on agentrun-box (prod's), which nothing here may ever touch. */
const PERMANENT = { id: "fd101f0d-373f-4e6b-a233-85aeeeb13ec2", snapshot: "agentrun-box-91bc4d1eed97", target: "us", pool: 5, currentSize: 5 };
const OTHERS = [
	PERMANENT,
	{ id: "pool-other-build", snapshot: "agentrun-seed-0123abcd-999999999999", target: "us", pool: 2, currentSize: 2 },
	{ id: "pool-other-prefix", snapshot: "agentrun-probe-bake-0123abcd-456789abcdef", target: "us", pool: 1, currentSize: 1 },
	{ id: "pool-longer", snapshot: `${NAME}-x`, target: "us", pool: 1, currentSize: 1 },
	{ id: "pool-before", snapshot: `x-${NAME}`, target: "us", pool: 1, currentSize: 1 },
];
const poolCalls = (requests) => requests.filter(({ path }) => path.startsWith("/api/warm-pools")).map(({ method, path, body }) => `${method} ${path}${body === undefined ? "" : ` ${JSON.stringify(body)}`}`);

test("warmPool 0, the default: no pool call at all, in build, find or forget", async () => {
	const built = withPut({ ...buildRoutes(), "GET /api/warm-pools": { body: OTHERS } });
	await provider(built.fetch, { target: "us" }).host.bake.build(buildReq(), CALL);
	await provider(built.fetch, { target: "us", warmPool: 0 }).host.bake.find(NAME, CALL);
	await provider(built.fetch, { target: "us", warmPool: "0" }).host.bake.forget(NAME, CALL);
	assert.deepEqual(poolCalls(built.requests), []);
});

test("warmPool n: once the build is active, a pool of n on its snapshot's name in the provider's target; once, and after the snapshot read active", async () => {
	const { requests, fetch } = withPut({ ...buildRoutes(), "GET /api/warm-pools": { body: OTHERS }, "POST /api/warm-pools": (request) => ({ body: { id: "pool-ours", ...request.body, currentSize: 0 } }) });
	const notes = [];
	assert.deepEqual(await provider(fetch, { target: "us", warmPool: 2, onNote: (note) => notes.push(note) }).host.bake.build(buildReq(), CALL), BUILT);
	assert.deepEqual(poolCalls(requests), ["GET /api/warm-pools", `POST /api/warm-pools ${JSON.stringify({ snapshot: NAME, pool: 2, target: "us" })}`]);
	const order = requests.map(({ method, path }) => `${method} ${path}`);
	assert.ok(order.indexOf("GET /api/warm-pools") > order.lastIndexOf(`GET /api/snapshots/${NAME}`), `after the build read active: ${order.join(", ")}`);
	assert.deepEqual(notes, []);
});

test("a pool's creates can hit it: the create's POST names the pool's snapshot and target, with no env, in each target", async () => {
	for (const target of ["us", "eu"]) {
		const created = { id: "sb-0002", name: "computer-0123456789ac", state: "started", labels: {}, toolboxProxyUrl: TOOLBOX, createdAt: "2026-12-03T00:00:00.000Z", cpu: 2, memory: 4, disk: 10 };
		const { requests, fetch } = withPut({
			...buildRoutes(),
			"GET /api/warm-pools": { body: OTHERS },
			"POST /api/warm-pools": (request) => ({ body: { id: "pool-ours", ...request.body, currentSize: 0 } }),
			"POST /api/sandbox": { body: created },
		});
		const host = provider(fetch, { target, warmPool: 2 }).host;
		const { image } = await host.bake.build(buildReq(), CALL);
		await host.create({ name: created.name, image, labels: {}, lifetimeMs: 600_000, egress: false, backstopAt: "2026-12-03T00:15:00.000Z" }, CALL);
		const pool = requests.find(({ method, path }) => method === "POST" && path === "/api/warm-pools").body;
		const made = requests.find(({ method, path }) => method === "POST" && path === "/api/sandbox").body;
		assert.deepEqual({ snapshot: made.snapshot, target: made.target, env: made.env }, { snapshot: pool.snapshot, target: pool.target, env: {} }, target);
		assert.equal(pool.target, target);
	}
});

test("find of an active bake keeps its pool at n: none is made, another size is set by PATCH, the same size left; no other snapshot's pool is ever touched, fd101f0d's least", async () => {
	for (const [ours, expected] of [
		[[], [`POST /api/warm-pools ${JSON.stringify({ snapshot: NAME, pool: 3, target: "us" })}`]],
		[[{ id: "pool-ours", snapshot: NAME, target: "us", pool: 1, currentSize: 1 }], [`PATCH /api/warm-pools/pool-ours ${JSON.stringify({ pool: 3 })}`]],
		[[{ id: "pool-ours", snapshot: NAME, target: "us", pool: 3, currentSize: 3 }], []],
		// One in another target serves no create of this provider's: a pool is made in its own, and that one left as it is.
		[[{ id: "pool-ours", snapshot: NAME, target: "eu", pool: 1, currentSize: 1 }], [`POST /api/warm-pools ${JSON.stringify({ snapshot: NAME, pool: 3, target: "us" })}`]],
	]) {
		const { requests, fetch } = recorder({
			[`GET /api/snapshots/${NAME}`]: { body: snapshot() },
			"GET /api/warm-pools": { body: [...OTHERS, ...ours] },
			"POST /api/warm-pools": (request) => ({ body: { id: "pool-ours", ...request.body } }),
			"PATCH /api/warm-pools/pool-ours": (request) => ({ body: { ...ours[0], ...request.body } }),
		});
		assert.deepEqual(await provider(fetch, { target: "us", warmPool: "3" }).host.bake.find(NAME, CALL), BUILT);
		assert.deepEqual(poolCalls(requests), ["GET /api/warm-pools", ...expected], JSON.stringify(ours));
	}
	const building = recorder({ [`GET /api/snapshots/${NAME}`]: { body: snapshot({ state: "building" }) }, "GET /api/warm-pools": { body: OTHERS } });
	assert.equal(await provider(building.fetch, { target: "us", warmPool: 3 }).host.bake.find(NAME, CALL), undefined);
	assert.deepEqual(poolCalls(building.requests), [], "no pool for a snapshot that is not active");
});

test("forget deletes the pools on exactly that snapshot's name, by id, before the snapshot; never another's, and a name not shaped as a bake's touches no pool", async () => {
	const ours = [
		{ id: "pool-ours-1", snapshot: NAME, target: "us", pool: 2, currentSize: 2 },
		{ id: "pool-ours-2", snapshot: NAME, target: "eu", pool: 1, currentSize: 0 },
	];
	const { requests, fetch } = recorder({
		[`GET /api/snapshots/${NAME}`]: { body: snapshot() },
		"GET /api/warm-pools": { body: [...OTHERS, ...ours] },
		"DELETE /api/warm-pools/pool-ours-1": { status: 200 },
		"DELETE /api/warm-pools/pool-ours-2": { status: 200 },
		"DELETE /api/snapshots/snap-built": { status: 200 },
	});
	await provider(fetch, { target: "us", warmPool: 2 }).host.bake.forget(NAME, CALL);
	assert.deepEqual(
		requests.filter(({ method }) => method === "DELETE").map(({ path }) => path),
		["/api/warm-pools/pool-ours-1", "/api/warm-pools/pool-ours-2", "/api/snapshots/snap-built"],
	);
	assert.equal(
		requests.some(({ path, method }) => method !== "GET" && OTHERS.some(({ id }) => path.endsWith(id))),
		false,
		"no other pool",
	);
	for (const name of ["agentrun-box-91bc4d1eed97", "agentrun-debian", `${NAME}-x`]) {
		const held = recorder({ [`GET /api/snapshots/${name}`]: { body: snapshot({ id: "snap-other", name }) }, "GET /api/warm-pools": { body: [...OTHERS, { id: "pool-held", snapshot: name, target: "us", pool: 1, currentSize: 1 }] } });
		await assert.rejects(provider(held.fetch, { target: "us", warmPool: 2 }).host.bake.forget(name, CALL), /not a bake's/, name);
		assert.deepEqual(poolCalls(held.requests), [], `${name}: no pool call`);
	}
	const unlisted = recorder({ [`GET /api/snapshots/${NAME}`]: { body: snapshot() }, "GET /api/warm-pools": { status: 500, body: { message: "down" } }, "DELETE /api/snapshots/snap-built": { status: 200 } });
	await assert.rejects(provider(unlisted.fetch, { target: "us", warmPool: 2 }).host.bake.forget(NAME, CALL), /500/);
	assert.equal(
		unlisted.requests.some(({ method }) => method === "DELETE"),
		false,
		"pools not read: the snapshot is kept, never left with a pool on it",
	);
});

test("a pool that cannot be made is a note, never the bake's failure: the build still answers its image", async () => {
	const { fetch } = withPut({ ...buildRoutes(), "GET /api/warm-pools": { body: [] }, "POST /api/warm-pools": { status: 400, body: { statusCode: 400, message: "Warm pool quota exceeded" } } });
	const notes = [];
	assert.deepEqual(await provider(fetch, { target: "us", warmPool: 2, onNote: (note) => notes.push(note) }).host.bake.build(buildReq(), CALL), BUILT);
	assert.equal(notes.length, 1, JSON.stringify(notes));
	assert.equal(notes[0].computer, NAME);
	assert.match(notes[0].note, /warm pool of 2 .*Warm pool quota exceeded/);
});

test("each provider keeps its own warmPool on a bake the process holds already: two providers of one bake key, pools of 2 then 3, the second PATCHes it to 3; one of 0 makes no pool call", async () => {
	const pools = [];
	let built;
	const routes = {
		"GET /api/snapshots/agentrun-debian": { body: base() },
		"GET /api/object-storage/push-access": { body: PUSH },
		"POST /api/snapshots": (request) => ((built = request.body.name), { body: snapshot({ name: built, state: "pending" }) }),
		"GET /api/snapshots": { body: { items: [], totalPages: 1 } },
		"GET /api/warm-pools": () => ({ body: [...OTHERS, ...pools] }),
		"POST /api/warm-pools": (request) => {
			const pool = { id: `pool-ours-${pools.length + 1}`, ...request.body, currentSize: 0 };
			pools.push(pool);
			return { body: pool };
		},
	};
	const { requests, fetch: answered } = withPut(routes);
	// The bake's name is the provider's own (its hashes): its snapshot, and the pool made on it, are routed as they come.
	const fetch = (url, init = {}) => {
		const { pathname } = new URL(url);
		const name = pathname.slice("/api/snapshots/".length);
		if (pathname.startsWith("/api/snapshots/agentrun-seed-")) routes[`GET ${pathname}`] ??= () => (built === name ? { body: snapshot({ name }) } : { status: 404, body: { statusCode: 404, message: "Snapshot not found" } });
		const pool = pools.find(({ id }) => pathname === `/api/warm-pools/${id}`);
		if (pool !== undefined) routes[`PATCH ${pathname}`] ??= (request) => ({ body: Object.assign(pool, request.body) });
		return answered(url, init);
	};
	const image = made(await provider(fetch, { target: "us", warmPool: 2 }).bakeImage("agentrun-debian"));
	assert.equal(image, built);
	assert.deepEqual(poolCalls(requests), ["GET /api/warm-pools", `POST /api/warm-pools ${JSON.stringify({ snapshot: built, pool: 2, target: "us" })}`]);
	requests.length = 0;
	assert.equal(made(await provider(fetch, { target: "us", warmPool: 3 }).bakeImage("agentrun-debian")), image, "the bake the process holds: no build");
	assert.equal(requests.filter(({ method, path }) => method === "POST" && path === "/api/snapshots").length, 0);
	assert.deepEqual(poolCalls(requests), ["GET /api/warm-pools", `PATCH /api/warm-pools/pool-ours-1 ${JSON.stringify({ pool: 3 })}`], "its own size kept");
	requests.length = 0;
	assert.equal(made(await provider(fetch, { target: "us" }).bakeImage("agentrun-debian")), image);
	assert.deepEqual(poolCalls(requests), [], "warmPool 0: no pool call");
	assert.deepEqual(pools.map(({ snapshot: on, pool }) => [on, pool]), [[built, 3]], "one pool, on the bake's snapshot alone");
});

test("warmPool: a whole number, 0 or more, as a number or its digits (DAYTONA_WARM_POOL); above 0 it needs a target, which a pool's creates must name", () => {
	const { fetch } = recorder();
	assert.deepEqual(
		DAYTONA.keys.find(({ name }) => name === "DAYTONA_WARM_POOL"),
		{ name: "DAYTONA_WARM_POOL", option: "warmPool", required: false },
	);
	for (const ok of [0, 2, "2", " 3 ", ""]) provider(fetch, { target: "us", warmPool: ok });
	provider(fetch, { warmPool: 0 });
	for (const bad of [-1, 1.5, "x", "2x", true]) assert.throws(() => provider(fetch, { target: "us", warmPool: bad }), /warmPool \(DAYTONA_WARM_POOL\) is a whole number/, String(bad));
	assert.throws(() => provider(fetch, { warmPool: 2 }), /warmPool \(DAYTONA_WARM_POOL\) needs a target \(DAYTONA_TARGET\)/);
});
