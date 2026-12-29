// A fake Orgo for the provider's unit tests, as docs.orgo.ai describes its API: a fake fetch for the REST calls the
// provider makes (computers create, get, delete and extend; a workspace's computers; the bash and file-upload calls the
// terminal channel makes), a fake OrgoChannel holding each computer's files, its labels file, its X socket and a fake
// computerd behind the stdio bridge, and a fake terminal WebSocket (JSON frames, a root shell in a PTY) for the channel's
// own test. It records every request with its headers. Nothing reaches the network, and no key leaves the fake.
import { createHash } from "node:crypto";
import { PassThrough, Writable } from "node:stream";
import { gunzipSync } from "node:zlib";
import { DAEMON_VERSION as VERSION } from "../dist/daemon-version.js";
import { PROTOCOL_VERSION } from "../dist/protocol.js";
import { LOOPBACK_ROUTES } from "./fake-host.mjs";
import { scriptOf } from "./fake-shell.mjs";
import { netDevText } from "./net-dev.mjs";

/** What computerd says in its hello, which every provider of it expects. */
export { VERSION };
export const KEY = "sk_fake_orgo_key_0123456789abcdef";
export const WORKSPACE = "ws-0000-agentrun";
export const API = "https://orgo.example/api";
export const VNC = "vnc-fake-password-0123456789";
export const DAEMON = "/opt/agentrun/computerd";
export const LABELS_PATH = "/opt/agentrun/labels.json";
export const DESKTOP_GROUPS = ["exec", "files", "processes", "screen", "input.pointer", "input.keys", "apps"];
const NO_CAPS = "0000000000000000";

let counter = 0;
const newId = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
const json = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** A workspace as Orgo's GET /workspaces lists one (made-up values, the fields the provider reads and a few it skips). */
export const fakeWorkspace = (id, name, { status = "active", deleted_at = null } = {}) => ({ id, name, status, deleted_at, role: "owner", desktops: [], member_count: 1 });

/**
 * A fake Orgo REST API, as a fetch. Options:
 *  - create: "ok" (default), "fail" (400 in words), "unauthorized" (401), or "creating" (the computer answers status
 *    creating for its first `creatingReads` reads);
 *  - waking: how many DELETEs answer 409 computer_waking before one deletes (default 0);
 *  - lingers: how many reads a deleted computer still answers before it is 404 (default 0);
 *  - bash: (computerId, command, timeout) => { exit_code, output } for POST /computers/{id}/bash;
 *  - hold: ({ method, path, body }) => a promise the request waits for before Orgo acts on it, or undefined (a test
 *    makes one call's request land after another's);
 *  - deleteRefused: a computer id => { status, error, code } its DELETE answers instead (a Mac Orgo manages);
 *  - extra: ({ method, path, query, body, form, record }) => a Response for a route this fake has not (a Windows or macOS
 *    desktop's screenshot and input calls, fake-orgo-desktop.mjs), or undefined;
 *  - gives: (body) => the size Orgo ran a create at, { ram, cpu } (a field undefined: the answer leaves it out), else the
 *    size asked, as Orgo's create answers it;
 *  - upload: (form) => what an upload with destPath does in the computer (fake-orgo-desktop.mjs puts the file there);
 *  - power: (record, verb) => what a stop, suspend, start or resume does inside (a stop's cold start loses init);
 *  - workspaces: what GET /workspaces lists (default one, WORKSPACE), or an HTTP status it fails with;
 * fake.requests holds every request: { method, path, headers, body, form }; fake.computers each computer's record.
 */
