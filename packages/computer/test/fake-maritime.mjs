// A stand-in for Maritime's virtual machines API: a fetch that answers the control plane (https://api.maritime.sh/v1,
// Bearer key) and each VM's data plane (its dataPlaneUrl, the VM's secret in X-Maritime-Token) in the shapes of Maritime's
// openapi.json and its SDK (maritime-sdk: SandboxData, Command, SavedSnapshot, the {code, message} error body). The parts
// the docs leave open are this fake's guesses, each pinned as unverified in src/maritime.ts: a background command's env
// reaches its process; metadata holds the adapter's keys (dots) as they are; a listing by namePrefix answers VMs that are
// not ours and ended ones too (kept 7 days).
//
// What the live account showed, held here: a VM's `from` is a stock template (base, code-interpreter, desktop-linux) or a
// snapshot the account saved, and anything else, an OCI reference too, is 404 snapshot_not_found; a field `image` is 400.
// Every data-plane command runs as the VM's `user`, uid 1000, never root: a command reaches root only as `sudo -n ...` on
// a VM whose sudo lets `user` run that command. `base` lets it run any (its sudo resets the command's env, sudo's
// default); box/install.sh run as root purges sudo. A root command that installs sudo again from apt gets the rules of
// the sudoers files it wrote (`printf %s '<base64>' | base64 -d > <path>.new`), as far as this fake reads them: `user
// ALL=(root) NOPASSWD: ALL`, or one command with no argument (`<path> ""`), and `Defaults:user env_keep += "..."`, the
// names sudo keeps; every other command `sudo -n` refuses as sudo does, "a password is required". A command sudo runs
// that is one of those written files runs its body. A VM made from a snapshot has its source VM's files: whether it
// holds agentrun-dial (`box`), its sudo and the files written as root. A box snapshot in `saved` holds the grant the
// build writes (GRANT_TEXT) and the dial launcher.
//
// A VM reads starting until `startReads` reads of it, then running. A background command that runs agentrun-dial runs
// until the test ends it (command(id).exit(code, output)), or start(sandbox, command) does something with it (a dial test
// boots the machine from command.env); one that cannot (no agentrun-dial in the VM, or not root) exits at once as
// agentrun-dial would. A command that runs box/install.sh ends at once: as root it makes the VM a box, or ends as
// install(sandbox, command) says ({ exitCode, stdout, stderr }); else apt's refusal. Any other command exits 0 at once.
// answer(method, url, body, signal) answers a call first when it returns a Response: a test's refusal. It may take its
// time (a slow answer); a call whose signal is cut by then fails as fetch's does.
import { dialLaunch } from "../dist/hosted/scripts.js";

export const KEY = "fake-test-key-maritime";
export const API_URL = "https://api.maritime.sh";
/** Maritime's stock templates (S CreateComputerParams.from): none holds agentrun-dial. */
export const STOCK = ["base", "code-interpreter", "desktop-linux"];
/** The uid every data-plane command runs as: the VM's `user` (measured on `base`). */
export const DATA_PLANE_UID = 1000;
/** The one command the box build lets `user` run as root, and the file it is. */
export const DIAL_LAUNCHER = "/usr/local/sbin/agentrun-maritime-dial";
export const DIAL_LAUNCHER_TEXT = `#!/bin/sh\n${dialLaunch()}\n`;
/** The sudoers file the box build writes once install.sh passed, its whole text: that command alone, the boot env's names kept. */
export const GRANT_FILE = "/etc/sudoers.d/agentrun-maritime-dial";
export const GRANT_TEXT = [
	'Defaults:user env_keep += "AGENTRUN_ATTACH_URL AGENTRUN_ATTACH_TOKEN AGENTRUN_ATTACH_EGRESS AGENTRUN_DAEMON_URL AGENTRUN_DAEMON_SHA256 AGENTRUN_INIT_ARGS"',
	'user ALL=(root) NOPASSWD: /usr/local/sbin/agentrun-maritime-dial ""',
	"",
].join("\n");
/** The live refusal of a `from` that is no template and no snapshot of the account, word for word. */
export const NO_SNAPSHOT = { code: "snapshot_not_found", message: "No such snapshot, template, or image." };

