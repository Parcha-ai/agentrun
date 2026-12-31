// The adapter's one fake host: a MachineHost (src/host.ts) over machines in memory, for the adapter's own unit tests
// (hosted-provider.test.mjs, hosted-sweep.test.mjs). It plays no vendor: it keeps what create is given, answers get and
// list from it, and runs the adapter's scripts (src/hosted/scripts.ts) the way a root shell would: install (the
// upload's sha256), start (init, detached; its words to the log), log, stdio (a bridge whose requests a computerd answers
// as the real one does), an Archil computer's root steps by verb, and a pid1 machine's entrypoint. Nothing reaches the
// network, and no vendor SDK is loaded.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { gunzipSync } from "node:zlib";
import { DEADLINE_LABEL } from "../dist/drift.js";
import { HostError } from "../dist/host.js";
import { EGRESS_POLICY as POLICY, EGRESS_RELAY as RELAY } from "../dist/hosted/network.js";
import { DAEMON_VERSION as VERSION } from "../dist/daemon-version.js";
import { MAX_CHUNK_BYTES, PROTOCOL_VERSION } from "../dist/protocol.js";
import { tarOf } from "../dist/tar.js";
import { GOOD_PREFLIGHT, mountsOf, rootVerb } from "./fake-archil.mjs";
import { scriptOfWords } from "./fake-shell.mjs";
import { netDevText } from "./net-dev.mjs";

/** What computerd says in its hello, which every provider of it expects. */
export { VERSION };
export const DAEMON = "/opt/agentrun/computerd";
export const LINUX_GROUPS = ["exec", "files", "processes"];
export const DESKTOP_GROUPS = ["exec", "files", "processes", "screen", "input.pointer", "input.keys", "apps"];
const NO_CAPS = "0000000000000000";
/** A fresh network namespace's routes with lo up, as computerd probe reads them over rtnetlink: the loopback's alone. */
export const LOOPBACK_ROUTES = [
	{ family: "inet", dst: "127.0.0.0/8", type: "local", table: 255, iface: "lo" },
	{ family: "inet", dst: "127.0.0.1/32", type: "local", table: 255, iface: "lo" },
	{ family: "inet", dst: "127.255.255.255/32", type: "broadcast", table: 255, iface: "lo" },
	{ family: "inet6", dst: "::1/128", type: "local", table: 255, iface: "lo" },
];
const STDIN_VERBS = new Set(["mount", "revoke", "share", "view"]);
/** What start says, as its script does, when a session bus would not close: init is then never started. */
const START_REFUSED = "init was not started: a session bus in /tmp was not closed";
/** What boot says, after install's own words, when install failed: nothing else ran. */
const INSTALL_REFUSED = "the daemon was not installed, so init was not started";
/** What ready-stdio says on stderr once ready passed, before the bridge: init was started. */
const READY_DONE = "ready: the daemon read back and init started";

/** The fake's descriptor, as a vendor's (src/descriptors/*): its network, mounts and configurations. */
export const FAKE_DESCRIPTOR = {
	id: "fakehost",
	label: "Fakehost",
	network: ["none"],
	mounts: ["archil"],
	capabilities: [
		{ kind: "linux", groups: [...LINUX_GROUPS] },
		{ kind: "desktop", groups: [...DESKTOP_GROUPS] },
	],
};

/** The fake's descriptor declaring every network form, as the hosted vendors that run init's egress proxy do. */
export const NETWORK_DESCRIPTOR = { ...FAKE_DESCRIPTOR, network: ["none", "open", "allow"] };

/** The fake's descriptor with GPUs on its linux configuration. */
export const gpuDescriptor = (gpu) => ({ ...FAKE_DESCRIPTOR, capabilities: [{ kind: "linux", groups: [...LINUX_GROUPS], gpu }, FAKE_DESCRIPTOR.capabilities[1]] });

export class NotFound extends Error {
	name = "NotFound";
}
export class Refused extends Error {
	name = "Refused";
}
export class Late extends Error {
	name = "Late";
}

/** A deferred: a promise and the hands that settle it. */
export function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

/**
 * The file the kernel opens for path in m: a component at a time, a symlinked directory in m.links followed as it is
 * met, so a ".." after one leaves its target, not the directory that holds the link.
 */
function opened(m, path) {
	let at = "";
	for (const part of path.split("/")) {
		if (part === "" || part === ".") continue;
		at = part === ".." ? at.slice(0, Math.max(0, at.lastIndexOf("/"))) : `${at}/${part}`;
		at = m.links?.get(at) ?? at;
	}
	return at || "/";
}

/** The file computerd's files.read opens for path in m: the path cleaned (filepath.Clean), then opened. */
const daemonOpens = (m, path) => (path.startsWith("/") ? opened(m, posix.normalize(path)) : path);

/** A stream an exec'd process writes, read as an async iterable until it ends, or fails with an error (fail). */
function feed() {
	const queue = [];
	let ended = false;
	let failed;
	let wake;
	return {
		push(text) {
			if (ended) return;
			queue.push(new Uint8Array(Buffer.from(text)));
			wake?.();
		},
		end() {
			ended = true;
			wake?.();
		},
		fail(error) {
			failed ??= error;
			ended = true;
			wake?.();
		},
		iterable: {
			async *[Symbol.asyncIterator]() {
				for (;;) {
					if (queue.length > 0) yield queue.shift();
					else if (failed) throw failed;
					else if (ended) return;
					else await new Promise((done) => (wake = done));
				}
			},
		},
	};
}

let counter = 0;
const START = Date.now();

