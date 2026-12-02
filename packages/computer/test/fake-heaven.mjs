// A fake Heaven for the unit tests: its REST API as a fetch, in the shapes heaven.dev answered (2026-12-02): a create that
// answers an operation at once, under an Idempotency-Key; Computers read by name, listed by pool and tag without their
// comment, a page at a time, and deleted by name; Heaven's limits on names, tags (16, each 32 lowercase letters, digits
// and dashes) and the comment (one line of 200 bytes); and the {version, error: {kind, message}} envelope. Its SSH
// gateway is ssh2's Server on loopback (fake-agent37.mjs's sshd), which takes the account's key as the Computer's name.
//
// A command runs as the test machine's bash (the exec pre-check), or on backend's exec (fake-host.mjs's machines, for the
// conformance suite) under withSh, which plays the pid wrapper and its kill.
import { timingSafeEqual } from "node:crypto";
import ssh2 from "ssh2";
import { fakeSshd, fingerprintOf, keyPair } from "./fake-agent37.mjs";
import { wordsOf } from "./fake-shell.mjs";
import { withSh } from "./fake-text-host.mjs";

export const KEY = "fake-test-key-heaven";
export const API_URL = "https://heaven.test";
export const POOL = "agents";

/** The fields POST /v1/computer/create takes, by name (Heaven's OpenAPI); another is 400 invalid. */
const FIELDS = new Set(["name", "pool", "image", "template", "tags", "comment", "cpu", "memory", "disk", "env", "setup_script", "organization", "wait", "dry_run"]);
const NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const TAG = /^[a-z0-9][a-z0-9-]*$/;

const json = (status, data) => new Response(JSON.stringify({ version: 1, data }), { status, headers: { "content-type": "application/json" } });
const refuse = (status, kind, message) => new Response(JSON.stringify({ version: 1, error: { kind, message, request_id: "req-fake" } }), { status, headers: { "content-type": "application/json" } });

/**
 * The REST API. Each Computer answers creating on its first read, then running; startingReads more reads of starting
 * first when set. pageSize is the listing's most a page, whatever limit asks; deletingReads is how many reads a deleted Computer answers deleting
 * before 404. fail(method, path, response) answers the next call matching once, and unfail drops those not yet used; calls lists every call, its method,
 * path, query, headers and body.
 */
export function fakeRest({ key = KEY, pageSize = 2, deletingReads = 1, startingReads = 0, backend } = {}) {
	const computers = new Map();
	const idempotent = new Map();
	const calls = [];
	const failures = [];
	let next = 1;
	const id = () => `00000000-0000-4000-8000-${String(next++).padStart(12, "0")}`;

	const create = async (body) => {
		const unknown = Object.keys(body).find((field) => !FIELDS.has(field));
		if (unknown) return refuse(400, "invalid", `unknown field ${unknown}`);
		if (typeof body.name !== "string" || !NAME.test(body.name)) return refuse(400, "invalid", "Name must be 3 to 63 lowercase letters, digits and hyphens.");
		if (body.pool !== POOL) return refuse(404, "not_found", `No pool "${body.pool}" that you can use.`);
		if (computers.has(body.name)) return refuse(409, "conflict", `The name "${body.name}" is already taken. Choose another.`);
		const tags = body.tags ?? [];
		const bad = tags.find((tag) => typeof tag !== "string" || tag.length > 32 || !TAG.test(tag));
		if (bad !== undefined) return refuse(400, "invalid", `Tag "${bad}" must be lowercase letters, digits and dashes, starting with a letter or digit, up to 32 characters.`);
		if (new Set(tags).size > 16) return refuse(400, "invalid", "A Computer has at most 16 tags.");
		if (body.comment !== undefined && (Buffer.byteLength(body.comment) > 200 || /\n/.test(body.comment))) return refuse(400, "invalid", "Comment exceeds 200 bytes.");
		const computer = { id: id(), name: body.name, pool: POOL, tags: [...new Set(tags)].sort(), ...(body.comment ? { comment: body.comment } : {}), created_at: new Date().toISOString(), image_source: { reference: body.image } };
		const one = { computer, body, state: "creating", reads: 0, startingReads, deletingReads };
		computers.set(body.name, one);
		if (backend?.create) one.backendId = (await backend.create({ name: body.name, image: body.image, labels: {}, lifetimeMs: 600_000, backstopAt: new Date(Date.now() + 3_600_000).toISOString(), egress: false }, { timeoutMs: 10_000 })).id;
		return json(200, { operation: { id: id(), kind: "create", computer_id: computer.id, revision: 1, state: "accepted" }, request_id: id(), name: body.name, ssh_dest: `${body.name}@heaven.test`, url: `https://${body.name}.heaven.test` });
	};

	const read = (one) => {
		const answer = { state: one.state, state_message: one.state === "failed" ? "It kept stopping." : "", computer: structuredClone(one.computer) };
		if (one.state === "creating") one.state = one.startingReads-- > 0 ? "starting" : "running";
		else if (one.state === "starting") one.state = one.startingReads-- > 0 ? "starting" : "running";
		else if (one.state === "deleting") one.deletingReads--;
		return answer;
	};

	const fetch = async (url, init = {}) => {
		const { pathname, searchParams } = new URL(url);
		const method = init.method ?? "GET";
		const headers = { ...init.headers };
		const text = typeof init.body === "string" ? init.body : undefined;
		const body = text === undefined ? undefined : JSON.parse(text);
		calls.push({ method, path: pathname, query: Object.fromEntries(searchParams), headers, body });
		if (!url.startsWith(`${API_URL}/`)) return refuse(502, "unavailable", "bad gateway");
		const failing = failures.findIndex((one) => one.method === method && one.path.test(pathname));
		if (failing >= 0) {
			const [{ response }] = failures.splice(failing, 1);
			return typeof response === "function" ? response() : response;
		}
		if (headers.Authorization !== `Bearer ${key}`) return refuse(401, "unauthenticated", "Sign in again: this credential is not valid.");
		if (method === "POST" && pathname === "/v1/computer/create") {
			const held = idempotent.get(headers["Idempotency-Key"]);
			if (held) return json(200, held);
			const answer = await create(body ?? {});
			if (answer.ok && headers["Idempotency-Key"]) idempotent.set(headers["Idempotency-Key"], (await answer.clone().json()).data);
			return answer;
		}
		if (method === "GET" && pathname === "/v1/computer/") {
			const named = searchParams.get("computer");
			if (named !== null) {
				const one = computers.get(named);
				if (one?.state === "deleting" && one.deletingReads <= 0) computers.delete(named);
				if (one === undefined || !computers.has(named)) return refuse(404, "not_found", `No Computer "${named}" that you can access.`);
				return json(200, { computer: read(one) });
			}
			const pool = searchParams.get("pool");
			const tag = searchParams.get("tag");
			const all = [...computers.values()].filter((one) => (pool === null || one.computer.pool === pool) && (tag === null || one.computer.tags.includes(tag))).sort((a, b) => a.computer.name.localeCompare(b.computer.name));
			const after = searchParams.get("after");
			const from = after === null ? 0 : all.findIndex((one) => one.computer.name > after);
			const size = Math.min(Number(searchParams.get("limit") ?? all.length), pageSize);
			const page = from < 0 ? [] : all.slice(from, from + size);
			const more = from >= 0 && from + size < all.length;
			// The listing answers no comment (heaven.dev's does not).
			return json(200, { computers: page.map((one) => ({ id: one.computer.id, name: one.computer.name, pool: one.computer.pool, state: one.state, tags: one.computer.tags })), total: all.length, ...(more ? { next: page.at(-1).computer.name } : {}) });
		}
		if (method === "POST" && pathname === "/v1/computer/delete") {
			const results = [];
			for (const name of body?.computers ?? []) {
				const one = computers.get(name);
				if (one === undefined) return refuse(404, "not_found", "No Computer by that name or ID that you can change.");
				if (one.state !== "deleting") {
					one.state = "deleting";
					if (backend?.delete && one.backendId) await backend.delete(one.backendId, { timeoutMs: 10_000 });
				}
				results.push({ computer: { id: one.computer.id, name }, operation: { id: id(), kind: "delete", state: "accepted" } });
			}
			return json(200, { results, request_id: id() });
		}
		return refuse(404, "not_found", `no route ${method} ${pathname}`);
	};
	return { fetch, calls, computers, fail: (method, path, response) => failures.push({ method, path, response }), unfail: () => (failures.length = 0) };
}