const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const refuse = (status, code, message) => json(status, { code, message, hint: "a hint", docUrl: "https://maritime.sh/docs/errors", requestId: "req_fake" });

/** The words a command's argv runs: its shell line, or its argv joined. */
const lineOf = (cmd) => (Array.isArray(cmd) ? cmd.join(" ") : String(cmd ?? ""));

/** The files a root shell line writes as `printf %s '<base64>' | base64 -d > <path>.new`: path -> text. */
export const writtenBy = (line) => Object.fromEntries([...line.matchAll(/printf %s '([A-Za-z0-9+/=]*)' \| base64 -d > (\S+)\.new/g)].map(([, b64, path]) => [path, Buffer.from(b64, "base64").toString()]));

/** Sudo's rules for `user` as this fake reads a VM's sudoers.d files: every command, the no-argument ones, the names kept. */
const sudoOf = (files) => {
	const sudo = { all: false, commands: [], keep: [] };
	for (const [path, text] of Object.entries(files)) {
		if (!path.startsWith("/etc/sudoers.d/")) continue;
		for (const line of text.split("\n")) {
			const rule = /^user ALL=\(root\) NOPASSWD: (.+)$/.exec(line)?.[1];
			if (rule === "ALL") sudo.all = true;
			else if (rule !== undefined && /^\S+ ""$/.test(rule)) sudo.commands.push(rule.slice(0, -3));
			const kept = /^Defaults:user env_keep \+= "([^"]*)"$/.exec(line)?.[1];
			if (kept !== undefined) sudo.keep.push(...kept.split(" "));
		}
	}
	return sudo;
};

/** A box snapshot as the build leaves it: the launcher and the grant. */
const BOX_FILES = { [DIAL_LAUNCHER]: DIAL_LAUNCHER_TEXT, [GRANT_FILE]: GRANT_TEXT };