/**
 * A fake host. Its calls answer plain values or throw, as src/host.ts says. Options:
 *  - facts: over the defaults (child daemon, vendor lifetime);
 *  - descriptor: the host's, FAKE_DESCRIPTOR by default (network none, an archil mount, a linux and a desktop
 *    configuration, no GPU);
 *  - create: "ok", "fail" (refused: nothing made), "hold" (answers once fake.release() is called, or throws the error
 *    fake.release(error) is given, having made nothing), "lost" (makes the
 *    machine, then throws Late: its id never comes back), "broken" (makes it, then throws a plain error);
 *  - starting: how many reads a new machine answers starting before it runs;
 *  - failed: words a new machine reads gone in, as the vendor's why, once it is done starting;
 *  - unlisted: how many listings a new machine is left out of;
 *  - flaps: for a new machine, whether each listing after its create shows it (true) or leaves it out (false), in turn,
 *    until they run out; then every listing shows it;
 *  - born(n): the creation time of the n-th machine made (1, 2, ...), or undefined for none; default the order made;
 *  - sha: "ok" or "lie"; install: the install's exit code; initFails: words init writes before it exits;
 *  - notListening: how many bridges find no daemon before one does;
 *  - holdsLoop: each open bridge holds node's event loop until it ends, as a real host's does (its process's pipes or
 *    its socket are handles node waits on); the fake's own streams are in memory and hold nothing, so without this a
 *    process whose bridges were never closed exits all the same;
 *  - box: what the daemon reports (hello patch, uid, gid, status, interfaces, reached, accepted, quiet, raised, and
 *    workspace, the stat of a synced folder's directory: { path, type, owner "uid:gid", mode }, else install's); what
 *    network none's gate reads of the probe: routes (default the loopback's alone; null reads routesError back),
 *    nameservers (default 127.0.0.53; null reads none back) and dns (port 53's listeners, default none; null reads
 *    no table back), and probe "no-gate" for a probe that
 *    reports none of the three; tripwire, how a probe with targets ends: "hang" (never answers), "timed out" (the
 *    daemon answers that the probe ran out its timeoutMs), "exit 1", "garbage" (stdout not its report) or "error"
 *    (exec.run answers an error); outside, what the diagnose script reads of the machine's own network: { answered,
 *    accepted }, of 1.1.1.1:443, 1.1.1.1:80 and 1.1.1.1:53/udp (default neither), or the text it writes instead;
 *  - display: "ok", "never", "dies", or, with the display up, "manager missing" (the window manager computerd starts
 *    finds no dbus-run-session) or "manager dies" (it ends at once);
 *  - lingers: { reads, lists, state } after a delete, a lingering read in state (running unless given); fileApi: false
 *    for a host with no upload;
 *  - download: true for a host with download (src/host.ts), which reads a machine's files as root; stage: how the
 *    read-stage script copies a file as the daemon's user, "ok", "fail" (it reads none), "short" (its copy one byte
 *    short, as a file that changed since the daemon read it) or "long" (the file 1 KiB longer than the daemon read it,
 *    as one a writer grew; the copy is held to read-stage's cap all the same); download holds a file to the byte cap
 *    it is given, as Daytona's does, and fails limit past it; a test may give a machine links (m.links, a Map of a
 *    symlinked directory's path to its target), which a file's open follows (opened): the daemon's, after it cleans the
 *    path as computerd does, and read-stage's cat, which opens the path as given; treePieces: how tree-pieces makes
 *    a pull's tar as the daemon's user, "ok" (the daemon's own tar, in pieces), "fail" (it makes none), "changed" (none,
 *    a file of it written meanwhile), or a function that answers one for each tar (its number and path), or
 *    { failsAt: k } (it ends before piece k) or { waits: n } (each piece is there at the n-th question after the
 *    first); the daemon's tar.pull and tree-pieces both give tarOfPath's archive;
 *  - timer: "ok" (extend moves the end and the deadline label: the vendor's timer, or with lifetime janitor the label
 *    alone, rounded up to a whole second), "limit" (extend throws a HostError limit, nothing moves), or "none" (a host
 *    with no extend);
 *  - onStep(step, machine): at the start of every host call and daemon request, so a test can abort a signal there; a
 *    daemon request it holds (a promise) holds that request's answer alone, as computerd answers each on its own;
 *  - hang: a script's kind ("install", ...) whose process never ends; killHangs: a process's kill that never settles;
 *  - archil: root verbs' answers, as fake-archil.mjs's;
 *  - sockets: the path sockets every machine holds, which the sockets script, and start before init, close where a
 *    pattern names them; socketsFail: a path among them whose chmod fails (start then says so and starts nothing);
 *    startFails: words start writes as it exits 1 with every bus closed, init never started;
 *  - stale: the listing reads each machine as its create made it, running, forever: it keeps a deleted machine, and
 *    shows create's end and labels after a timer moved (E2B's Sandbox.list, read live 11-14). get stays current.
 *  - clock ({ now() }) with the vendor's own timers on it: idle, the ms after which it ends a machine no exec reached;
 *    backstop, the vendor's delete timer set from the request's backstopAt, read back as endsAt, which ends the machine
 *    there.
 *  - onBoot(m): with facts.connect "dial" (no exec, no upload), called once a create's machine has started init from its
 *    boot env (MachineRequest.boot): the dialer (fake-dial-host.mjs).
 *  - bake: a host with a bake hook (src/host.ts MachineBake): "ok" (its snapshot keeps the machine's daemon and its
 *    root-only paths as an image, fake.images, which a create of that image starts with in place, its marker gone),
 *    "fail" (the snapshot throws), or "hold" (the snapshot answers once fake.releaseBake() is called); bakeScope, the
 *    hook's scope (default one of this fake's own); expiresIn, ms after which the vendor drops an image it made.
 *    fake.tamper(image) makes an image's daemon read another sha256 from then on; fake.bakes lists each snapshot,
 *    fake.forgotten each image the hook was asked to delete. find: the hook has find (MachineBake.find), which answers
 *    the held image of that name and lists each name asked in fake.finds; images: the images the vendor holds as the
 *    fake starts, [ref, { name, daemon, lastUsedAt? }] pairs, as another process's bake left them. listImages: the
 *    hook has images (MachineBake.images), which answers the held images whose names start with the prefix, with their
 *    lastUsedAt (a Date) where they have one, or throws when listImages is "fail"; each prefix asked is in fake.listings.
 *    fake.bakes[i].ran lists the commands run on the seed before its snapshot, and .open its processes still open then.
 *    idByName: the snapshot's id is its name's (`team/<name>:default`), as E2B answers it, so a bake of a name made
 *    before builds over it: the same id, now the new build's.
 *  - build: with bake, the hook has build (MachineBake.build), Daytona's way: "ok" (the image, named the bake's name,
 *    holds the daemon given and the entrypoint's script, which only idles: a machine of it starts as a baked one does),
 *    "fail" (it throws), or "hold" (it answers once fake.releaseBake() is called). Each build is in fake.builds. Each
 *    build has an id of its own (BakedImage.build, Daytona's snapshot id), which find answers too; a build of a name the
 *    fake holds answers that build, as Daytona's 409 does, and builds nothing.
 *  - answersMachine: create answers the machine as the vendor's answer reads it ({ id, machine }), as Daytona's POST does.
 *  - facts.uniqueNames: create throws a HostError exists for a name a machine not deleted carries, as Daytona's 409.
 *  - oneShot: the host has run (MachineHost.run), Daytona's process/execute: one call runs a whole command as exec
 *    would, its output whole once it ends ("joined": both streams in stdout, as Daytona answers them). Each is in fake.oneShots ({ machine, kind }), and fake.calls as `once <kind>`.
 *  - readyBreaks: how many ready-stdio bridges have their streams break before ready says a word, as a vendor's log
 *    stream that dropped: nothing on stderr, stdout failed, whatever ready did in the machine.
 *  - tunnel: the host has port (MachineHost.port): "ok" answers the port's URL on the fake's edge and its token, and
 *    records each in fake.tunnels; "fail" throws in the vendor's words. Give it a descriptor that declares ports.
 *    portOut: words port-out fails in (exit 4), as one whose port the vendor's own service holds; without it, port-out
 *    serves (m.portsOut) once a running process.start of port-in serves its socket, else exits 3. oneStream: those
 *    words come on stdout, as a vendor's exec that answers its output as one stream (Daytona's) says them.
 * fake.events records every exec by script or verb, every daemon method and every delete, per machine.
 */