/** The ssh2 stream of a command run on backend's exec under withSh: stdin in, stdout and stderr out, then its exit. */
function onBackend(exec, id, command, stream) {
	void (async () => {
		let proc;
		try {
			proc = await exec(id, wordsOf(command), { timeoutMs: 10_000 });
		} catch (error) {
			stream.stderr.write(`${error.message}\n`);
			stream.exit(127);
			return stream.end();
		}
		stream.on("data", (data) => void proc.write(new Uint8Array(data)).catch(() => {}));
		stream.on("end", () => void proc.end().catch(() => {}));
		stream.on("error", () => {});
		const pump = async (from, to) => {
			for await (const chunk of from) to.write(Buffer.from(chunk));
		};
		await Promise.all([pump(proc.stdout, stream), pump(proc.stderr, stream.stderr)]).catch(() => {});
		const code = await proc.wait().catch(() => -1);
		stream.exit(code < 0 ? 255 : code);
		stream.end();
	})();
	return true;
}

/**
 * The SSH gateway: a login is the account's key (account.public) as the name of a running Computer the REST API has,
 * by public key alone. logins lists each attempt, its username and method. A command runs on backend when one is
 * given, else as bash here.
 */
export async function fakeGateway(rest, account, { backend } = {}) {
	const logins = [];
	const exec = backend ? withSh(backend) : undefined;
	const allowed = ssh2.utils.parseKey(account.public);
	const sshd = await fakeSshd({
		accept: (ctx) => {
			logins.push({ username: ctx.username, method: ctx.method });
			if (ctx.method !== "publickey" || rest.computers.get(ctx.username)?.state !== "running") return false;
			const wire = allowed.getPublicSSH();
			if (ctx.key.algo !== allowed.type || ctx.key.data.length !== wire.length || !timingSafeEqual(ctx.key.data, wire)) return false;
			return ctx.signature === undefined || allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true;
		},
		run: (command, stream, { username }) => {
			const one = rest.computers.get(username);
			return exec ? onBackend(exec, one?.backendId ?? username, command, stream) : false;
		},
	});
	return { sshd, logins };
}

/** Both, wired: the provider's options reach the fake REST API and the gateway on loopback, its host key pinned, with the account's key. */
export async function fakeHeaven(options = {}) {
	const rest = fakeRest(options);
	const account = keyPair();
	const gateway = await fakeGateway(rest, account, options);
	return { rest, gateway, sshd: gateway.sshd, account, options: { apiKey: KEY, sshKey: account.private, pool: POOL, ssh2, fetch: rest.fetch, apiUrl: API_URL, ssh: { host: "127.0.0.1", port: gateway.sshd.port }, hostKey: fingerprintOf(gateway.sshd.hostKey) } };
}