export function fakeMaritime({ pageSize = 2, startReads = 1, start = () => undefined, install = () => undefined, answer = () => undefined, saved = [] } = {}) {
	/** id -> { sandbox, reads, body, box, sudo, files }; sudo is null where the VM has none. */
	const sandboxes = new Map();
	const commands = new Map();
	/** name -> { snapshot, box, sudo, files }: the stock templates, then the account's own. */
	const snapshots = new Map();
	const calls = [];
	let next = 0;

	const snapshotOf = (name, { stock = false, box = false, sudo = null, files = {}, sourceSandboxId = null, resources = null } = {}) => ({
		snapshot: { name, sourceSandboxId, size: stock ? null : "custom", resources, screen: "none", storedBytes: stock ? 0 : 812_000_000, createdAt: new Date().toISOString() },
		box,
		sudo,
		files,
	});
	// base's user has passwordless sudo for every command (measured: `sudo -n id -u` prints 0), which resets a command's env.
	for (const name of STOCK) snapshots.set(name, snapshotOf(name, { stock: true, sudo: { all: true, commands: [], keep: [] } }));
	// A box snapshot saved before: agentrun-dial, the launcher and the grant.
	const saveBox = (name) => snapshots.set(name, snapshotOf(name, { box: true, sudo: sudoOf(BOX_FILES), files: BOX_FILES }));
	for (const name of saved) saveBox(name);

	const add = ({ name, metadata = {}, state = "running", from = "base", vcpu = 2, memoryMib = 4096 } = {}) => {
		const n = ++next;
		const id = `sbx-${String(n).padStart(12, "0")}`;
		const sandbox = {
			id,
			name: name ?? null,
			state,
			size: "custom",
			resources: { vcpu, memoryMib, diskGib: 12 },
			from,
			screen: "none",
			network: { egress: "all" },
			keepAwake: false,
			lifecycle: null,
			dataPlaneUrl: `https://api-${id}.sb.mtm.sh/v1`,
			secret: `fake-test-key-plane-${n}`,
			metadata,
			createdAt: new Date().toISOString(),
			endedAt: null,
			endedReason: null,
			pausedReason: null,
		};
		const source = snapshots.get(from);
		sandboxes.set(id, { sandbox, reads: 0, body: undefined, box: source?.box ?? false, sudo: source?.sudo ?? null, files: { ...(source?.files ?? {}) } });
		return sandbox;
	};

	const byIdOrName = (key) => sandboxes.get(key) ?? [...sandboxes.values()].find(({ sandbox }) => sandbox.name === key && sandbox.state !== "ended");

	const end = (one, reason) => {
		one.sandbox.state = "ended";
		one.sandbox.endedAt = new Date().toISOString();
		one.sandbox.endedReason = reason;
		one.sandbox.secret = null;
		for (const command of commands.values()) {
			if (command.sandboxId === one.sandbox.id && command.state === "running") Object.assign(command, { state: "killed", signal: "SIGKILL", endedAt: new Date().toISOString() });
		}
	};

	/** The data plane of the VM whose host the URL names: its record, or a refusal. */
	const planeOf = (url, headers) => {
		const id = /^api-(.+)\.sb\.mtm\.sh$/.exec(url.hostname)?.[1];
		const one = id && sandboxes.get(id);
		if (!one) return { refused: refuse(404, "sandbox_not_found", "Sandbox not found") };
		if (one.sandbox.state === "ended") return { refused: refuse(410, "sandbox_ended", "The sandbox has ended") };
		if (headers["X-Maritime-Token"] !== one.sandbox.secret) return { refused: refuse(401, "unauthenticated", "Missing or invalid data plane token") };
		return { one };
	};

	const exited = (command, exitCode, { stdout = "", stderr = "" } = {}) => Object.assign(command, { state: "exited", exitCode, stdout, stderr, endedAt: new Date().toISOString() });

	/**
	 * What a command does in its VM, as `user` (uid 1000): `sudo -n` first makes it root where the VM's sudo lets `user`
	 * run that command, and keeps of its env only the names the grant keeps; a command sudo runs that is a file written
	 * as root runs that file's body. agentrun-dial runs, or exits as it would; running install.sh (sh or bash on it, not
	 * a write to it) makes the VM a box, or apt refuses; anything else exits 0.
	 */
	const runIn = async (one, command) => {
		const argv = Array.isArray(command.cmd) ? command.cmd : ["sh", "-c", String(command.cmd)];
		const sudo = argv[0] === "sudo";
		const asRoot = argv.slice(2);
		if (sudo && one.sudo === null) return exited(command, 127, { stderr: "sudo: not found\n" });
		if (sudo && (argv[1] !== "-n" || !(one.sudo.all || (asRoot.length === 1 && one.sudo.commands.includes(asRoot[0]))))) return exited(command, 1, { stderr: "sudo: a password is required\n" });
		command.uid = sudo ? 0 : DATA_PLANE_UID;
		if (sudo) command.env = Object.fromEntries(Object.entries(command.env).filter(([name]) => one.sudo.keep.includes(name)));
		const script = sudo && asRoot.length === 1 ? one.files[asRoot[0]] : undefined;
		const line = script !== undefined ? script.replace(/^#!.*\n/, "") : lineOf(sudo ? asRoot : argv);
		if (/\/usr\/local\/bin\/agentrun-dial/.test(line) && command.background) {
			if (!one.box) return exited(command, 127, { stderr: "sh: 1: exec: /usr/local/bin/agentrun-dial: not found\n" });
			if (command.env.AGENTRUN_ATTACH_URL === undefined) return exited(command, 2, { stderr: "agentrun-dial: AGENTRUN_ATTACH_URL is not set; the provider's create sets it\n" });
			if (command.uid !== 0) return exited(command, 6, { stderr: "chown: changing ownership of '/workspace': Operation not permitted\nagentrun-dial: /workspace was not made 2510:2510's\n" });
			await start(one.sandbox, command);
			return command;
		}
		if (/(^|[\s;&|])(sh|bash) \/tmp\/agentrun-box\/install\.sh/.test(line)) {
			if (command.uid !== 0) return exited(command, 100, { stderr: "E: Could not open lock file /var/lib/apt/lists/lock - open (13: Permission denied)\n" });
			const failed = install(one.sandbox, command);
			if (failed !== undefined) return exited(command, failed.exitCode, failed);
			one.box = true;
			// install.sh's last step purges sudo and every sudoers file; a line that installs sudo again after it gets the
			// rules of the sudoers files it wrote.
			for (const path of Object.keys(one.files)) if (path.startsWith("/etc/sudoers.d/")) delete one.files[path];
			Object.assign(one.files, writtenBy(line));
			one.sudo = /apt-get install [^&;]* sudo\b/.test(line) ? sudoOf(one.files) : null;
			return exited(command, 0, { stdout: "archil 0.10.1\n" });
		}
		return exited(command, 0);
	};

	const fetch = async (input, init = {}) => {
		const url = new URL(input);
		const method = init.method ?? "GET";
		const headers = init.headers ?? {};
		const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
		calls.push({ method, url, host: url.hostname, path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers });
		const said = await answer(method, url, body, init.signal);
		// A call its signal cut while the answer was coming fails, as fetch's does.
		if (init.signal?.aborted) throw init.signal.reason;
		if (said instanceof Response) return said;

		if (url.hostname.endsWith(".sb.mtm.sh")) {
			const { one, refused } = planeOf(url, headers);
			if (refused) return refused;
			const run = /^\/v1\/commands\/([^/]+)$/.exec(url.pathname);
			const kill = /^\/v1\/commands\/([^/]+)\/kill$/.exec(url.pathname);
			if (method === "POST" && url.pathname === "/v1/commands") {
				const id = `cmd-${String(++next).padStart(8, "0")}`;
				const command = { id, sandboxId: one.sandbox.id, cmd: body.cmd, cwd: body.cwd ?? "/home/user", background: body.background === true, state: "running", exitCode: null, signal: null, startedAt: new Date().toISOString(), endedAt: null, stdout: "", stderr: "", truncated: false, env: body.env ?? {}, uid: DATA_PLANE_UID };
				commands.set(id, command);
				await runIn(one, command);
				const { env: _env, uid: _uid, ...shown } = command;
				return json(command.background ? 202 : 200, shown);
			}
			if (method === "GET" && run) {
				const command = commands.get(run[1]);
				if (command === undefined || command.sandboxId !== one.sandbox.id) return refuse(404, "resource_not_found", "Command not found");
				const { env: _env, uid: _uid, ...shown } = command;
				return json(200, shown);
			}
			if (method === "POST" && kill) {
				const command = commands.get(kill[1]);
				if (command === undefined || command.sandboxId !== one.sandbox.id) return refuse(404, "resource_not_found", "Command not found");
				if (command.state === "running") Object.assign(command, { state: "killed", signal: body?.signal ?? "SIGTERM", endedAt: new Date().toISOString() });
				return json(200, command);
			}
			return refuse(404, "resource_not_found", `no route ${method} ${url.pathname}`);
		}

		if (headers.Authorization !== `Bearer ${KEY}`) return refuse(401, "unauthenticated", "Missing or invalid API key");
		const named = /^\/v1\/sandboxes\/([^/]+)$/.exec(url.pathname);
		const save = /^\/v1\/sandboxes\/([^/]+)\/save$/.exec(url.pathname);
		const snapshot = /^\/v1\/snapshots\/([^/]+)$/.exec(url.pathname);
		if (method === "POST" && url.pathname === "/v1/sandboxes") {
			if ("image" in body) return refuse(400, "invalid_request", "Unknown field image.");
			const from = body.from ?? "base";
			if (!snapshots.has(from)) return refuse(404, NO_SNAPSHOT.code, NO_SNAPSHOT.message);
			const live = body.name ? byIdOrName(body.name) : undefined;
			// openapi Create Sandbox: 201 a new one; 200 "the live one with the same name".
			if (live) return json(200, live.sandbox);
			const sandbox = add({ name: body.name, metadata: body.metadata ?? {}, state: "starting", from, vcpu: body.vcpu ?? 2, memoryMib: body.memoryMib ?? 4096 });
			Object.assign(sandbox, { keepAwake: body.keepAwake === true, network: body.network ?? { egress: "all" }, lifecycle: { idleTimeoutSeconds: 120, onIdle: "pause", timeLimitSeconds: body.timeLimitSeconds ?? null } });
			sandboxes.get(sandbox.id).body = body;
			return json(201, sandbox);
		}
		if (method === "GET" && url.pathname === "/v1/sandboxes") {
			const prefix = url.searchParams.get("namePrefix") ?? "";
			const all = [...sandboxes.values()].map(({ sandbox }) => sandbox).filter((one) => (one.name ?? "").startsWith(prefix));
			const from = Number(url.searchParams.get("cursor") ?? 0);
			const size = Math.min(pageSize, Number(url.searchParams.get("limit") ?? 50));
			const more = from + size < all.length;
			return json(200, { data: all.slice(from, from + size), nextCursor: more ? String(from + size) : null });
		}
		if (named && method === "GET") {
			const one = byIdOrName(decodeURIComponent(named[1]));
			if (one === undefined) return refuse(404, "sandbox_not_found", "Sandbox not found");
			if (one.sandbox.state === "starting" && ++one.reads >= startReads) one.sandbox.state = "running";
			return json(200, one.sandbox);
		}
		if (named && method === "DELETE") {
			const one = sandboxes.get(decodeURIComponent(named[1]));
			if (one === undefined) return refuse(404, "sandbox_not_found", "Sandbox not found");
			if (one.sandbox.state !== "ended") end(one, "killed");
			return json(200, one.sandbox);
		}
		if (save && method === "POST") {
			const one = sandboxes.get(decodeURIComponent(save[1]));
			if (one === undefined) return refuse(404, "sandbox_not_found", "Sandbox not found");
			if (one.sandbox.state !== "running") return refuse(409, "invalid_state", `The sandbox is ${one.sandbox.state}`);
			if (snapshots.has(body?.name)) return refuse(409, "snapshot_exists", "A snapshot with this name exists");
			const made = snapshotOf(body.name, { box: one.box, sudo: one.sudo, files: { ...one.files }, sourceSandboxId: one.sandbox.id, resources: one.sandbox.resources });
			snapshots.set(body.name, made);
			return json(201, made.snapshot);
		}
		if (method === "GET" && url.pathname === "/v1/snapshots") {
			const all = [...snapshots.values()].map(({ snapshot }) => snapshot).reverse();
			const from = Number(url.searchParams.get("cursor") ?? 0);
			const size = Math.min(pageSize, Number(url.searchParams.get("limit") ?? 50));
			const more = from + size < all.length;
			return json(200, { data: all.slice(from, from + size), nextCursor: more ? String(from + size) : null });
		}
		if (snapshot && method === "DELETE") {
			const name = decodeURIComponent(snapshot[1]);
			if (!snapshots.has(name) || STOCK.includes(name)) return refuse(404, NO_SNAPSHOT.code, NO_SNAPSHOT.message);
			snapshots.delete(name);
			return json(200, { name, deleted: true });
		}
		return refuse(404, "resource_not_found", `no route ${method} ${url.pathname}`);
	};

	return {
		fetch,
		calls,
		sandboxes,
		commands,
		snapshots,
		add,
		/** A box snapshot another build saved, as `saved` holds one. */
		saveBox,
		/** A VM Maritime ends itself (its time limit, say), as a DELETE ends one: its running commands killed. */
		end: (id, reason = "time_limit") => end(sandboxes.get(id), reason),
		/** The VMs not ended. */
		live: () => [...sandboxes.values()].filter(({ sandbox }) => sandbox.state !== "ended").map(({ sandbox }) => sandbox.id),
		/** The account's own snapshots (no stock template). */
		saved: () => [...snapshots.keys()].filter((name) => !STOCK.includes(name)),
		/** A command's end, as its process ended it. */
		exit(id, exitCode, { stdout = "", stderr = "" } = {}) {
			exited(commands.get(id), exitCode, { stdout, stderr });
		},
		/** Output a running command wrote so far. */
		write(id, { stdout = "", stderr = "" } = {}) {
			const command = commands.get(id);
			command.stdout += stdout;
			command.stderr += stderr;
		},
	};
}