export function fakeHost({
	facts = {},
	create = "ok",
	starting = 0,
	failed,
	unlisted = 0,
	flaps = [],
	born,
	sha = "ok",
	install = 0,
	initFails,
	notListening = 0,
	holdsLoop = false,
	box: boxPatch = {},
	display = "ok",
	lingers,
	fileApi = true,
	download = false,
	stage = "ok",
	treePieces = "ok",
	onStep = () => {},
	archil = {},
	timer = "ok",
	hang,
	killHangs = false,
	sockets = [],
	socketsFail,
	startFails,
	rootOnlyFail,
	volumesFail,
	deleteVolume,
	stale = false,
	descriptor = FAKE_DESCRIPTOR,
	clock = { now: () => Date.now() },
	idle,
	backstop = false,
	onBoot = () => {},
	bake,
	bakeScope = `fake-scope-${++counter}`,
	expiresIn,
	find = false,
	images = [],
	listImages = false,
	idByName = false,
	build,
	answersMachine = false,
	oneShot = false,
	readyBreaks = 0,
	tunnel,
	portOut,
	oneStream = false,
} = {}) {
	const machines = new Map();
	const held = [];
	const heldBakes = [];
	const fake = { machines, calls: [], events: [], requests: [], notices: [], rootRuns: [], syncs: [], uploads: [], stages: [], trees: [], downloads: [], images: new Map(images), bakes: [], builds: [], forgotten: [], finds: [], listings: [], oneShots: [], tunnels: [] };
	let waitingBridges = notListening;
	const step = async (name, ctx, machine) => {
		fake.calls.push([name, machine?.id]);
		await onStep(name, machine);
		if (ctx?.signal?.aborted) throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
	};
	const gone = (m) => m === undefined || (m.deleted && !(m.lingering?.reads > 0));
	/** The vendor's own timers, read when a call reaches m: idle, then the backstop, end it. */
	const timers = (m) => {
		if (m === undefined || m.deleted) return;
		const now = clock.now();
		const why = idle !== undefined && now - m.touched >= idle ? "idle" : backstop && m.request && now >= Date.parse(m.request.backstopAt) ? "backstop" : undefined;
		if (why === undefined) return;
		m.deleted = true;
		fake.events.push({ machine: m.id, what: `ended (${why})` });
	};

	const add = ({ labels = {}, network = "none", image = "img", lifetimeMs = 600_000, state = "running", startingReads = 0, box: extra = {} } = {}) => {
		const n = ++counter;
		const id = `m${String(n).padStart(8, "0")}`;
		const createdAt = born === undefined ? new Date(START + n) : born(machines.size + 1);
		const machine = {
			id,
			createdAt,
			touched: clock.now(),
			labels: { ...labels },
			network,
			image,
			state,
			startingReads,
			/** Its kernel's boot id: another after each start from its disk. */
			boot: `boot-${n}`,
			endsAt: new Date(Date.now() + lifetimeMs),
			files: new Map(),
			processes: [],
			portsOut: [],
			deleted: false,
			hidden: 0,
			box: {
				hello: { protocol: PROTOCOL_VERSION, version: VERSION, os: "linux", kind: "linux", arch: "amd64", groups: [...LINUX_GROUPS], fence: "netns" },
				uid: 2510,
				gid: 2510,
				status: {},
				kernel: "6.1.102",
				interfaces: ["lo"],
				cwd: "/work",
				exe: DAEMON,
				...boxPatch,
				...extra,
			},
		};
		machines.set(id, machine);
		return machine;
	};

	/** The machine as get and list read it. */
	const view = (m) => ({
		id: m.id,
		labels: { ...m.labels },
		state: m.deleted || m.why !== undefined ? "gone" : m.state,
		...(m.createdAt === undefined ? {} : { createdAt: new Date(m.createdAt) }),
		endsAt: new Date(m.endsAt),
		...(m.why === undefined ? {} : { why: m.why }),
	});

	/** What the daemon in m answers to one request. */
	function answer(m, { method, params }, link) {
		const result = (value) => ({ result: value });
		const error = (kind, message) => ({ error: { code: -32000, message, data: { kind } } });
		const displayUp = m.init?.display && m.displayUp;
		if (method === "hello") {
			const groups = displayUp ? [...DESKTOP_GROUPS] : [...LINUX_GROUPS];
			if (m.xvfb && (display === "ok" || display.startsWith("manager "))) m.displayUp = true;
			const windowManager = windowManagerOf(m, displayUp);
			return result({ ...m.box.hello, groups, kind: displayUp ? "desktop" : "linux", ...(windowManager ? { windowManager } : {}), ...(m.box.helloPatch ?? {}) });
		}
		if (method === "ping") return result({});
		// One holder at a time, as computerd's gate: init keeps the number, and so does the connection that took it (link).
		if (method === "holder.take" && !m.box.noHolders) {
			if (params.holder < (m.init.holder ?? 0)) return error("refused", "a later holder has this computer");
			m.init.holder = link.holder = params.holder;
			return result({ holder: params.holder });
		}
		if (link?.holder < m.init?.holder) return error("refused", "a later holder has this computer");
		if (method === "files.read" && params.path === "/proc/self/mounts") return result({ data: Buffer.from(mountsOf(m.box)).toString("base64"), size: 0, eof: true });
		if (method === "mount.sync") {
			fake.syncs.push(m.id);
			// A helper that is up and never answers, as one on a slow machine: says nothing of the hold.
			if (m.box.syncSilent) return undefined;
			if (!m.box.served) return error("not_found", "no Archil sync server at /run/agentrun-archil/archil.sock");
			return result({ exitCode: m.box.syncExit ?? 0 });
		}
		if (method === "files.read" && params.path === "/proc/self/status") {
			const { uid, gid } = m.box;
			const fields = { Uid: `${uid}\t${uid}\t${uid}\t${uid}`, Gid: `${gid}\t${gid}\t${gid}\t${gid}`, Groups: "", NoNewPrivs: "1", CapInh: NO_CAPS, CapPrm: NO_CAPS, CapEff: NO_CAPS, CapBnd: NO_CAPS, CapAmb: NO_CAPS, Seccomp: "2", ...m.box.status };
			const text = Object.entries(fields).map(([k, v]) => `${k}:\t${v}\n`).join("");
			return result({ data: Buffer.from(text).toString("base64"), size: text.length, eof: true });
		}
		if (method === "files.read" && params.path === POLICY) {
			// The form init's proxy serves, as init wrote it; box.policy stands for another.
			if (!m.init?.network) return error("not_found", `${params.path}: no such file`);
			const text = `${m.box.policy ?? m.init.network}\n`;
			return result({ data: Buffer.from(text).toString("base64"), size: text.length, eof: true });
		}
		if (method === "files.read" && params.path === "/proc/self/net/dev") {
			const text = netDevText(m.box.interfaces);
			return result({ data: Buffer.from(text).toString("base64"), size: text.length, eof: true });
		}
		if (method === "files.read" && m.files.has(daemonOpens(m, params.path))) {
			// A regular file, as computerd reads one: at most one chunk from the offset, eof once the read reaches its size.
			const bytes = m.files.get(daemonOpens(m, params.path));
			const offset = params.offset ?? 0;
			const length = params.length ?? MAX_CHUNK_BYTES;
			const data = bytes.subarray(offset, offset + length);
			return result({ data: data.toString("base64"), eof: data.length < length || offset + data.length >= bytes.length, size: bytes.length });
		}
		if (method === "files.write" && params.offset === undefined && !params.append) {
			// A whole file, replaced, as computerd writes one with neither offset nor append.
			const bytes = Buffer.from(params.data, "base64");
			m.files.set(daemonOpens(m, params.path), bytes);
			return result({ size: bytes.length });
		}
		if (method === "tar.pull.begin") {
			const tar = tarOfPath(m, params.path);
			if (tar === undefined) return error("not_found", `${params.path}: no such file or directory`);
			m.pulls ??= new Map();
			m.pullCount = (m.pullCount ?? 0) + 1;
			const id = `pull-${m.pullCount}`;
			m.pulls.set(id, { tar, read: 0 });
			return result({ id });
		}
		if (method === "tar.pull.read") {
			const pull = m.pulls?.get(params.id);
			if (pull === undefined) return error("not_found", `no pull "${params.id}" on this connection: it ended, or was never begun`);
			const size = params.maxBytes ?? MAX_CHUNK_BYTES;
			const data = pull.tar.subarray(pull.read, pull.read + size);
			pull.read += data.length;
			return result({ data: data.toString("base64"), eof: data.length < size });
		}
		if (method === "tar.pull.end") {
			m.pulls?.delete(params.id);
			return result({});
		}
		if (method === "files.stat") {
			if (params.path === "/proc/self/cwd") return result({ path: params.path, type: "symlink", target: m.box.cwd });
			if (params.path === "/proc/self/exe") return result({ path: params.path, type: "symlink", target: m.box.exe });
			const dir = (type, owner, mode) => {
				const [uid, gid] = owner.split(":").map(Number);
				return result({ type, size: 4096, mode, mtimeMs: 0, uid, gid });
			};
			if (params.path === "/work") return dir("dir", `${m.box.uid}:${m.box.gid}`, 0o755);
			const workspace = m.box.workspace;
			if (workspace !== undefined && params.path === workspace.path) return dir(workspace.type, workspace.owner, workspace.mode);
			return error("not_found", `${params.path}: no such file`);
		}
		if (method === "exec.run") {
			const argv = params.argv;
			if (argv[0] === DAEMON && argv[1] === "probe") {
				if (argv[2] === "--listening") {
					const ports = m.box.listening;
					const exitCode = ports === null ? 4 : ports?.includes(Number(argv[3])) ? 0 : 3;
					const stderr = Buffer.from(m.box.listenerError ?? "").toString("base64");
					return result({ exitCode, stdout: "", stderr, timedOut: false, truncated: false });
				}
				// Init's egress relay answers on the loopback where init started a proxy, unless the box says it is down.
				const relayed = m.init?.network && m.box.relay !== "down" ? [RELAY] : [];
				const targets = argv.slice(2).filter((_, i) => i % 2 === 1);
				if (targets.length > 0 && m.box.tripwire === "hang") return undefined;
				if (targets.length > 0 && m.box.tripwire === "timed out") return result({ exitCode: -1, stdout: "", stderr: "", timedOut: true, truncated: false });
				if (targets.length > 0 && m.box.tripwire === "error") return error("denied", "exec.run: the probe could not be started");
				if (targets.length > 0 && m.box.tripwire === "exit 1") return result({ exitCode: 1, stdout: "", stderr: Buffer.from("computerd probe: socket: too many open files\n").toString("base64"), timedOut: false, truncated: false });
				if (targets.length > 0 && m.box.tripwire === "garbage") return result({ exitCode: 0, stdout: Buffer.from("not json\n").toString("base64"), stderr: "", timedOut: false, truncated: false });
				const routes = m.box.routes === undefined ? LOOPBACK_ROUTES : m.box.routes;
				const report = {
					uid: m.box.uid,
					gid: m.box.gid,
					kernel: m.box.kernel,
					interfaces: m.box.interfaces,
					quiet: m.box.quiet ?? [],
					raised: m.box.raised ?? [],
					routes,
					...(routes === null ? { routesError: m.box.routesError ?? "cannot dump the inet routes over rtnetlink: operation not supported" } : {}),
					nameservers: m.box.nameservers === undefined ? ["127.0.0.53"] : m.box.nameservers,
					dns: m.box.dns === undefined ? { listeners: [], incomplete: [] } : m.box.dns,
					reached: [...(m.box.reached ?? []), ...relayed.filter((t) => targets.includes(t))],
					accepted: m.box.accepted ?? targets.filter((t) => !t.endsWith("/udp") && !t.startsWith("[") && t !== RELAY),
				};
				if (m.box.probe === "no-accepted") delete report.accepted;
				if (m.box.probe === "no-gate") for (const key of ["routes", "routesError", "nameservers", "dns"]) delete report[key];
				return result({ exitCode: 0, stdout: Buffer.from(`${JSON.stringify(report)}\n`).toString("base64"), stderr: "", timedOut: false, truncated: false });
			}
			if (argv[0] === "env") return result({ exitCode: 0, stdout: Buffer.from(`HOME=${m.box.cwd}\n`).toString("base64"), stderr: "", timedOut: false, truncated: false });
			// openExisting's look at the folder it is to work in: what the box says of it, by default a folder to work in.
			if (scriptOfWords(argv)?.kind === "folder") return result({ exitCode: m.box.folderExit ?? 0, stdout: "", stderr: "", timedOut: false, truncated: false });
			// A command still running: its answer comes once it ends, which a test never lets it.
			if (argv[0] === "sleep") return undefined;
			return result({ exitCode: 0, stdout: Buffer.from(`${argv.join(" ")}\n`).toString("base64"), stderr: "", timedOut: false, truncated: false });
		}
		if (method === "process.start") {
			const entry = { id: `p${m.processes.length + 1}`, pid: 100 + m.processes.length, argv: params.argv, running: true, exitCode: null, signal: null, stderr: "" };
			if (params.argv[0] === "Xvfb") {
				m.xvfb = entry;
				if (display === "dies") Object.assign(entry, { running: false, exitCode: 1, stderr: "(EE) Fatal server error:\n(EE) Cannot establish any listening sockets\n" });
			}
			m.processes.push(entry);
			return result({ id: entry.id, pid: entry.pid });
		}
		if (method === "process.wait") {
			const entry = m.processes.find((p) => p.id === params.id);
			return entry ? result({ running: entry.running, exitCode: entry.exitCode, signal: entry.signal }) : error("not_found", `no process ${params.id}`);
		}
		if (method === "process.read") {
			const entry = m.processes.find((p) => p.id === params.id);
			return result({ data: Buffer.from(entry.stderr).toString("base64"), offset: 0, next: entry.stderr.length, exited: !entry.running });
		}
		if (method === "deadline.extend") {
			const to = Date.parse(params.at);
			if (!m.init?.max) return error("unsupported", "this computer's deadline cannot move");
			if (to > Date.parse(m.init.max)) return error("limit", `${params.at} is past the maximum deadline ${m.init.max}`);
			if (to < Date.parse(m.init.deadline)) return error("invalid", `${params.at} is earlier than the deadline`);
			m.init.deadline = new Date(to).toISOString();
			return result({ at: m.init.deadline });
		}
		return error("unsupported", `${method} is not a method`);
	}

	/** One process: what it writes, its stdin, its end. m.open counts the machine's processes that have not exited. */
	function processOf(m, what) {
		const out = feed();
		const err = feed();
		const done = deferred();
		let exitCode;
		const chunks = [];
		m.open = (m.open ?? 0) + 1;
		const proc = {
			m,
			out,
			err,
			chunks,
			stdinEnded: false,
			onEnd: undefined,
			onWrite: undefined,
			exit(code, stderr = "") {
				if (exitCode !== undefined) return;
				if (stderr) err.push(stderr);
				exitCode = code;
				m.open--;
				out.end();
				err.end();
				done.resolve(code);
			},
			/** Its stdout fails with error (a vendor's exec stream that broke), and it ends with code 255. */
			break(error) {
				if (exitCode !== undefined) return;
				exitCode = 255;
				m.open--;
				out.fail(error);
				err.end();
				done.resolve(255);
			},
			api: {
				stdout: out.iterable,
				stderr: err.iterable,
				async write(bytes) {
					if (exitCode !== undefined) throw new Error(`${what} has ended`);
					chunks.push(Buffer.from(bytes));
					await proc.onWrite?.(Buffer.from(bytes));
				},
				async end() {
					proc.stdinEnded = true;
					await proc.onEnd?.();
				},
				wait: () => done.promise,
				async kill() {
					fake.events.push({ machine: m.id, what: `kill ${what}` });
					if (killHangs) return new Promise(() => {});
					proc.exit(137);
				},
			},
		};
		return proc;
	}

	/** init, once the daemon is in place: what start (child) or the entrypoint (pid1) runs. */
	function startInit(m, { deadline, user, display: shown = "", max = "", network = "", windowManager = false, publicEgress = "" }) {
		if (initFails !== undefined || m.daemon === undefined) {
			m.initLog = `${initFails ?? `sh: ${DAEMON}: not found`}\n`;
			return;
		}
		const [uid, gid] = user.split(":").map(Number);
		Object.assign(m.box, { uid, gid });
		m.init = { deadline, user, display: shown, max, network, windowManager, publicEgress };
	}

	/** verify's arguments, [d, e, n, k, u], on m: the daemon there read back (another sha256 for one fake.tamper reached),
	 *  held to e; then the synced folder and the marker. Its words and exit code, as the script's. */
	function verified(m, [daemon, expected, nonce, workspace, owner]) {
		fake.verified = [...(fake.verified ?? []), { machine: m.id, expected, nonce }];
		if (m.daemon === undefined) return { out: `the daemon at ${daemon} is not root's alone: ${daemon} is missing, owner none\n`, code: 6 };
		const read = m.daemon.tampered ? "1".repeat(64) : createHash("sha256").update(m.daemon.bytes).digest("hex");
		let out = `sha256 ${read}\n`;
		if (read !== expected) return { out: `${out}the daemon at ${daemon} reads sha256 ${read}, not ${expected || "none"}, so it is not started\n`, code: 7 };
		if (workspace) m.box.workspace ??= { path: workspace, type: "dir", owner, mode: 0o700 };
		if (nonce) m.daemon.marker = nonce;
		return { out, code: 0 };
	}

	/**
	 * hello's windowManager where init was given --window-manager: starting until the display is up and on the first hello
	 * after, then running, or with display "manager missing" or "manager dies", ended in computerd's words.
	 */
	function windowManagerOf(m, displayUp) {
		if (!m.init?.windowManager) return undefined;
		const words = "the window manager computerd started (dbus-run-session -- xfwm4 --compositor=off --sm-client-disable)";
		if (!displayUp) return { state: "starting" };
		m.managerHellos = (m.managerHellos ?? 0) + 1;
		if (m.managerHellos === 1) return { state: "starting" };
		if (display === "manager missing") return { state: "ended", why: `${words} ended with exit code 127 within 1 s of starting on ${m.init.display}: sh: 1: exec: dbus-run-session: not found` };
		if (display === "manager dies") return { state: "ended", why: `${words} ended with exit code 1 within 1 s of starting on ${m.init.display}: Xfconf could not be initialized` };
		return { state: "running" };
	}

	/**
	 * The session buses the patterns name closed, as the sockets script closes them (a pattern matched as a shell's: *
	 * any characters but "/", the rest as written), each said on proc's stdout: true where one failed (socketsFail).
	 */
	function closeSockets(proc, patterns) {
		const named = (path) => patterns.some((pattern) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`).test(path));
		let failed = false;
		for (const path of sockets.filter(named).sort()) {
			if (path === socketsFail) failed = true;
			proc.out.push(`${path === socketsFail ? "failed" : "closed"} ${path}\n`);
		}
		return failed;
	}

	/**
	 * The install script's work on m, its words on proc's stdout: [exit code, stderr]. install: [s, d, h, r, a?, e?, n?, k?,
	 * u?]. The staged file is the daemon's gzip, unpacked as the script's gzip -dc does: one that is not a whole gzip fails
	 * as an install does (exit 5). With a and e, the daemon is moved into place only once it reads e (sha "lie": it reads
	 * 64 zeros), as the script checks it (exit 7, nothing moved).
	 */
	function installOn(m, proc, [staging, daemon, , , atomic, sha256, nonce, workspace, owner]) {
		const packed = m.files.get(staging);
		let bytes;
		try {
			bytes = packed === undefined ? undefined : gunzipSync(packed);
		} catch {
			bytes = undefined;
		}
		if (install !== 0 || bytes === undefined) {
			proc.out.push(`installing the daemon at ${daemon} failed\n`);
			return [install || 5, ""];
		}
		const read = sha === "lie" ? "0".repeat(64) : createHash("sha256").update(bytes).digest("hex");
		if (atomic === "1" && sha256 && read !== sha256) {
			proc.out.push(`sha256 ${read}\nthe daemon written to ${daemon}.part reads sha256 ${read}, not ${sha256}, so it is not moved into place\n`);
			return [7, ""];
		}
		m.files.delete(staging);
		// A synced folder's directory, made the computer user's before init (box.workspace stands for another).
		if (workspace) m.box.workspace ??= { path: workspace, type: "dir", owner, mode: 0o700 };
		m.daemon = { path: daemon, bytes, atomic: atomic === "1", sha256, ...(nonce ? { marker: nonce } : {}) };
		proc.out.push(`installer 0 root\nsha256 ${read}\n`);
		if (m.pid1) maybeEntry(m);
		return [0, ""];
	}

	/**
	 * start's work on m, its words on proc's stdout: [exit code, stderr]. start: [k, k patterns, log, "sh", "-c", INIT, "sh",
	 * d, t, w, h, r, v?, m?, n?, g?, e?]: the session buses the patterns name closed, as the sockets script closes them, then
	 * init started, only once every one closed.
	 */
	function startOn(m, proc, args) {
		const count = Number(args[0]);
		const patterns = args.slice(1, 1 + count);
		const [, , , , , , deadline, user, , , shown = "", max = "", network = "", manager = "", publicEgress = ""] = args.slice(1 + count);
		if (closeSockets(proc, patterns)) {
			proc.out.push(`${START_REFUSED}\n`);
			return [1, ""];
		}
		if (startFails !== undefined) return [1, startFails];
		startInit(m, { deadline, user, display: shown, max, network, windowManager: manager !== "", publicEgress });
		return [0, ""];
	}

	/** Runs one argv as the machine's root shell would. */
	function run(m, argv) {
		const script = scriptOfWords(argv);
		const verb = script === undefined ? rootVerb(argv) : script.kind === "end-programs" ? script.kind : undefined;
		const kind = verb ?? script?.kind ?? (argv[2]?.includes("base64 -d") ? "upload" : argv[2]?.includes("touch") ? "touch" : argv.join(" "));
		fake.events.push({ machine: m.id, what: `run ${kind}` });
		const proc = processOf(m, kind);
		if (hang !== undefined && hang === kind) return proc;
		if (verb !== undefined) {
			const go = () => {
				const stdin = chunks(proc);
				fake.rootRuns.push({ machine: m.id, verb, argv, stdin });
				const given = archil[verb];
				if (given === "hang") return;
				const answered = typeof given === "function" ? given(argv, stdin, m.box) : (given ?? (verb === "preflight" ? { exitCode: 0, output: GOOD_PREFLIGHT } : { exitCode: 0, output: "" }));
				if (answered.exitCode === 0) {
					if (verb === "share") m.box.mounted = { disk: argv[2], region: argv[3], folder: "" };
					if (verb === "mount" || verb === "revoke") m.box.mounted = { disk: argv[2], region: argv[3], folder: argv[4] };
					if (verb === "serve") m.box.served = true;
					// The view script's argv: sh -c VIEW sh <disk> <region> <view> <at> <archil>.
					if (verb === "view") m.box.view = { disk: argv[4], region: argv[5] };
					if (verb === "checkin") Object.assign(m.box, { mounted: undefined, served: false });
				}
				if (answered.output) proc.out.push(answered.output);
				proc.exit(answered.exitCode);
			};
			if (STDIN_VERBS.has(verb)) proc.onEnd = async () => go();
			else queueMicrotask(go);
			return proc;
		}
		if (kind === "upload") {
			// `head -c <length> | base64 -d > <path>`: done once the base64 text's length has come, end of stdin or not.
			const length = Number(argv[5]);
			let stored = false;
			const done = async () => {
				const text = Buffer.concat(proc.chunks).toString("latin1");
				if (text.length < length || stored) return;
				stored = true;
				// `... | base64 -d | gzip -dc > <path>`: a host that sends the bytes compressed (Archil's upload).
				const gzipped = argv[2].includes("gzip -dc");
				const decoded = Buffer.from(text.slice(0, length), "base64");
				const sent = gzipped ? gunzipSync(decoded) : decoded;
				m.files.set(argv[4], sent);
				fake.uploads.push({ machine: m.id, path: argv[4], through: "exec", bytes: sent, ...(gzipped ? { gzipped: decoded.length } : {}) });
				proc.exit(0);
			};
			proc.onWrite = done;
			proc.onEnd = async () => {
				await done();
				proc.exit(1, "base64: invalid input\n");
			};
			return proc;
		}
		if (kind === "touch") {
			queueMicrotask(() => {
				m.files.set(argv[4], Buffer.alloc(0));
				if (m.pid1 && m.files.has(m.pid1.gate ?? "")) maybeEntry(m);
				proc.exit(0);
			});
			return proc;
		}
		if (kind === "install") {
			queueMicrotask(() => {
				const [code, stderr] = installOn(m, proc, script.args);
				proc.exit(code, stderr);
			});
			return proc;
		}
		if (kind === "start") {
			queueMicrotask(() => {
				const [code, stderr] = startOn(m, proc, script.args);
				proc.exit(code, stderr);
			});
			return proc;
		}
		if (kind === "boot") {
			// boot: [install's nine arguments, then start's]: start only once install exited 0, which says so when it did not.
			queueMicrotask(() => {
				const [installed] = installOn(m, proc, script.args.slice(0, 9));
				if (installed !== 0) {
					proc.out.push(`${INSTALL_REFUSED}\n`);
					return proc.exit(installed);
				}
				const [code, stderr] = startOn(m, proc, script.args.slice(9));
				proc.exit(code, stderr);
			});
			return proc;
		}
		if (kind === "sockets") {
			queueMicrotask(() => proc.exit(closeSockets(proc, script.args) ? 1 : 0));
			return proc;
		}
		if (kind === "root-only") {
			// The paths made root's alone, recorded on the machine; rootOnlyFail: the script's words and exit 5.
			queueMicrotask(() => {
				if (rootOnlyFail !== undefined) {
					proc.out.push(`${rootOnlyFail}\n`);
					return proc.exit(5);
				}
				m.rootOnly = [...script.args];
				proc.exit(0);
			});
			return proc;
		}
		if (kind === "volumes") {
			// volumes: [u, paths...]: each named volume's mount made u's, recorded on the machine; volumesFail: its words, exit 5.
			queueMicrotask(() => {
				if (volumesFail !== undefined) {
					proc.out.push(`${volumesFail}\n`);
					return proc.exit(5);
				}
				m.volumes = [...script.args];
				proc.exit(0);
			});
			return proc;
		}
		if (kind === "verify") {
			// verify: [d, e, n, k, u]: the daemon in place read back and held to e, then the folder and the marker.
			queueMicrotask(() => {
				const said = verified(m, script.args);
				proc.out.push(said.out);
				if (said.code === 0 && m.pid1) maybeEntry(m);
				proc.exit(said.code);
			});
			return proc;
		}
		if (kind === "ready") {
			queueMicrotask(() => {
				const [code, stderr] = readyOn(m, proc, script.args);
				proc.exit(code, stderr);
			});
			return proc;
		}
		if (kind === "ready-stdio") {
			// ready-stdio: [d, r, then ready's arguments]: ready with every word of it on stderr (none on stdout, where the
			// protocol's first frame goes), and only once it passed, the done line, then the bridge.
			queueMicrotask(() => {
				if (readyBreaks > 0) {
					readyBreaks--;
					return proc.break(new Error("the log stream broke"));
				}
				const [code, stderr] = readyOn(m, { out: proc.err }, script.args.slice(2));
				if (stderr) proc.err.push(stderr);
				if (code !== 0) return proc.exit(code);
				proc.err.push(`${READY_DONE}\n`);
				bridgeOn(m, proc);
			});
			return proc;
		}
		if (kind === "read-stage") {
			// read-stage: [uid, gid, path, copy, max]: the file as the daemon's user reads it, at most max bytes of it (head
			// -c), copied to a path of root's.
			const [uid, gid, path, copy, max] = script.args;
			queueMicrotask(() => {
				fake.stages.push({ machine: m.id, uid, gid, path, copy, max: max === undefined ? undefined : Number(max) });
				const found = m.files.get(opened(m, path));
				if (stage === "fail" || found === undefined) return proc.exit(1, `cat: ${path}: Permission denied\n`);
				// "long": the file grew since the daemon read its size.
				const bytes = stage === "long" ? Buffer.concat([found, Buffer.alloc(1024, 7)]) : found;
				const capped = max === undefined ? bytes : bytes.subarray(0, Number(max));
				m.files.set(copy, Buffer.from(stage === "short" ? capped.subarray(0, -1) : capped));
				proc.exit(0);
			});
			return proc;
		}
		if (kind === "tree-pieces" || kind === "tree-next") {
			// tree-pieces: [uid, gid, path, dir, bytes, idle, the cutting's script]: the pull's tar as the daemon's user makes it,
			// its first piece written to dir/1; tree-next: [dir, k]: the piece before taken away, and the next one written.
			const [dir, k] = kind === "tree-next" ? [script.args[0], Number(script.args[1])] : [script.args[3], 1];
			queueMicrotask(() => {
				if (kind === "tree-pieces") {
					const [uid, gid, path, , bytes] = script.args;
					const how = typeof treePieces === "function" ? treePieces(fake.trees.length + 1, path) : treePieces;
					fake.trees.push({ machine: m.id, uid, gid, path, dir, bytes: Number(bytes), asked: [], how });
					if (how === "changed") return proc.exit(1, "tar: secret-name.csv: file changed as we read it\n");
					if (how === "fail" || tarOfPath(m, path) === undefined) return proc.exit(1, `find: '${path}': Permission denied\n`);
				}
				const tree = fake.trees.find((each) => each.dir === dir);
				if (tree === undefined || tree.gone) return proc.exit(1, "the tar was taken away\n");
				tree.asked.push(k);
				m.files.delete(`${dir}/${k - 1}`);
				if (tree.how.failsAt === k) return proc.exit(1, "tar: x: File shrank by 5 bytes; padding with zeros\n");
				if (tree.asked.filter((each) => each === k).length <= (tree.how.waits ?? 0)) return proc.out.push("wait\n"), proc.exit(0);
				tree.tar ??= tarOfPath(m, tree.path);
				const piece = tree.tar.subarray((k - 1) * tree.bytes, k * tree.bytes);
				if (piece.length > 0) m.files.set(`${dir}/${k}`, Buffer.from(piece));
				proc.out.push(piece.length === 0 ? "none\n" : piece.length < tree.bytes ? "last\n" : "more\n");
				proc.exit(0);
			});
			return proc;
		}
		if (kind === "tree-unstage") {
			queueMicrotask(() => {
				const [dir] = script.args;
				for (const path of [...m.files.keys()]) if (path.startsWith(`${dir}/`)) m.files.delete(path);
				for (const tree of fake.trees) if (tree.dir === dir) tree.gone = true;
				proc.exit(0);
			});
			return proc;
		}
		if (kind === "read-unstage") {
			queueMicrotask(() => {
				m.files.delete(script.args[0]);
				proc.exit(0);
			});
			return proc;
		}
		if (kind === "diagnose") {
			// computerd probe --diagnose as root, in the machine's own network: every target refused, but those box.outside
			// names under answered or accepted; a string is what it writes in its report's place.
			queueMicrotask(() => {
				if (m.files.get(script.args[1])?.toString() === m.boot) return proc.out.push("read closed in this boot\n"), proc.exit(0);
				if (m.daemon === undefined) return proc.exit(6, `the daemon at ${script.args[0]} is not root's alone: ${script.args[0]} is missing, owner none\n`);
				const { outside = {} } = m.box;
				if (typeof outside === "string") return proc.out.push(outside), proc.exit(0);
				const { answered = [], accepted = [] } = outside;
				const outcome = (at) => (answered.includes(at) ? "answered" : accepted.includes(at) ? "accepted" : "refused");
				const results = [["1.1.1.1", 443, "tcp"], ["1.1.1.1", 80, "tcp"], ["1.1.1.1", 53, "udp"]].map(([target, port, proto]) => ({ target, port, proto, outcome: outcome(`${target}:${port}${proto === "udp" ? "/udp" : ""}`), bytes: 0, detail: "" }));
				const verdict = answered.length > 0 ? "egress" : accepted.length > 0 ? "accepted-only" : "none";
				proc.out.push(`${JSON.stringify({ uid: 0, gid: 0, kernel: m.box.kernel, verdict, results })}\n`);
				proc.exit(0);
			});
			return proc;
		}
		if (kind === "closed") {
			queueMicrotask(() => {
				m.files.set(script.args[0], Buffer.from(m.boot));
				proc.exit(0);
			});
			return proc;
		}
		if (kind === "log") {
			queueMicrotask(() => {
				proc.out.push(m.initLog ?? "");
				proc.exit(0);
			});
			return proc;
		}
		if (kind === "port-out") {
			// computerd port-out [d, port, socket, uid]: it serves once port-in, started through the daemon, serves the socket;
			// portOut's words make it fail as one whose port something else holds.
			queueMicrotask(() => {
				const [, port, socket, uid] = script.args;
				if (portOut !== undefined && oneStream) return proc.out.push(`computerd: port-out: ${portOut}\n`), proc.exit(4);
				if (portOut !== undefined) return proc.exit(4, `computerd: port-out: ${portOut}\n`);
				const served = m.processes.some((p) => p.running && p.argv.join(" ") === `${DAEMON} port-in --port ${port} --socket ${socket}`);
				if (!served) return proc.exit(3, `computerd: port-out: port-in does not serve ${socket}\n`);
				m.portsOut.push({ port: Number(port), socket, uid });
				proc.exit(0);
			});
			return proc;
		}
		// running-stdio: the bridge where a computerd runs; where none does, it ends and runs nothing of the disk's.
		if (kind === "running-stdio" && m.init === undefined) {
			queueMicrotask(() => proc.exit(7, "no computerd runs\n"));
			return proc;
		}
		if (kind === "stdio" || kind === "running-stdio") {
			bridgeOn(m, proc);
			return proc;
		}
		queueMicrotask(() => proc.exit(127, `the fake host runs only the adapter's scripts, not ${argv.join(" ").slice(0, 80)}`));
		return proc;
	}

	/**
	 * ready's work on m, its words on proc.out: [exit code, stderr]. ready: [r, r root-only paths, init's home and socket
	 * folder, verify's five, then start's]: each step only once the one before passed. The folders made are m.made.
	 */
	function readyOn(m, proc, scriptArgs) {
		const args = [...scriptArgs];
		const rootOnly = args.splice(0, 1 + Number(args[0])).slice(1);
		const folders = args.splice(0, 2);
		const verify = args.splice(0, 5);
		if (rootOnly.length > 0) {
			if (rootOnlyFail !== undefined) {
				proc.out.push(`${rootOnlyFail}\n`);
				return [5, ""];
			}
			m.rootOnly = rootOnly;
		}
		const said = verified(m, verify);
		proc.out.push(said.out);
		if (said.code !== 0) return [said.code, ""];
		m.made = folders;
		return startOn(m, proc, args);
	}

	/** The daemon's stdio bridge on proc: one whose requests a computerd answers, once init listens. */
	function bridgeOn(m, proc) {
		fake.bridges = (fake.bridges ?? 0) + 1;
		const listening = m.init !== undefined && !(waitingBridges > 0);
		if (m.init !== undefined && waitingBridges > 0) waitingBridges--;
		if (!listening) {
			queueMicrotask(() => proc.exit(1, "computerd stdio: no daemon listens at /run/agentrun/computerd.sock (connect: no such file or directory)\n"));
			return;
		}
		m.bridges = [...(m.bridges ?? []), proc];
		if (holdsLoop) {
			const handle = setInterval(() => {}, 1 << 30);
			void proc.api.wait().then(() => clearInterval(handle));
		}
		// Its stdout in order: a frame waits while the bridge is held (fake.stall), and every frame after it waits behind it.
		let sent = Promise.resolve();
		const send = (line) =>
			(sent = sent.then(async () => {
				const wait = (proc.heldUntil ?? 0) - Date.now();
				if (wait > 0) await new Promise((done) => setTimeout(done, wait));
				proc.out.push(line);
			}));
		let buffered = "";
		proc.onWrite = async (bytes) => {
			// A machine that vanished under a hung transport: what is sent is taken, and nothing ever answers.
			if (m.hung) return;
			buffered += bytes.toString("utf8");
			let at;
			while ((at = buffered.indexOf("\n")) >= 0) {
				const request = JSON.parse(buffered.slice(0, at));
				buffered = buffered.slice(at + 1);
				// A notification (no id: a cancel of a call the client gave up on) is kept apart, never answered.
				if (typeof request.id !== "number") {
					fake.notices.push({ machine: m.id, method: request.method, params: request.params });
					continue;
				}
				fake.requests.push({ machine: m.id, method: request.method, params: request.params });
				fake.events.push({ machine: m.id, what: `daemon ${request.method}` });
				// Each request answered on its own (computerd's rpc serves each in a goroutine): a request onStep holds
				// never holds the requests sent after it on the same connection.
				void Promise.resolve(onStep(request.method, m)).then(() => {
					const reply = answer(m, request, proc);
					if (reply !== undefined) send(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply })}\n`);
				});
			}
		};
	}

	/** A pid1 machine's entrypoint becomes init once the daemon is in place with its marker this create's nonce, and the
	 *  gate when it has one. A daemon with no marker, or another (one the image had), is never started. */
	function maybeEntry(m) {
		if (m.init || m.daemon === undefined || m.daemon.marker === undefined || m.daemon.marker !== m.pid1.nonce) return;
		if (m.pid1.gate !== undefined && !m.files.has(m.pid1.gate)) return;
		const args = m.pid1.initArgs;
		const flag = (name) => args[args.indexOf(name) + 1];
		startInit(m, {
			deadline: flag("--deadline"),
			user: flag("--user"),
			display: m.pid1.display,
			max: args.includes("--max-deadline") ? flag("--max-deadline") : "",
			network: args.includes("--network") ? flag("--network") : "",
			windowManager: args.includes("--window-manager"),
			publicEgress: args.includes("--public-egress") ? flag("--public-egress") : "",
		});
	}
	const chunks = (proc) => (proc.chunks.length === 0 ? undefined : Buffer.concat(proc.chunks).toString("utf8"));

	const host = {
		descriptor,
		// A host that keeps named volumes (deleteVolume given): the descriptor says so too.
		...(deleteVolume === undefined ? {} : { deleteVolume }),
		facts: {
			daemon: "child",
			isolation: "microvm",
			lifetime: "vendor",
			maxLifetimeMs: 24 * 3_600_000,
			arch: "amd64",
			vendorAgentPorts: [7777],
			...facts,
		},
		errorCode(error) {
			const name = error?.name;
			if (name === "AbortError") return "aborted";
			if (name === "NotFound") return "not_found";
			if (name === "Refused") return "invalid";
			if (name === "Late") return "timeout";
			return "vendor";
		},
		async create(req, ctx) {
			fake.calls.push(["create", req]);
			await onStep("create", undefined);
			if (create === "fail") throw new Refused("400: no such image");
			// A vendor whose names are unique (facts.uniqueNames) refuses one a machine already carries, making nothing.
			const named = req.labels["agentrun.computer.name"];
			if (host.facts.uniqueNames && named !== undefined && [...machines.values()].some((one) => !one.deleted && one.labels["agentrun.computer.name"] === named)) {
				throw new HostError("exists", `409: a machine named ${req.name} exists`);
			}
			const make = () => {
				const m = add({ labels: req.labels, network: req.egress ? "open" : "none", image: req.image, lifetimeMs: req.lifetimeMs, state: starting > 0 ? "starting" : "running", startingReads: starting });
				m.hidden = unlisted;
				m.flaps = [...flaps];
				m.request = req;
				if (backstop) m.endsAt = new Date(req.backstopAt);
				if (stale) m.listedAs = { ...view(m), state: "running" };
				if (req.boot) {
					// A dial machine's agentrun-dial: init started by AGENTRUN_INIT_ARGS, with the boot env's DISPLAY, then the dial
					// itself, the caller's (onBoot).
					m.boot = { ...req.boot.env };
					const args = m.boot.AGENTRUN_INIT_ARGS.split(" ");
					const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : "");
					m.daemon = { path: DAEMON, sha256: m.boot.AGENTRUN_DAEMON_SHA256 };
					startInit(m, { deadline: flag("--deadline"), user: flag("--user"), display: m.boot.DISPLAY ?? "", max: flag("--max-deadline"), network: flag("--network"), windowManager: args.includes("--window-manager"), publicEgress: args.includes("--public-egress") ? flag("--public-egress") : "" });
					queueMicrotask(() => onBoot(m));
				}
				// A baked image's machine starts with the daemon the seed had, in place, and no marker: no create's nonce.
				const baked = fake.images.get(req.image);
				if (baked !== undefined) {
					// A gutted image's machine has no daemon at its path: held refuses it (exit 6).
					m.daemon = baked.gutted ? undefined : { ...baked.daemon, ...(baked.tampered ? { tampered: true } : {}) };
					if (m.daemon !== undefined) delete m.daemon.marker;
					m.bakedFrom = req.image;
				}
				if (req.command && scriptOfWords(req.command)?.kind === "entrypoint") {
					// The entrypoint's words: the daemon, the wait, the home, the display, the nonce, then --gate <path> or not,
					// then init's.
					const args = req.command.slice(4);
					const gate = args[5] === "--gate" ? args[6] : undefined;
					m.pid1 = { display: args[3], nonce: args[4], gate, initArgs: args.slice(gate === undefined ? 5 : 7) };
				}
				return m;
			};
			if (create === "lost") {
				make();
				throw new Late("the answer never came back");
			}
			if (create === "lost-answered") {
				// A host whose own client gave up on the create's reply, thrown as a HostError timeout (Agent37's REST, Daytona's).
				make();
				throw new HostError("timeout", "POST /v1/instances did not answer within 300 s");
			}
			if (create === "broken") {
				make();
				throw new Error("502: Bad Gateway");
			}
			if (create === "hold") {
				const wait = deferred();
				held.push(wait);
				await wait.promise;
			}
			void ctx;
			const m = make();
			return answersMachine ? { id: m.id, machine: view(m) } : { id: m.id };
		},
		async get(id, ctx) {
			const m = machines.get(id);
			await step("get", ctx, m);
			timers(m);
			if (m?.deleted && m.lingering?.reads > 0) {
				m.lingering.reads--;
				return { ...view(m), state: m.lingering.state };
			}
			if (gone(m)) return undefined;
			if (m.startingReads > 0 && --m.startingReads === 0) m.state = "running";
			if (m.state === "running" && failed !== undefined && m.request !== undefined) m.why = failed;
			return view(m);
		},
		async list(labels, ctx) {
			await step("list", ctx);
			const matched = [...machines.values()].filter((m) => Object.entries(labels).every(([k, v]) => m.labels[k] === v));
			for (const m of matched) timers(m);
			if (stale) return matched.filter((m) => m.listedAs !== undefined).map((m) => structuredClone(m.listedAs));
			const flapped = new Set(matched.filter((m) => m.flaps?.length > 0 && m.flaps.shift() === false));
			const listed = matched.filter((m) => (!m.deleted || m.lingering?.lists > 0) && !(m.hidden > 0) && !flapped.has(m));
			for (const m of matched) if (m.hidden > 0) m.hidden--;
			for (const m of listed) if (m.deleted && m.lingering?.lists > 0) m.lingering.lists--;
			return listed.map(view);
		},
		async delete(id, ctx) {
			const m = machines.get(id);
			await step("delete", ctx, m);
			if (gone(m) || m.deleted) return;
			m.deleted = true;
			fake.events.push({ machine: id, what: "delete" });
			if (lingers) m.lingering = { reads: lingers.reads ?? 0, lists: lingers.lists ?? 0, state: lingers.state ?? "running" };
		},
		...(tunnel === undefined
			? {}
			: {
					async port(id, port, ctx) {
						const m = machines.get(id);
						await step("port", ctx, m);
						if (gone(m)) throw new NotFound(`machine ${id} not found`);
						if (tunnel === "fail") throw new Refused("the vendor gives no tunnel today");
						const open = { url: `https://${port}-${id}.edge.test`, auth: { type: "provider_token", header: "x-fake-token", value: `token-${id}` } };
						fake.tunnels.push({ machine: id, port });
						return open;
					},
				}),
		// A dial host has no exec and no upload: its machines dial the server.
		...(facts.connect === "dial"
			? {}
			: {
					async exec(id, argv, ctx) {
						const m = machines.get(id);
						await step(`exec ${scriptOfWords(argv)?.kind ?? rootVerb(argv) ?? "other"}`, ctx, m);
						timers(m);
						if (gone(m)) throw new NotFound(`machine ${id} not found`);
						m.touched = clock.now();
						return run(m, argv).api;
					},
					...(oneShot
						? {
								async run(id, argv, ctx) {
									const m = machines.get(id);
									const kind = scriptOfWords(argv)?.kind ?? rootVerb(argv) ?? "other";
									await step(`once ${kind}`, ctx, m);
									timers(m);
									if (gone(m)) throw new NotFound(`machine ${id} not found`);
									m.touched = clock.now();
									fake.oneShots.push({ machine: id, kind });
									const proc = run(m, argv).api;
									await proc.end();
									const text = async (stream) => {
										const parts = [];
										for await (const part of stream) parts.push(Buffer.from(part));
										return Buffer.concat(parts).toString("utf8");
									};
									const [stdout, stderr, exitCode] = await Promise.all([text(proc.stdout), text(proc.stderr), proc.wait()]);
									return oneShot === "joined" ? { exitCode, stdout: `${stdout}${stderr}`, stderr: "" } : { exitCode, stdout, stderr };
								},
							}
						: {}),
				}),
		...(fileApi && facts.connect !== "dial"
			? {
					async upload(id, path, bytes, ctx) {
						const m = machines.get(id);
						await step("upload", ctx, m);
						if (gone(m)) throw new NotFound(`machine ${id} not found`);
						m.files.set(path, Buffer.from(bytes));
						// What the root-only script had made root's alone when the daemon came in, if it ran. bytes: as the
						// provider handed them over (the same object), so a test can tell two uploads of one cached gzip.
						fake.uploads.push({ machine: id, path, through: "upload", bytes, ...(m.rootOnly ? { rootOnly: [...m.rootOnly] } : {}) });
					},
				}
			: {}),
		...(download && facts.connect !== "dial"
			? {
					async download(id, path, ctx, maxBytes) {
						const m = machines.get(id);
						await step("download", ctx, m);
						if (gone(m)) throw new NotFound(`machine ${id} not found`);
						const bytes = m.files.get(path);
						if (bytes === undefined) throw new HostError("not_found", `${path}: no such file`);
						// The cap, as Daytona's download holds a body to it: a file past it fails limit and comes through nothing.
						if (maxBytes !== undefined && bytes.length > maxBytes) throw new HostError("limit", `${path} is past ${maxBytes} bytes`);
						fake.downloads.push({ machine: id, path, maxBytes });
						return new Uint8Array(bytes);
					},
				}
			: {}),
		...(timer === "none"
			? {}
			: {
					// The vendor's timer, or the janitor's deadline label, which this fake rounds up to a whole second.
					async extend(id, end, ctx) {
						const m = machines.get(id);
						await step("extend", ctx, m);
						if (gone(m)) throw new NotFound(`machine ${id} not found`);
						if (timer === "limit") throw new HostError("limit", "no whole number of seconds reaches it; nothing moved");
						const most = Date.parse(m.labels["agentrun.computer.max-deadline"]);
						if (host.facts.lifetime === "janitor") {
							m.labels[DEADLINE_LABEL] = new Date(Math.min(Math.ceil(end.getTime() / 1000) * 1000, most)).toISOString();
							return;
						}
						m.endsAt = new Date(Math.min(end.getTime(), most));
						// A vendor that keeps no label change reads its moved end as the deadline label (src/host.ts, extend).
						m.labels[DEADLINE_LABEL] = m.endsAt.toISOString();
					},
				}),
		...(bake === undefined
			? {}
			: {
					bake: {
						scope: bakeScope,
						...(find
							? {
									async find(name, ctx) {
										await step("find", ctx);
										fake.finds.push(name);
										const held = [...fake.images.entries()].find(([, one]) => one.name === name);
										return held === undefined ? undefined : { image: held[0], ...(held[1].build === undefined ? {} : { build: held[1].build }) };
									},
								}
							: {}),
						...(listImages
							? {
									async images(prefix, ctx) {
										await step("images", ctx);
										fake.listings.push(prefix);
										if (listImages === "fail") throw new Error("503: the listing is down");
										return [...fake.images.entries()]
											.filter(([, one]) => one.name?.startsWith(prefix))
											.map(([image, { name, lastUsedAt }]) => ({ image, name, ...(lastUsedAt === undefined ? {} : { lastUsedAt }) }));
									},
								}
							: {}),
						async snapshot(id, name, ctx) {
							const m = machines.get(id);
							await step("snapshot", ctx, m);
							if (gone(m)) throw new NotFound(`machine ${id} not found`);
							// What the seed had at the snapshot: init or not, its processes still open, every command run on it.
							const ran = fake.events.filter(({ machine, what }) => machine === id && what.startsWith("run ")).map(({ what }) => what);
							fake.bakes.push({ machine: id, name, timeoutMs: ctx.timeoutMs, init: m.init !== undefined, open: m.open ?? 0, ran, daemon: m.daemon === undefined ? undefined : { ...m.daemon } });
							if (bake === "hold") {
								const wait = deferred();
								heldBakes.push(wait);
								await wait.promise;
							}
							if (bake === "fail") throw new Error("500: the snapshot could not be made");
							const image = idByName ? `team/${name}:default` : `baked-${++counter}`;
							fake.images.set(image, { daemon: { ...m.daemon }, rootOnly: m.rootOnly, from: id, name });
							return { image, ...(expiresIn === undefined ? {} : { expiresAt: new Date(Date.now() + expiresIn) }) };
						},
						...(build === undefined
							? {}
							: {
									async build(req, ctx) {
										await step("build", ctx);
										fake.builds.push({ name: req.name, image: req.image, sha256: req.sha256, daemon: Buffer.from(req.daemon), entrypoint: { ...req.entrypoint }, timeoutMs: ctx.timeoutMs });
										if (build === "hold") {
											const wait = deferred();
											heldBakes.push(wait);
											await wait.promise;
										}
										if (build === "fail") throw new Error("500: the build failed");
										// A name the vendor holds is that build's (Daytona's 409, then that snapshot polled): no new build.
										const had = fake.images.get(req.name);
										if (had !== undefined) return { image: req.name, build: had.build };
										const id = `build-${++counter}`;
										fake.images.set(req.name, { daemon: { path: DAEMON, bytes: Buffer.from(req.daemon) }, name: req.name, built: true, build: id, script: req.entrypoint.script, from: req.image });
										return { image: req.name, build: id };
									},
								}),
						async forget(image, ctx) {
							await step("forget", ctx);
							fake.forgotten.push(image);
							fake.images.delete(image);
						},
					},
				}),
	};

	fake.host = host;
	fake.add = add;
	/** What the daemon in machine m answers to one request ({ method, params }): a dialer's side of the socket. */
	fake.answer = (m, request) => {
		fake.requests.push({ machine: m.id, method: request.method, params: request.params });
		return answer(m, request);
	};
	/** Lets every held create go on, or, given an error, fail with it (having made nothing). */
	fake.release = async (error) => {
		for (const one of held.splice(0)) error === undefined ? one.resolve() : one.reject(error);
		await new Promise((done) => setTimeout(done, 10));
	};
	/**
	 * A machine deleted out from under the adapter, by the vendor's own API: get reads it gone and the listing leaves it
	 * out. stream "end": every bridge into it ends, as a VM that died closes its exec streams; "error": every bridge's
	 * stream fails with an error, as a vendor's exec stream that broke; "hang": the bridges stay open and nothing answers,
	 * as a dead tunnel nobody has noticed yet.
	 */
	fake.vanish = (id, stream = "end") => {
		const m = machines.get(id);
		m.deleted = true;
		fake.events.push({ machine: id, what: `vanish (${stream})` });
		if (stream === "hang") m.hung = true;
		else if (stream === "error") for (const bridge of m.bridges ?? []) bridge.break(new Error("the exec stream broke"));
		else for (const bridge of m.bridges ?? []) bridge.exit(255);
	};
	/**
	 * The bridges open into machine id now send nothing on stdout for ms: what they answer meanwhile comes after, in
	 * order, as behind a big answer draining through the vendor's stream. A bridge opened after this is not held.
	 */
	fake.stall = (id, ms) => {
		for (const bridge of machines.get(id).bridges ?? []) bridge.heldUntil = Date.now() + ms;
	};
	/** Lets every held snapshot go on. */
	fake.releaseBake = async () => {
		for (const one of heldBakes.splice(0)) one.resolve();
		await new Promise((done) => setTimeout(done, 10));
	};
	/** An image whose daemon reads another sha256 from now on, in every machine made from it after this. */
	fake.tamper = (image) => {
		fake.images.get(image).tampered = true;
	};
	/** An image with no daemon at its path from now on, in every machine made from it after this: held refuses it. */
	fake.gut = (image) => {
		fake.images.get(image).gutted = true;
	};
	/** The machines a bake made (seeds): those whose request carried no computer name label. */
	fake.seeds = () => [...machines.values()].filter((m) => m.request !== undefined && m.request.labels["agentrun.computer"] === undefined);
	/** Every machine not deleted. */
	fake.live = () => [...machines.values()].filter((m) => !m.deleted);
	fake.creates = () => fake.calls.filter(([name]) => name === "create").length;
	return fake;
}