export function fakeOrgoApi({ gives, create = "ok", creatingReads = 1, waking = 0, lingers = 0, bash = () => ({ exit_code: 0, output: "" }), hold, extra, upload, power, deleteRefused = () => undefined, workspaces = [fakeWorkspace(WORKSPACE, "agentrun")] } = {}) {
	const computers = new Map();
	const requests = [];
	let wakingLeft = waking;
	const add = ({ name, workspace_id = WORKSPACE, status = "running", ends_at = null, ram = 4, cpu = 1, os = "linux", created_at = new Date().toISOString() }) => {
		const id = newId();
		computers.set(id, { id, name, workspace_id, project_id: workspace_id, os, ram, cpu, status, ends_at, created_at, vnc_password: VNC, deleted: false, reads: 0 });
		return computers.get(id);
	};
	const visible = (record) => record !== undefined && !(record.deleted && record.lingered >= lingers);
	const fetch = async (url, init = {}) => {
		const { pathname, searchParams } = new URL(url);
		const path = pathname.replace(/^\/api/, "");
		const headers = Object.fromEntries(new Headers(init.headers).entries());
		const form = init.body instanceof FormData ? init.body : undefined;
		const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
		requests.push({ method: init.method ?? "GET", path, query: Object.fromEntries(searchParams), headers, body, form });
		const held = hold?.({ method: init.method ?? "GET", path, body });
		if (held !== undefined) await held;
		if (headers.authorization !== `Bearer ${KEY}`) return json(401, { error: "Invalid API key", code: "unauthorized" });
		if (init.signal?.aborted) throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
		const method = init.method ?? "GET";
		let match;
		if (method === "POST" && path === "/computers") {
			if (create === "unauthorized") return json(401, { error: "Invalid API key", code: "unauthorized" });
			if (create === "fail") return json(400, { error: "ram must be one of 4, 8, 16, 32, 64", code: "invalid_ram" });
			if ([...computers.values()].some((c) => !c.deleted && c.name === body.name && c.workspace_id === body.workspace_id)) return json(409, { error: "name in use", code: "name_taken" });
			const given = gives?.(body) ?? { ram: body.ram, cpu: body.cpu };
			const record = add({ name: body.name, workspace_id: body.workspace_id, ram: given.ram, cpu: given.cpu, os: body.os ?? "linux", status: create === "creating" ? "creating" : "running", ends_at: body.ends_in_hours ? new Date(Date.now() + body.ends_in_hours * 3_600_000).toISOString() : null });
			// A size the answer leaves out is in no read of it either.
			for (const field of ["ram", "cpu"]) if (Object.hasOwn(given, field) && given[field] === undefined) delete record[field];
			record.creatingLeft = create === "creating" ? creatingReads : 0;
			record.asked = body;
			const { deleted: _d, reads: _r, creatingLeft: _c, asked: _a, ...answer } = record;
			return json(201, answer);
		}
		if ((match = /^\/computers\/([^/]+)$/.exec(path))) {
			const record = computers.get(match[1]);
			if (method === "GET") {
				if (!visible(record)) return json(404, { error: "Computer not found", code: "computer_not_found" });
				if (record.deleted) record.lingered = (record.lingered ?? 0) + 1;
				if (record.creatingLeft > 0) {
					record.creatingLeft--;
					if (record.creatingLeft === 0) record.status = "running";
					else return json(200, { ...publicOf(record), status: "creating" });
				}
				return json(200, publicOf(record));
			}
			if (method === "PATCH") {
				if (!visible(record) || record.deleted) return json(404, { error: "Computer not found", code: "computer_not_found" });
				if (typeof body?.name === "string") {
					if ([...computers.values()].some((c) => c !== record && !c.deleted && c.name === body.name && c.workspace_id === record.workspace_id)) return json(409, { error: "name in use", code: "name_taken" });
					record.name = body.name;
				}
				return json(200, publicOf(record));
			}
			if (method === "DELETE") {
				if (record === undefined || record.deleted) return json(404, { error: "Computer not found", code: "computer_not_found" });
				const refused = deleteRefused(record.id);
				if (refused !== undefined) return json(refused.status, { error: refused.error, ...(refused.code ? { code: refused.code } : {}) });
				if (wakingLeft > 0) {
					wakingLeft--;
					return json(409, { error: "Computer is waking", code: "computer_waking" });
				}
				record.deleted = true;
				record.lingered = 0;
				return json(200, { success: true });
			}
		}
		if ((match = /^\/computers\/([^/]+)\/extend$/.exec(path)) && method === "POST") {
			const record = computers.get(match[1]);
			if (!visible(record) || record.deleted) return json(404, { error: "Computer not found", code: "computer_not_found" });
			if (!headers["idempotency-key"]) return json(400, { error: "Idempotency-Key is required", code: "idempotency_key_required" });
			const from = record.ends_at === null ? Date.now() : Date.parse(record.ends_at);
			record.ends_at = new Date(from + body.hours * 3_600_000).toISOString();
			return json(200, { success: true, ends_at: record.ends_at });
		}
		// Orgo's power calls, by its docs: stop (Linux and Windows) archives the disk and reads frozen; suspend (Linux)
		// keeps memory too and reads suspended; start brings back a frozen or stopped one, resume a suspended one.
		if ((match = /^\/computers\/([^/]+)\/(stop|suspend|start|resume)$/.exec(path)) && method === "POST") {
			const record = computers.get(match[1]);
			if (!visible(record) || record.deleted) return json(404, { error: "Computer not found", code: "computer_not_found" });
			const verb = match[2];
			if (verb === "stop") {
				if (!["linux", "windows"].includes(record.os)) return json(400, { error: "Only Linux and Windows computers can be stopped.", code: "STOP_UNSUPPORTED" });
				if (record.status !== "running" && record.status !== "frozen") return json(409, { error: `Computer is ${record.status}` });
				record.status = "frozen";
			} else if (verb === "suspend") {
				if (record.os !== "linux") return json(400, { error: "Suspend is available for Linux computers.", code: "SUSPEND_UNSUPPORTED" });
				if (record.status !== "running" && record.status !== "suspended") return json(409, { error: `Computer is ${record.status}` });
				record.status = "suspended";
			} else if (verb === "start") {
				if (!["frozen", "stopped", "suspended"].includes(record.status)) return json(409, { error: `Computer is ${record.status}` });
				record.status = "running";
			} else {
				if (record.status !== "suspended") return json(409, { error: `Computer is ${record.status}` });
				record.status = "running";
			}
			power?.(record, verb);
			return json(200, { success: true, status: record.status });
		}
		if ((match = /^\/computers\/([^/]+)\/bash$/.exec(path)) && method === "POST") {
			const record = computers.get(match[1]);
			if (!visible(record) || record.deleted) return json(404, { error: "Computer not found", code: "computer_not_found" });
			const answer = await bash(match[1], body.command, body.timeout);
			// An answer with httpStatus is Orgo's refusal of the call itself (503 "Computer not ready" while a computer boots).
			if (answer?.httpStatus !== undefined) return json(answer.httpStatus, answer.body);
			return json(200, { success: true, ...answer });
		}
		if (path === "/files/upload" && method === "POST") {
			if (form?.get("destPath")) await upload?.(form);
			return json(200, { success: true, file: { id: "f1", filename: form?.get("file")?.name } });
		}
		if (path === "/workspaces" && method === "GET") {
			if (typeof workspaces === "number") return json(workspaces, { error: "Workspaces unavailable", code: "workspaces_unavailable" });
			return json(200, { workspaces, projects: workspaces });
		}
		if ((match = /^\/workspaces\/([^/]+)$/.exec(path)) && method === "GET") {
			if (match[1] !== WORKSPACE) return json(404, { error: "Workspace not found", code: "workspace_not_found" });
			const desktops = [...computers.values()].filter((c) => !c.deleted && c.workspace_id === WORKSPACE).map((c) => ({ id: c.id, name: c.name, os: c.os, status: c.status, created_at: c.created_at }));
			return json(200, { id: WORKSPACE, name: "agentrun", desktops });
		}
		const routed = extra?.({ method, path, query: Object.fromEntries(searchParams), body, form, record: (match = /^\/computers\/([^/]+)\//.exec(path)) ? computers.get(match[1]) : undefined });
		if (routed !== undefined) return routed;
		return json(404, { error: `no route ${method} ${path}`, code: "not_found" });
	};
	const publicOf = (record) => {
		const { deleted: _d, reads: _r, creatingLeft: _c, asked: _a, lingered: _l, ...answer } = record;
		return answer;
	};
	return { fetch, requests, computers, add, routes: () => requests.map(({ method, path }) => `${method} ${path}`) };
}

/** A command line the provider sends: its mark and arguments, from argv ["sh", "-c", <script or a child command>, ...]. */
export function markOf(argv) {
	if (argv[0] !== "sh" || argv[1] !== "-c" || typeof argv[2] !== "string") return undefined;
	if (argv[2].startsWith("sh -c ")) return scriptOf(argv[2]);
	const mark = /^# agentrun-computer: ([\w-]+)\n/.exec(argv[2]);
	return mark === null ? undefined : { kind: mark[1], args: argv.slice(4) };
}

/**
 * The clipboard helpers Orgo's Linux desktop runs as root beside Xtigervnc :99, as root's `ps` read them in the files.move
 * diagnostic (orgo-move-diag-1, live, 2026-11-28: diag/captures/facts.root.txt): one autocutsel per selection, each
 * syncing its selection with CUT_BUFFER0.
 */
export const ORGO_AUTOCUTSELS = [
	{ pid: 512, args: "autocutsel -fork -selection CLIPBOARD" },
	{ pid: 514, args: "autocutsel -fork -selection PRIMARY" },
];

/**
 * A desktop's selections as Orgo's two autocutsels move them, which the same diagnostic read step by step (its
 * captures s02 to s06): a file manager's cut owns CLIPBOARD with text/uri-list and x-special/gnome-copied-files;
 * Ctrl+L then selects the location's text, which sets PRIMARY; the PRIMARY autocutsel copies that text into the cut
 * buffer, and the CLIPBOARD one, seeing the cut buffer change, takes CLIPBOARD with it as plain text. The cut is lost,
 * and the paste that follows is the location's text, which Thunar answers with an "Error" window.
 */
export function selectionsOf(box) {
	const running = (selection) => box.processes.some((process) => process.args === `autocutsel -fork -selection ${selection}`);
	return {
		cut(uris) {
			box.clipboard = { owner: "thunar", targets: ["text/uri-list", "x-special/gnome-copied-files", "UTF8_STRING"], uris: [...uris] };
		},
		select(text) {
			box.primary = text;
			if (!running("PRIMARY") || box.cutBuffer === text) return;
			box.cutBuffer = text;
			if (running("CLIPBOARD")) box.clipboard = { owner: "autocutsel", targets: ["UTF8_STRING", "STRING", "TEXT"], text };
		},
	};
}

/**
 * A fake OrgoChannel. Each computer (by id) holds its files, its labels file, whether its X socket is there, init (when
 * started) and what its daemon reports. Options:
 *  - install: the install script's exit code (default 0); sha: "ok" or "lie";
 *  - x11: false, and no computer has the X server's path socket;
 *  - box: what each daemon reports over the defaults (hello patch, status patch, reached, kernel, interfaces and
 *    raised of its own network, display: false for a daemon that does not reach the display, extendAt: (at) => the
 *    time deadline.extend answers and init takes, default at itself); what network none's gate reads of the probe:
 *    routes, routesError, nameservers, dns, and probe "no-gate" for a report with none of them; accepted, the targets
 *    that accepted and sent nothing back; tripwire, how a probe with targets ends: "hang", "exit 1", "garbage" or "error";
 *  - notListening: how many stdio bridges find no daemon listening before one does;
 *  - startFails: words the start of init fails with;
 *  - bridge: "ok" (default), or "timeout": every stdio fails as the terminal channel does when its marker never comes;
 *  - initDies: init is gone once the start's call returns (as when bash's end takes it), and its log says why;
 *  - rootPorts: the TCP ports root listens on in Orgo's own network (its agent, its VNC), as the ports script reads
 *    them (default 8231 and 5900);
 *  - sockets: the path sockets of Orgo's desktop the lockdown script makes root's alone, as it prints them (default
 *    root's D-Bus buses, as live run 4 found them);
 *  - lockdown: { exitCode, output } the lockdown script answers instead (a socket it could not lock);
 *  - processes: root's processes in each computer, { pid, args } (default Orgo's two autocutsels); the primary-sync
 *    script ends each whose whole command line is `autocutsel -fork -selection PRIMARY`, as pgrep -x -f matches it;
 *  - primarySync: { exitCode, output } that script answers instead, ending nothing (one that outlived its signal), or
 *    { error } the channel's run of it fails with instead.
 * box.processes is a computer's process list, and selectionsOf(box) its selections.
 * The status script answers what the computer holds: init running or not, its socket, its log's tail. The stop-init
 * script ends init (box.stopped counts them). A test sets box.init.version for a daemon of another version. The daemon holds
 * its programs to their own loopback when init was started with --own-network, and else shares Orgo's network.
 * channel.calls holds every call, { op, computer, argv | path, how }; channel.boxes each computer's state, its
 * probes' targets in box.probes.
 */
export function fakeOrgoChannel({ install = 0, sha = "ok", x11 = true, box: boxPatch = {}, notListening = 0, startFails, bridge = "ok", initDies = false, rootPorts = [8231, 5900], sockets = ["/run/dbus/system_bus_socket", "/tmp/dbus-3fd5ustF2v"], lockdown, processes = ORGO_AUTOCUTSELS, primarySync, says = 0 } = {}) {
	const boxes = new Map();
	const calls = [];
	let waiting = notListening;
	const boxOf = (id) => {
		if (!boxes.has(id)) boxes.set(id, { files: new Map(), labels: undefined, x11, init: undefined, daemon: undefined, streams: [], extended: [], probes: [], processes: processes.map((process) => ({ ...process })) });
		return boxes.get(id);
	};
	const channel = {
		calls,
		boxes,
		boxOf,
		async upload(computer, path, bytes) {
			calls.push({ op: "upload", computer, path, size: bytes.length, bytes: Buffer.from(bytes) });
			boxOf(computer).files.set(path, Buffer.from(bytes));
			return { ok: true, value: undefined };
		},
		async run(computer, argv) {
			const mark = markOf(argv);
			calls.push({ op: "run", computer, argv: [...argv], kind: mark?.kind });
			const box = boxOf(computer);
			const done = (exitCode, output = "") => ({ ok: true, value: { exitCode, output } });
			if (mark?.kind === "install") {
				// The staged file is the daemon's gzip, unpacked as the script's gzip -dc does: one that is not fails (exit 5).
				const [staging, daemon] = mark.args;
				let bytes;
				try {
					bytes = box.files.has(staging) ? gunzipSync(box.files.get(staging)) : undefined;
				} catch {
					bytes = undefined;
				}
				if (install !== 0 || bytes === undefined) return done(install || 5, `installing the daemon at ${daemon} failed`);
				box.daemon = { path: daemon, bytes };
				box.files.delete(staging);
				const read = createHash("sha256").update(bytes).digest("hex");
				return done(0, `sha256 ${sha === "lie" ? "0".repeat(64) : read}\n`);
			}
			if (mark?.kind === "orgo-x11") return box.x11 ? done(0) : done(1, `no X socket at ${mark.args[0]}`);
			if (mark?.kind === "orgo-labels") {
				box.labels = mark.args[1];
				return done(0);
			}
			if (mark?.kind === "orgo-labels-read") return box.labels === undefined ? done(1, `cat: ${mark.args[0]}: No such file or directory`) : done(0, box.labels);
			if (mark?.kind === "orgo-ports") return done(0, rootPorts.map((port) => `${port}\n`).join(""));
			if (mark?.kind === "orgo-lockdown") return lockdown ? done(lockdown.exitCode, lockdown.output) : done(0, sockets.map((path) => `locked ${path}\n`).join(""));
			if (mark?.kind === "orgo-primary-sync") {
				if (primarySync?.error) return { ok: false, error: primarySync.error };
				if (primarySync) return done(primarySync.exitCode, primarySync.output);
				const ended = box.processes.filter((process) => process.args === "autocutsel -fork -selection PRIMARY").map((process) => process.pid);
				box.processes = box.processes.filter((process) => !ended.includes(process.pid));
				return done(0, ended.length > 0 ? `ended ${ended.join(" ")}\n` : "none\n");
			}
			if (mark?.kind === "orgo-stop-init") {
				// Init stopped by its process, its programs with it; the daemon's binary stays installed.
				const up = box.init !== undefined;
				box.init = undefined;
				box.stopped = (box.stopped ?? 0) + 1;
				return done(0, up ? "stopped 4242\n" : "no init running\n");
			}
			if (mark?.kind === "orgo-status") {
				const up = box.init !== undefined;
				return done(0, [`init ${up ? "running" : "not running"}`, `socket ${up ? "present" : "absent"}`, `log ${box.log ?? (up ? "computerd: init: listening" : "")}`].join("\n"));
			}
			return done(127, `the fake runs only the provider's scripts, not ${argv.join(" ")}`);
		},
		async start(computer, argv, { how }) {
			const mark = markOf(argv);
			calls.push({ op: "start", computer, argv: [...argv], how, kind: mark?.kind });
			if (startFails) return { ok: false, error: { code: "vendor", vendor: "orgo", message: startFails } };
			const box = boxOf(computer);
			if (mark?.kind !== "init" || box.daemon === undefined) return { ok: true, value: undefined };
			const [, deadline, user, , , display = "", max = ""] = mark.args;
			const [uid, gid] = user.split(":").map(Number);
			if (initDies) box.log = "computerd: init: terminated by signal 15 (SIGTERM)";
			else box.init = { deadline, user, uid, gid, display, max, ownNetwork: argv.join(" ").includes("--own-network") };
			return { ok: true, value: undefined };
		},
		async stdio(computer, argv) {
			const mark = markOf(argv);
			calls.push({ op: "stdio", computer, argv: [...argv], kind: mark?.kind });
			if (bridge === "timeout") return { ok: false, error: { code: "timeout", message: `computerd's bridge in ${computer} did not start within 0.5 s` } };
			const box = boxOf(computer);
			const readable = new PassThrough();
			const listening = box.init !== undefined && !(waiting > 0);
			if (box.init !== undefined && waiting > 0) waiting--;
			let buffered = "";
			const writable = new Writable({
				write(chunk, _encoding, callback) {
					// No daemon listens: what is written goes nowhere, and the stream ends.
					if (!listening) return callback();
					buffered += chunk.toString("utf8");
					let at;
					while ((at = buffered.indexOf("\n")) >= 0) {
						const request = JSON.parse(buffered.slice(0, at));
						buffered = buffered.slice(at + 1);
						if (typeof request.id !== "number") continue;
						const reply = answer(box, request, boxPatch);
						if (reply !== undefined) readable.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply })}\n`);
					}
					callback();
				},
			});
			const stream = { readable, writable, close: async () => void readable.end(), said: () => (listening ? "" : "computerd stdio: no daemon listens at /run/agentrun/computerd.sock") };
			box.streams.push(stream);
			// Its last words are `says` lines on the same terminal.
			if (!listening) queueMicrotask(() => readable.end("no daemon listens yet\n".repeat(says)));
			return { ok: true, value: stream };
		},
	};
	return channel;
}

/** What the fake computerd in a box answers to one request. */
function answer(box, { method, params }, patch) {
	const result = (value) => ({ result: value });
	const error = (kind, message) => ({ error: { code: -32000, message, data: { kind } } });
	const { uid, gid, display, ownNetwork } = box.init;
	const reaches = display !== "" && patch.display !== false;
	// Init started with --own-network holds its programs to their own loopback; without it they share Orgo's network,
	// which reaches the internet and Orgo's agent alike (as live runs 2 and 3 read).
	const interfaces = patch.interfaces ?? (ownNetwork ? ["lo"] : ["lo", "eth0"]);
	if (method === "files.read" && params.path === "/proc/self/net/dev") {
		const text = netDevText(interfaces);
		return result({ data: Buffer.from(text).toString("base64"), size: text.length, eof: true });
	}
	if (method === "hello") return result({ protocol: PROTOCOL_VERSION, version: box.init.version ?? VERSION, os: "linux", arch: "amd64", kind: reaches ? "desktop" : "linux", groups: reaches ? [...DESKTOP_GROUPS] : DESKTOP_GROUPS.slice(0, 3), fence: "netns", ...patch.hello });
	if (method === "ping") return result({});
	if (method === "files.read" && params.path === "/proc/self/status") {
		const fields = { Uid: `${uid}\t${uid}\t${uid}\t${uid}`, Gid: `${gid}\t${gid}\t${gid}\t${gid}`, Groups: "", NoNewPrivs: "1", CapInh: NO_CAPS, CapPrm: NO_CAPS, CapEff: NO_CAPS, CapBnd: NO_CAPS, CapAmb: NO_CAPS, Seccomp: "2", ...patch.status };
		const text = Object.entries(fields).map(([k, v]) => `${k}:\t${v}\n`).join("");
		return result({ data: Buffer.from(text).toString("base64"), size: text.length, eof: true });
	}
	if (method === "files.stat") {
		if (params.path === "/proc/self/cwd") return result({ path: params.path, type: "symlink", target: "/work" });
		if (params.path === "/proc/self/exe") return result({ path: params.path, type: "symlink", target: DAEMON });
		return error("not_found", `${params.path}: no such file`);
	}
	if (method === "exec.run" && params.argv[0] === DAEMON && params.argv[1] === "probe") {
		// Init's own network, as computerd probe reports it: the live interfaces, the quiet ones, the raised ones. Without
		// --own-network its programs share Orgo's network and reach every target.
		// What network none's gate reads of it: the routes (the loopback's alone in a namespace of its own, a default route
		// out through eth0 in Orgo's; null reads routesError back), resolv.conf's nameservers and port 53's listeners.
		const targets = params.argv.slice(2).filter((_, at) => at % 2 === 1);
		box.probes.push(targets);
		if (targets.length > 0 && patch.tripwire === "hang") return undefined;
		if (targets.length > 0 && patch.tripwire === "error") return error("denied", "exec.run: the probe could not be started");
		if (targets.length > 0 && patch.tripwire === "exit 1") return result({ exitCode: 1, stdout: "", stderr: Buffer.from("computerd probe: socket: too many open files\n").toString("base64"), timedOut: false, truncated: false });
		if (targets.length > 0 && patch.tripwire === "garbage") return result({ exitCode: 0, stdout: Buffer.from("not json\n").toString("base64"), stderr: "", timedOut: false, truncated: false });
		const routes = patch.routes === undefined ? (ownNetwork ? LOOPBACK_ROUTES : [...LOOPBACK_ROUTES, { family: "inet", dst: "0.0.0.0/0", type: "unicast", table: 254, iface: "eth0" }]) : patch.routes;
		const report = {
			uid,
			gid,
			kernel: patch.kernel ?? "6.8.0",
			interfaces,
			quiet: [],
			raised: patch.raised ?? [],
			routes,
			...(routes === null ? { routesError: patch.routesError ?? "cannot dump the inet routes over rtnetlink: operation not supported" } : {}),
			nameservers: patch.nameservers === undefined ? ["127.0.0.53"] : patch.nameservers,
			dns: patch.dns ?? { listeners: [], incomplete: [] },
			reached: patch.reached ?? (ownNetwork ? [] : targets),
			accepted: patch.accepted ?? [],
		};
		if (patch.probe === "no-gate") for (const key of ["routes", "routesError", "nameservers", "dns"]) delete report[key];
		return result({ exitCode: 0, stdout: Buffer.from(`${JSON.stringify(report)}\n`).toString("base64"), stderr: "", timedOut: false, truncated: false });
	}
	if (method === "exec.run") return result({ exitCode: 0, stdout: Buffer.from(`${params.argv.join(" ")}\n`).toString("base64"), stderr: "", timedOut: false, truncated: false });
	if (method === "deadline.extend") {
		if (box.init.max === "") return error("unsupported", "this computer's deadline cannot move");
		if (Date.parse(params.at) > Date.parse(box.init.max)) return error("limit", `${params.at} is past the maximum deadline ${box.init.max}`);
		// The time init takes and answers: the one asked, or what a patched daemon answers instead.
		box.init.deadline = new Date(Date.parse(patch.extendAt ? patch.extendAt(params.at) : params.at)).toISOString();
		box.extended.push(params.at);
		return result({ at: box.init.deadline });
	}
	return error("unsupported", `${method} is not a method`);
}

/**
 * A fake of Orgo's terminal WebSocket, as a factory (url) => socket: a root shell in a PTY that speaks JSON text frames.
 * Typed input is echoed until `stty raw -echo` runs; the shell prints a prompt first. A line that runs the provider's
 * marker printf prints the marker; `exec <...>` then hands the PTY to `onExec(command, io)`, where io.write sends output
 * and io.input receives what the client types from then on. A socket whose URL carries a session= name is recorded.
 * terminal.sockets holds every socket, with its url, the frames it sent, and closed. `frames` is how output comes:
 * "json" ({ type: "output", data } text frames, as the docs say), "text" (the bytes as plain text frames), "binary" (the
 * bytes as ArrayBuffer frames), or "deaf" (the prompt, then nothing: typed input is never run). As Orgo's `bash -l`
 * does while it starts (seen live), input typed before the prompt has reached the client is dropped, never echoed or
 * run; `drops` more typed lines after it are dropped too.
 */
export function fakeTerminal({ onExec = () => {}, frames = "json", drops = 0 } = {}) {
	const sockets = [];
	const factory = (url) => {
		const listeners = { open: [], message: [], close: [], error: [] };
		let raw = false;
		let execd;
		let ready = false;
		let dropping = drops;
		const socket = {
			url,
			sent: [],
			closed: false,
			readyState: 0,
			addEventListener(type, fn) {
				listeners[type].push(fn);
			},
			send(text) {
				socket.sent.push(text);
				const frame = JSON.parse(text);
				if (frame.type !== "input" || frames === "deaf") return;
				if (execd) return execd(frame.data);
				// The shell is still starting: what was typed is lost.
				if (!ready) return;
				if (dropping > 0) {
					dropping--;
					return;
				}
				if (!raw) emit({ type: "output", data: frame.data.replace(/\r/g, "\r\n") });
				const line = frame.data.replace(/\r$/, "");
				if (/stty raw -echo/.test(line)) raw = true;
				const printed = /printf '%s%s\\n' ([^\s;]+) ([^\s;]+)/.exec(line);
				if (printed) emit({ type: "output", data: `${printed[1]}${printed[2]}\n` });
				const exec = /exec (.*)$/.exec(line);
				if (exec) {
					const io = {
						write: (data) => emit({ type: "output", data }),
						exit: (code) => {
							emit({ type: "exit", code });
							// The server closes after the frames it sent before.
							queueMicrotask(() => queueMicrotask(() => socket.close()));
						},
						input: () => {},
					};
					execd = (data) => io.input(data);
					onExec(exec[1], io, socket);
				}
			},
			close() {
				if (socket.closed) return;
				socket.closed = true;
				socket.readyState = 3;
				for (const fn of listeners.close) fn({ code: 1000 });
			},
		};
		const encode = (frame) => {
			if (frame.type !== "output" || frames === "json" || frames === "deaf") return JSON.stringify(frame);
			if (frames === "text") return frame.data;
			const bytes = Buffer.from(frame.data, "utf8");
			return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		};
		const emit = (frame) => queueMicrotask(() => {
			if (!socket.closed) for (const fn of listeners.message) fn({ data: encode(frame) });
		});
		sockets.push(socket);
		queueMicrotask(() => {
			socket.readyState = 1;
			for (const fn of listeners.open) fn({});
			// The prompt says the shell reads its input: from then on, what is typed is run. The shell starts after the socket
			// opens, not with it: the prompt comes a turn of the event loop later.
			setImmediate(() => {
				if (socket.closed) return;
				for (const fn of listeners.message) fn({ data: encode({ type: "output", data: "\u001b[?2004hroot@orgo:~/Desktop# " }) });
				ready = true;
			});
		});
		return socket;
	};
	return { factory, sockets };
}