/**
 * The tar computerd's tar.pull gives of path in m: a file one entry named for it; a directory (a path some file of m is
 * under) its entries named relative to it, each directory before what it holds; else undefined. Read-stage copies are
 * not the machine's files.
 */
/** The mtime of every entry tarOfPath writes: one fixed second, so an archive made twice is the same bytes. */
const FAKE_MTIME = 1_700_000_000;

export function tarOfPath(m, path) {
	const bytes = m.files.get(path);
	if (bytes !== undefined) return tarOf([{ name: posix.basename(path), type: "file", mode: 0o644, body: bytes, mtime: FAKE_MTIME }]);
	const below = [...m.files.keys()].filter((each) => each.startsWith(`${path}/`)).sort();
	if (below.length === 0) return undefined;
	const entries = [];
	const dirs = new Set();
	for (const each of below) {
		const rel = each.slice(path.length + 1);
		const parts = rel.split("/");
		for (let depth = 1; depth < parts.length; depth++) {
			const dir = parts.slice(0, depth).join("/");
			if (!dirs.has(dir)) {
				dirs.add(dir);
				entries.push({ name: `${dir}/`, type: "dir", mode: 0o755, mtime: FAKE_MTIME });
			}
		}
		entries.push({ name: rel, type: "file", mode: 0o644, body: m.files.get(each), mtime: FAKE_MTIME });
	}
	return tarOf(entries);
}
