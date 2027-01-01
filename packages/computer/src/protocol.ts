// The daemon's methods: the one shared definition on the TypeScript side (daemon/internal/methods is the Go side).
// JSON-RPC 2.0, one UTF-8 JSON object per line, in both directions.
import type { Result, UnaskedSent } from "./result.js";

/** The longest line, in bytes without its newline, either side reads or writes. */
export const MAX_LINE_BYTES = 1024 * 1024;
/** The most bytes exec.run keeps of each stream: two full streams, in base64, fit one reply line. */
export const MAX_OUTPUT_BYTES = 360 * 1024;
/** The notification that cancels a request by id (as in LSP). */
export const CANCEL_METHOD = "$/cancelRequest";
/** The most bytes one files.read or tar.pull.read returns: in base64, it fits a line. */
export const MAX_CHUNK_BYTES = 512 * 1024;
/** The deepest files.list walks, and the most entries one reply holds. */
export const MAX_LIST_DEPTH = 16;
export const MAX_LIST_ENTRIES = 1000;
/** How much of each stream a process keeps: the last 8 MiB, read by byte offset. */
export const PROCESS_RING_BYTES = 8 * 1024 * 1024;
/** How much of a process's output its log file keeps: the first 16 MiB. */
export const PROCESS_LOG_BYTES = 16 * 1024 * 1024;
/** How many processes a daemon holds, running or ended; the oldest ended ones are dropped first. */
export const MAX_PROCESSES = 256;
/**
 * How much output a daemon's rings hold together. Past it, the rings of the processes that ended first are let go (a
 * read then reports their bytes as dropped); a running process's ring is never let go.
 */
export const PROCESS_RETAINED_BYTES = 256 * 1024 * 1024;
/** The longest a process.read waits for new bytes. */
export const MAX_READ_WAIT_MS = 30_000;

/** What a computer is (its machine kind): the shape its tools take. Kind sets which groups are Core. */
export type ComputerKind = "linux" | "desktop" | "android" | "ios" | "browser" | "embedded";

/** The platform a computer runs, which the key table and exec need. */
export type ComputerOs = "linux" | "windows" | "macos" | "android" | "ios" | "esp-idf";

/**
 * What a computer offers, as one flat list: capabilities().groups, repeated in hello.groups. A sub-flag such as
 * input.touch is its own entry. Each is optional unless kind makes it Core. cdp, stream and downloads are the
 * provider's, not computerd's: cdp a browser's CDP target (ComputerConnection.cdp), stream a live view of the screen
 * (provider.stream()), downloads the files a browser saved; a daemon's hello never lists them.
 */
export type Group =
	| "exec"
	| "files"
	| "processes"
	| "screen"
	| "input.pointer"
	| "input.keys"
	| "input.touch"
	| "apps"
	| "apps.install"
	| "ui"
	| "cdp"
	| "stream"
	| "downloads"
	| "wasm"
	| "events";

/** Every group, in the order the protocol lists them. */
export const GROUPS: readonly Group[] = ["exec", "files", "processes", "screen", "input.pointer", "input.keys", "input.touch", "apps", "apps.install", "ui", "cdp", "stream", "downloads", "wasm", "events"];

export const MAX_WASM_MODULE_BYTES = 16 * 1024;
export const WASM_TOOL_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$";
const wasmToolPattern = new RegExp(WASM_TOOL_PATTERN);
export const isWasmToolName = (value: unknown): value is string => typeof value === "string" && wasmToolPattern.test(value) && !/\s/.test(value);

export interface WasmRunParams {
	/** A WebAssembly 1.0 module in standard base64, up to MAX_WASM_MODULE_BYTES decoded. */
	module: string;
	/** The guest tool's name as shown on the device and its receipt. Requires wasm.named. */
	tool?: string;
	/** The device event whose microphone snapshot this invocation may read. Requires wasm.mic_event. */
	event?: string;
}

export interface WasmEffect {
	kind: "display" | "led" | "pan" | "clip" | "frame" | "wait";
	value: number;
}

export interface WasmRunResult {
	/** SHA-256 of the uploaded module, in lowercase hexadecimal. */
	moduleSha256: string;
	/** Time from upload through receipt of the device response. */
	elapsedMs: number;
	/** Time spent loading and executing the module, measured in the device firmware. */
	runtimeUs?: number;
	/** The guest tool name confirmed by the device, or wasm.run for an unnamed module. */
	tool?: string;
	/** The position of this call in the device's current boot session. */
	sequence?: number;
	/** Number of bytes hashed and handed to the device runtime. */
	moduleBytes?: number;
	/** The device rendered the receipt on its display. */
	screenRendered?: true;
	outcome: "completed" | "rejected";
	result?: number;
	reason?: string;
	effects: WasmEffect[];
	/** Whether device firmware applied the effects to its hardware. */
	effectsApplied: boolean;
	/** Set by the surface only when hello advertises wasm.simulated. Hardware effects must be false. */
	simulated?: true;
}

/** The binary a wasm.run request carries, once its bounded, canonical encoding is checked. */
export function wasmModuleOf(module: unknown): Buffer<ArrayBuffer> | undefined {
	if (typeof module !== "string" || module.length > 4 * Math.ceil(MAX_WASM_MODULE_BYTES / 3)) return undefined;
	const bytes = Buffer.from(module, "base64");
	if (bytes.length > MAX_WASM_MODULE_BYTES || bytes.toString("base64") !== module || !bytes.subarray(0, 8).equals(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]))) return undefined;
	return bytes;
}

/** The groups a provider answers itself, which a computerd hello never lists. */
export const PROVIDER_GROUPS: readonly Group[] = ["cdp", "stream", "downloads"];

/**
 * The version of this protocol: its methods, their params and results, the limits and the error kinds, as spec/computer
 * publishes them. hello carries it, apart from the daemon's own version. It changes when the wire changes, not with
 * each release: a minor step adds (a method, an optional field, a group), a major one changes or removes. computerd's
 * Go constant (methods.ProtocolVersion) holds the same value, and a test keeps them equal.
 */
export const PROTOCOL_VERSION = "0.2";
/** The additive protocol revision that introduced the embedded kind and wasm group. */
export const EMBEDDED_PROTOCOL_VERSION = "0.3";

/**
 * Why a hello's protocol version does not work with this one, or undefined. A "<major>.<minor>" with this major works
 * from 0.2 on, whatever its minor: a minor step only adds, and hello's groups and features say what the other side has.
 * 0.1 is refused, as 0.2 removed its apps.ui_tree for ui. Another major, a version in another shape, and a hello that
 * names none are refused. Every place that reads a hello asks this one check, but the conformance suite: it certifies a
 * provider at exactly PROTOCOL_VERSION (health.declared). The words, after whoever answered:
 * "speaks protocol <its>, and this <side> <ours>", `side` naming the reader (server, provider), and <its> "none" for a
 * hello that names none.
 */
export function helloProblem(protocol: unknown, side: string): string | undefined {
	// The oldest minor of this major that works: the last that broke the wire. A new major starts it again at 0.
	const oldestMinor = 2;
	const parts = typeof protocol === "string" ? /^(\d+)\.(\d+)$/.exec(protocol) : null;
	if (parts !== null && parts[1] === PROTOCOL_VERSION.split(".")[0] && Number(parts[2]) >= oldestMinor) return undefined;
	return `speaks protocol ${protocol === undefined || protocol === null ? "none" : String(protocol)}, and this ${side} ${PROTOCOL_VERSION}`;
}

export interface HelloParams {
	/** Who is asking, for the daemon's log: a name and version. */
	client: string;
}

export interface HelloResult {
	/** The protocol version this computer speaks: PROTOCOL_VERSION. */
	protocol: string;
	/** The daemon's own version (with daemon none, the provider's). */
	version: string;
	os: ComputerOs;
	/**
	 * The OS's own version as the computer says it, with its build or API level when the driver knows it: "15",
	 * "15 (API 35)", "26.1 (25B78)". Absent where the computer does not say one.
	 */
	osVersion?: string;
	kind: ComputerKind;
	/** Go's name for the architecture: amd64, arm64. */
	arch: string;
	groups: Group[];
	/** The DISPLAY a desktop's screen and input methods drive, such as ":99"; absent on any other computer. */
	display?: string;
	/** How init holds its programs off the computer's network, when it gave them one of their own (init --own-network). */
	fence?: NetworkFence;
	/**
	 * The desktop's window manager computerd starts itself (init --window-manager), and how it goes. Absent where computerd
	 * starts none: a client whose host's desktops run one then starts it itself.
	 */
	windowManager?: WindowManagerFact;
	/** The main screen, in points. Absent on a computer with no screen. */
	screen?: ScreenSize;
	/**
	 * What this computer's groups can and cannot do here, by the names in FEATURES. A feature that is off says why, in
	 * words a person can act on. A feature not listed is not offered, but for screen.capture, which a computer of the
	 * screen group lists when it can be off. A caller ignores a name it does not know.
	 */
	features?: Features;
	/** The machine, for a person and a run's record: "Apple", "MacBook Pro"; "Google", "Pixel 9". */
	device?: Device;
}

/** The embedded extension's hello requirements, after the base protocol version has been checked. */
export function embeddedHelloProblem(hello: Pick<HelloResult, "kind" | "protocol" | "os" | "groups">): string | undefined {
	if (hello.kind !== "embedded") {
		if (hello.groups.includes("events")) return "only an embedded driver may declare events";
		return hello.groups.includes("wasm") ? "only an embedded driver may declare wasm" : undefined;
	}
	if (Number(hello.protocol.split(".")[1]) < Number(EMBEDDED_PROTOCOL_VERSION.split(".")[1])) return `an embedded driver requires protocol ${EMBEDDED_PROTOCOL_VERSION} or later`;
	if (hello.groups.length === 1 && hello.groups[0] === "events" && ["esp-idf", "linux", "macos", "windows"].includes(hello.os)) return undefined;
	if (hello.os !== "esp-idf" || hello.groups.length !== 1 || hello.groups[0] !== "wasm") return "an embedded driver declares esp-idf with the wasm capability alone or events alone";
	return undefined;
}

/** What the machine is, the same fields on every OS. Its CPU is hello's arch, its OS's version hello's osVersion. */
export interface Device {
	maker: string;
	model: string;
}

/** A screen's size in points, and how many pixels a point holds (2 on a Retina Mac, 2.625 on many phones, 1 on Xvfb). */
export interface ScreenSize {
	width: number;
	height: number;
	scale: number;
}

/** A feature that is off, and why: "Screen Recording is not granted to Computerd". */
export interface FeatureOff {
	off: string;
}

export interface Features {
	[feature: string]: true | FeatureOff;
}

/**
 * The features a computer may list in hello.features, and what each one means. The names say what, never which OS:
 * a driver on any OS lists the same names, and says in the off reason what its OS is missing.
 */
export const FEATURES = {
	"events.temperature_f": "the device can report Fahrenheit readings without executing commands",
	"wasm.named": "wasm.run accepts a guest tool name and the device confirms the name, call sequence and module size in its receipt",
	"wasm.mic_event": "wasm.run can bind microphone input to one device event id",
	"wasm.simulated": "wasm.run simulates device effects and always reports effectsApplied as false",
	"wasm.frame_mono": "wasm.run accepts one 128 by 64 one-bit image in the module and displays it on a frame effect",
	"wasm.wait_ms": "wasm.run can pause between effects for 1 to 1000 ms each, up to 2000 ms total",
	"wasm.mic_once_75s": "one call may use the event's microphone snapshot within 75 seconds",
	"wasm.voice_ulaw8": "wasm.run can play clip 3 from a final board.voice.ulaw8 section in the hashed module",
	"screen.capture": "screen.shot and screen.watch capture the whole screen; a computer of the screen group that does not list it captures it, and one that lists it off refuses both with its reason (a Mac whose owner has not granted the server it is paired with the screen)",
	"screen.ahead": "screen.watch takes an after one past the newest frame, an ask ahead that waits for the frame after the one the ask before it answers: a caller keeps two asks in flight, and frames come at the computer's pace, not one each round trip",
	"apps.background": "apps.launch with background: true opens an app without bringing it to the front",
	"ui.tree": "ui.observe reads the window's elements; off, it answers the window's image with no nodes (ui.image on) or is refused",
	"ui.image": "ui.observe returns the window's image",
	"ui.background": "steps run as input posted to the app itself: the user's pointer and focus stay where they are",
	"ui.foreground": "steps run as the computer's own input, which moves the pointer and the focus (only when a call allows it)",
	"ui.page": "steps in a web page run through the page itself, by the browser's DevTools or its scripting",
	"ui.nav": "the nav step: back, home and app_switch",
} as const;

export type Feature = keyof typeof FEATURES;

/**
 * How init holds its programs off the computer's network: "netns", a network namespace init made itself as root;
 * "userns-netns", one it made inside a user namespace of its own, where root may not make one (gVisor, whose root holds
 * no CAP_SYS_ADMIN). Either way the programs reach their own loopback alone.
 */
export type NetworkFence = "netns" | "userns-netns";

/**
 * The window manager computerd starts once the display answers: "starting" until it answers and through the manager's
 * first second, "running" once the manager has run that second, "ended" when it ended or never started, with why in
 * words (how it ended, when, and its last lines).
 */
export interface WindowManagerFact {
	state: "starting" | "running" | "ended";
	why?: string;
}

/** Every NetworkFence, as hello may report it. */
export const NETWORK_FENCES: readonly NetworkFence[] = ["netns", "userns-netns"];

export type PingParams = Record<string, never>;
export type PingResult = Record<string, never>;

export interface ExecRunParams {
	/** The program and its arguments. Never a shell: a shell is the caller's choice (["sh", "-c", "..."]). */
	argv: string[];
	/** Absolute, or relative to the user's home. Default: the daemon's working directory. */
	cwd?: string;
	/** Added over a minimal default (PATH, HOME, USER, LOGNAME); nothing else of the daemon's environment is passed. */
	env?: Record<string, string>;
	/** A user name, or uid[:gid]. A daemon that cannot switch users answers `denied`. */
	user?: string;
	timeoutMs: number;
	/** Bytes kept of each stream; default and most MAX_OUTPUT_BYTES. */
	maxOutput?: number;
}

export interface ExecRunResult {
	/** null when a signal ended the program. */
	exitCode: number | null;
	/** The signal that ended it, without SIG, such as "KILL". */
	signal?: string;
	/** base64. */
	stdout: string;
	/** base64. */
	stderr: string;
	timedOut: boolean;
	truncated: boolean;
}

/** Paths are absolute; the daemon cleans them. A relative path is `invalid`. */
export interface FilesReadParams {
	path: string;
	offset?: number;
	/** Default and most MAX_CHUNK_BYTES; more is refused as `limit`. */
	length?: number;
}

export interface FilesReadResult {
	/** base64. */
	data: string;
	eof: boolean;
	/** The file's size when it was read. */
	size: number;
}

export interface FilesWriteParams {
	path: string;
	/** base64; the request line holds at most 1 MiB. */
	data: string;
	/** Write here without truncating. With neither offset nor append, the file is replaced. */
	offset?: number;
	append?: boolean;
	/** Set when given (0o7777 bits), else 0o644 for a new file. */
	mode?: number;
	/** Make missing parent directories. */
	parents?: boolean;
}

export interface FilesWriteResult {
	size: number;
}

export type FileType = "file" | "dir" | "symlink" | "other";

export interface FileStat {
	type: FileType;
	size: number;
	/** The permission bits, with setuid, setgid and sticky: 0o7777. */
	mode: number;
	mtimeMs: number;
	/** Inode change time, including fractional milliseconds where available. */
	ctimeMs?: number;
	uid: number;
	gid: number;
	/** A symlink's target, as written. */
	target?: string;
}

export interface FilesStatParams {
	path: string;
	/** Follow a symlink at path. Default false: a symlink is reported as one. */
	follow?: boolean;
}

export interface FileEntry extends FileStat {
	path: string;
}

export interface FilesListParams {
	/** A directory; a symlink to one is followed. Symlinks below it are listed, never entered. */
	path: string;
	/** Default 1, most MAX_LIST_DEPTH. */
	depth?: number;
	/** Skip this many entries: pass the count already read to get the next page. */
	offset?: number;
	/** Skip every entry up to and with this one: pass the last entry's path to get the next page. The daemon walks nothing
	 *  before it again, as it does for an offset. A daemon from before it answers invalid. */
	after?: string;
}

export interface FilesListResult {
	/** In walk order: each directory's entries by name, a directory before what it holds. */
	entries: FileEntry[];
	/** More entries follow: list again after the last one, or with offset + entries.length. */
	truncated: boolean;
	/** What could not be read between this page's entries; absent where all was. A daemon from before it says nothing. */
	missed?: FilesMissed;
}

export interface FilesMissed {
	/** The first of them, in walk order. */
	entries: FilesMissedEntry[];
	/** How many there are after those. */
	more?: number;
}

/** An entry that could not be read, so it is not listed; or a directory whose names could not all be read, listed or not. */
export interface FilesMissedEntry {
	path: string;
	dir: boolean;
	/** The computer's user may not read it; its path is longer than the system takes; or any other fault, such as an input
	 *  or output error. */
	why: "denied" | "too_long" | "fault";
}

export interface FilesMkdirParams {
	path: string;
	/** Make missing parents, and accept a directory already there. */
	parents?: boolean;
	/** Default 0o755. */
	mode?: number;
}

export interface FilesMoveParams {
	from: string;
	to: string;
	/** Replace what is at `to`, as rename(2) does: a file, or an empty directory. */
	overwrite?: boolean;
}

export interface FilesRemoveParams {
	path: string;
	/** Remove a directory and everything in it. A symlink is removed, never followed. */
	recursive?: boolean;
}

export interface TarPullBeginParams {
	/** When nonempty, select these relative names from a directory walk. */
	only?: readonly string[];
	/** During a directory walk, omit vanished or inaccessible entries before writing their headers. */
	skipUnreadable?: boolean;
	/** A file (one entry, its name) or a directory (entries relative to it). */
	path: string;
}

export interface TarPullBeginResult {
	id: string;
}

export interface TarPullReadParams {
	id: string;
	/** Default and most MAX_CHUNK_BYTES; more is refused as `limit`. */
	maxBytes?: number;
}

export interface TarPullReadResult {
	/** base64: maxBytes of the archive, fewer only at its end. */
	data: string;
	eof: boolean;
}

export interface TarPullEndParams {
	/** Ending a pull that is not open is fine. */
	id: string;
}

export interface TarPushBeginParams {
	/** The directory to extract into; made, with its parents, when missing. */
	path: string;
}

export interface TarPushBeginResult {
	id: string;
}

export interface TarPushWriteParams {
	id: string;
	/** base64. Send the next write after this one's reply: writes are extracted in the order they arrive. */
	data: string;
}

export interface TarPushEndParams {
	id: string;
}

export interface TarPushEndResult {
	/** How many entries were extracted. */
	entries: number;
}

/** A terminal's size in characters. */
export interface PtySize {
	cols: number;
	rows: number;
}

export interface ProcessStartParams {
	/** The program and its arguments, never a shell string. */
	argv: string[];
	cwd?: string;
	/** Added over the same minimal default as exec.run's. */
	env?: Record<string, string>;
	user?: string;
	/** Run in a terminal of this size: one "pty" stream, and the program's own session with it as the controlling terminal. */
	pty?: PtySize;
	/** Keep stdin open for process.write. Without it (and without a pty), stdin is /dev/null. */
	stdin?: boolean;
	/**
	 * An absolute path for a new file the daemon writes the first PROCESS_LOG_BYTES of the output to, stdout and stderr
	 * (or the terminal's) as they come, and read as the "log" stream. The daemon makes the missing directories and the
	 * file itself (mode 0644, its own); a link at the path or at any directory on its way is refused as `denied`, a
	 * file already there as `exists`, and nothing is started.
	 */
	log?: string;
	/**
	 * The process runs until its program and every process left in its process group (with a pty, its session) have
	 * ended, and reports the program's own exit. A signal goes to what is left of the group once the program is gone.
	 */
	waitGroup?: boolean;
	/** "keep": when the process ends, what it started outside it runs on, to the computer's end, instead of being ended. */
	orphans?: "keep";
}

export interface ProcessStartResult {
	/** The daemon's name for the process, such as "p1". */
	id: string;
	/** The program's pid in the computer. */
	pid: number;
}

export type ProcessStream = "stdout" | "stderr" | "pty" | "log";

export interface ProcessReadParams {
	id: string;
	/** "stdout" or "stderr"; "pty" for a process started with one; "log" for one started with a log. */
	stream: ProcessStream;
	/** Bytes since the process started. Pass the last read's nextOffset. */
	offset: number;
	/** Default and most MAX_CHUNK_BYTES; more is refused as `limit`. */
	maxBytes?: number;
	/** When nothing past offset is there yet, wait up to this long (most MAX_READ_WAIT_MS) for bytes or the end. */
	waitMs?: number;
}

export interface ProcessReadResult {
	/** base64. */
	data: string;
	nextOffset: number;
	/**
	 * Bytes before offset the ring no longer held: the read began at the ring's start instead. Once an ended process's
	 * ring is let go, every byte from offset on.
	 */
	dropped: number;
	/** The process has ended and nothing is left past nextOffset. */
	exited: boolean;
	/** The stream's bytes so far: every byte since the process started, kept in the ring or dropped. For "log", the log's. */
	size: number;
	/** "log" only: output came past the log's PROCESS_LOG_BYTES and was not written to it. */
	capped?: boolean;
	/**
	 * "log" only: a write to the log failed or wrote short (a full disk), so the log stopped there for good and holds
	 * only the output before it: why. Nothing after it is written, so the file stays a true prefix.
	 */
	logError?: string;
}

export interface ProcessWriteParams {
	id: string;
	/** base64, to stdin or the terminal. */
	data?: string;
	/** Close stdin after the data. A terminal has no stdin to close: send "\x04" or signal HUP. */
	close?: boolean;
}

export type ProcessSignal = "TERM" | "INT" | "KILL" | "HUP";

export interface ProcessSignalParams {
	id: string;
	/**
	 * INT to a process started with a pty is ^C: it goes to the terminal's foreground process group (the job a shell
	 * runs in the foreground, or the program when it runs none), and is refused as denied when that group is outside
	 * the program's session. Every other signal, and INT without a pty, goes to the program's process group. A signal
	 * to a process that has ended does nothing.
	 */
	signal: ProcessSignal;
}

export interface ProcessSignalResult {
	/**
	 * Set only for INT on a terminal: when it found no foreground group (the program let go of it, or is ending) and went
	 * to the program's own group, or when the foreground group had no process left in the program's session by the time
	 * the guard came to signal it (it ended, and its id may have gone to a group in another session) and INT was not
	 * sent: why.
	 */
	note?: string;
}

export interface ProcessResizeParams extends PtySize {
	id: string;
}

export interface ProcessExit {
	running: boolean;
	/** null while running, or when a signal ended it. */
	exitCode: number | null;
	/** The signal that ended it, without SIG: "TERM", "KILL". */
	signal: string | null;
}

export interface ProcessInfo extends ProcessExit {
	id: string;
	pid: number;
	argv: string[];
	/** argv was cut to its first arguments to keep the listing small. */
	argvClipped: boolean;
	pty: boolean;
	/** Milliseconds since the epoch. */
	startedAt: number;
	endedAt: number | null;
}

export interface ProcessListParams {
	/** Where the page starts: the page before's next, or 0 (the default) for the first page. */
	from?: number;
}

export interface ProcessListResult {
	/** In start order. */
	processes: ProcessInfo[];
	/** More follow: list again with from: next. */
	truncated: boolean;
	/** Where the page after this one starts. A process dropped from the table between pages moves no other past it. */
	next: number;
}

export interface ProcessWaitParams {
	id: string;
	/** How long to wait for the end, up to a day; 0 asks without waiting. On timeout, running is true. */
	timeoutMs: number;
}

export type Empty = Record<string, never>;

/**
 * In screen and input, pixels of the full screenshot, origin top left (a region shot never changes this space). In ui,
 * the window's points, origin at its top left.
 */
export type Point = [x: number, y: number];
export type Rect = [x: number, y: number, w: number, h: number];
export type Button = "left" | "right" | "middle";

export interface ScreenShotParams {
	/** Only this part of the screen; its coordinates stay those of the full screenshot. */
	region?: Rect;
}

export interface ScreenShotResult {
	/** The shot's id, for screen.read. */
	id: string;
	/**
	 * The PNG's bytes; data holds at most MAX_CHUNK_BYTES of it. The PNG is 8-bit and non-interlaced (gray, RGB, palette,
	 * gray and alpha, or RGBA), as the conformance suite decodes it.
	 */
	size: number;
	/** base64; read the rest with screen.read. */
	data: string;
	eof: boolean;
	/** The image's pixels: the input coordinate space (never downscaled). */
	width: number;
	height: number;
	/** Device pixels per logical point: 1 on Xvfb; a phone reports its own. */
	scale: number;
	/** Where the pointer is, with input.pointer. */
	cursor?: Point;
}

/** One shot is held; it is dropped at eof or at the next shot. */
export interface ScreenReadParams {
	id: string;
	offset: number;
}

export interface ScreenReadResult {
	/** base64. */
	data: string;
	eof: boolean;
}

/**
 * The live view's frames (screen.watch): the next frame after the caller's ack, once the screen changed. `after` is
 * the seq of the last frame the caller has whole, 0 for none; an older one gets the newest frame at once. On a computer
 * that lists screen.ahead, `after` may be one past the newest frame: an ask ahead, which waits as an ask for the newest
 * does.
 */
export interface ScreenWatchParams {
	after: number;
	/** The longest wait for a change, in ms, 0 to 10000; default 2000. */
	waitMs?: number;
	/** The frame's width at most (scaled down, never up); default 1280. */
	maxWidth?: number;
	/** JPEG quality, 1 to 100; default 60. */
	quality?: number;
}

/**
 * changed false: no change within waitMs, and no frame. A frame carries its bytes as screen.shot carries its PNG: the
 * first MAX_CHUNK_BYTES in data, the rest through screen.read by id.
 */
export interface ScreenWatchResult {
	seq: number;
	changed: boolean;
	id?: string;
	size?: number;
	/** base64. */
	data?: string;
	eof?: boolean;
	/** jpeg from computerd; png from a phone client that encodes its own frames. */
	format?: "jpeg" | "png";
	/** The frame's pixels. */
	frameWidth?: number;
	frameHeight?: number;
	/** The screen's pixels: the input coordinate space. */
	width: number;
	height: number;
	cursor?: Point;
}

/** The most actions one input.actions batch holds. */
export const MAX_ACTIONS = 100;
/**
 * The most time one batch asks for, summed over every action that names a duration: wait, hold, long_press, swipe and
 * pinch (Anthropic's 300 s cap).
 */
export const MAX_BATCH_WAIT_MS = 300_000;
/** The most times one key action presses its keys. */
export const MAX_KEY_REPEAT = 100;
/** The one canonical key table. The daemon's Go table (daemon/internal/keys) mirrors it, and a Go test keeps them equal. */
export const KEYS = [
	"enter", "tab", "space", "backspace", "delete", "escape", "insert",
	"up", "down", "left", "right", "home", "end", "pageup", "pagedown",
	"f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
	"shift", "ctrl", "alt", "super", "capslock",
] as const;
/** A key is a name in KEYS, or one printable ASCII character (0x21-0x7e): "a", "A", "1", "/". */
export type Key = (typeof KEYS)[number] | string;

export type InputAction =
	// input.pointer
	| { type: "move"; at: Point }
	/** State persists across batches: a down with no up stays down. */
	| { type: "down" | "up"; button?: Button }
	| { type: "click"; at?: Point; button?: Button; count?: 1 | 2 | 3; keys?: Key[] }
	/** 2 or more points. */
	| { type: "drag"; path: Point[]; button?: Button; keys?: Key[] }
	| { type: "scroll"; at?: Point; dx?: number; dy?: number; unit: "clicks" | "px"; keys?: Key[] }
	// input.keys
	/** One key is a press; several are a combo, released in reverse. */
	| { type: "key"; keys: Key[]; repeat?: number }
	| { type: "hold"; keys: Key[]; ms: number }
	| { type: "type"; text: string }
	// input.touch
	| { type: "tap"; at: Point; count?: 1 | 2 }
	| { type: "long_press"; at: Point; ms?: number }
	| { type: "swipe"; path: Point[]; ms?: number }
	/** Above 1 the fingers move apart, below 1 together. */
	| { type: "pinch"; at: Point; scale: number; ms?: number }
	/** Not keys: "home" the key is line start. */
	| { type: "button"; name: "back" | "home" | "app_switch" }
	// any input group
	| { type: "wait"; ms: number };

export interface InputActionsParams {
	actions: InputAction[];
}

export interface InputActionsResult {
	/** How many actions ran. */
	done: number;
	/** The action that failed, and why; absent when every action ran. */
	failed?: { index: number; kind: DaemonErrorKind; message: string };
	/**
	 * What to check after the batch, in words. A Linux desktop's keyboard has few free keys for characters it has no key
	 * for: when typing gave a key pressed in the last 10 s to a new character, a program slow to read its keys can show
	 * another character than was typed.
	 */
	note?: string;
}

export interface App {
	id: string;
	name?: string;
	version?: string;
}

export interface AppsListResult {
	apps: App[];
	/** The id of the app in front, or null. */
	foreground: string | null;
}

export interface AppsInstallParams {
	/** A file already in the computer (files.write first). */
	path: string;
}

export interface AppsLaunchParams {
	/** A bundle id or a package name: "com.apple.Notes", "com.android.settings". */
	id: string;
	/**
	 * Open this in the app: a deep link, or a page in a browser. On Linux, an absolute URL with a scheme (https://…,
	 * file:///…) or an absolute path (/…); anything else, such as a leading "-" or a relative path, is refused `invalid`
	 * and nothing starts.
	 */
	url?: string;
	/** Open it without bringing it to the front (feature apps.background). Without the feature, refused as `unsupported`. */
	background?: boolean;
}

/**
 * The longest apps.launch waits for the app's window: it answers once the app has one, so an observe right after it
 * finds the window, or fails timeout naming the app when none came in this long.
 */
export const LAUNCH_WINDOW_MS = 10_000;

export interface AppsTerminateParams {
	id: string;
}

// --- ui: eyes and hands with meaning --------------------------------------------------------------------------------
// One app's window, seen as named elements (ui.observe) and acted on by short lists of steps (ui.act). Every coordinate
// in this group is in the window's points, origin at the window's top left. A driver of ours answers it; a computer
// without one keeps screen and input.

/** The most nodes one ui.observe returns. */
export const MAX_UI_NODES = 5000;
/** The most steps one ui.act holds. */
export const MAX_STEPS = 100;
/** The longest an expect waits; it waits DEFAULT_EXPECT_MS when it names no timeoutMs. */
export const MAX_EXPECT_MS = 60_000;
export const DEFAULT_EXPECT_MS = 5_000;
/** The longest a driver waits for a window to settle after the steps, before it answers anyway. */
export const MAX_SETTLE_MS = 3_000;
/**
 * How long a set's value must hold once the act settled: a driver reads it again this long after, and a value the app
 * took back (a field that rejects it, a switch that springs back) answers verified false.
 */
export const SET_HOLD_MS = 500;
/** An observe image's longest edge, in pixels: at least MIN_IMAGE_EDGE, at most MAX_IMAGE_EDGE, DEFAULT_IMAGE_EDGE when not given. */
export const MIN_IMAGE_EDGE = 256;
export const MAX_IMAGE_EDGE = 2048;
export const DEFAULT_IMAGE_EDGE = 1568;

/**
 * The roles a node may have: ARIA's names, which a driver maps its platform's roles onto (AXButton and
 * android.widget.Button are both "button"). A role it cannot map is "generic".
 */
export const UI_ROLES = [
	"window", "dialog", "menu", "menuitem", "toolbar", "tab",
	"button", "link", "textbox", "searchbox", "checkbox", "radio", "switch", "slider", "combobox", "progressbar",
	"list", "listitem", "table", "row", "cell", "scrollarea",
	"image", "text", "heading", "group", "generic",
] as const;
export type UiRole = (typeof UI_ROLES)[number];

/**
 * A driver's name for one element, such as "@e12". It stays good while its element exists, across states and steps;
 * once the element is gone, a step naming it is refused as `stale`. Refs are opaque and start with "@".
 */
export type UiRef = string;

/** Which app and window. A bundle id or package name, and a window id from ui.observe. Omitted: the app in front, its main window. */
export interface UiTarget {
	app?: string;
	window?: string;
}

/** What a node's flags may say. secure: a password field, whose value is never sent. offscreen: in the tree, scrolled out of view. */
export const UI_FLAGS = ["focused", "disabled", "selected", "checked", "secure", "offscreen"] as const;
export type UiFlag = (typeof UI_FLAGS)[number];

export interface UiNode {
	ref: UiRef;
	role: UiRole;
	/** What a person reads it as: its label, title or text. */
	name?: string;
	/** What it holds: a text field's text, a slider's value. A secure field's value is never sent. */
	value?: string;
	/** What else it says, beside its name: a row's secondary text ("Mobile, Wi-Fi, hotspot"), a help tag. */
	desc?: string;
	/** The app's own name for it, when it has one: an Android resource-id, a macOS accessibility identifier. */
	id?: string;
	/** In window points. */
	bounds: Rect;
	/** The nearest node above it in this list; absent at the top. A node comes after its parent. */
	parent?: UiRef;
	flags?: UiFlag[];
	/** The platform's own action names, for the perform step: "AXShowMenu", "ACTION_LONG_CLICK". */
	actions?: string[];
}

export interface UiObserveParams {
	target?: UiTarget;
	/** Every node. Without it, only the nodes that can be acted on or that have a name, and their parents. */
	full?: boolean;
	/** The window's image (feature ui.image), true at DEFAULT_IMAGE_EDGE. Without the feature, refused as `unsupported`. */
	image?: boolean | { maxEdge: number };
	/** A state this connection observed before: the result says what changed since it. */
	since?: string;
}

/** A window's image, whole: at most MAX_CHUNK_BYTES before base64 (the driver lowers JPEG quality until it fits). */
export interface UiImage {
	format: "png" | "jpeg";
	/** Pixels. The image covers the window: a pixel is window.bounds' width / width points. */
	width: number;
	height: number;
	/** base64. */
	data: string;
}

/** One window of an app. */
export interface UiWindow {
	id: string;
	title?: string;
	/** What it is, by the node roles: "dialog" for a sheet, an alert or a panel. Absent: "window". */
	role?: UiRole;
	/** In screen points: where the window sits. */
	bounds: Rect;
}

export interface UiObserveResult {
	/** This observation's id, such as "s7". A step's points are read against the state they came from. */
	state: string;
	app: { id: string; name: string; pid?: number };
	window: UiWindow;
	/** In order, a node after its parent. */
	nodes: UiNode[];
	/** Against since, by ref. Absent when since was not given or the driver no longer holds it. */
	diff?: { added: UiRef[]; removed: UiRef[]; changed: UiRef[] };
	image?: UiImage;
	/**
	 * Why nodes is empty though the window is not: the tree is off here (feature ui.tree), in words. The result then
	 * carries the window's image, asked for or not, so a caller can still act at points.
	 */
	empty?: string;
	/** Nodes were left out: past MAX_UI_NODES, or to keep the reply within the line limit. */
	truncated: boolean;
}

/** The ways a driver can make a step happen, best first. A step's result says which one ran. */
export type UiRoute = "semantic" | "page" | "background" | "foreground";

/**
 * One action. A step that names a ref acts on its element; a step at a point needs the act's state, and is refused as
 * `stale` when what is under the point is no longer what that state saw.
 */
export type UiStep =
	/** The element's default action: AXPress, a click on Android's node. */
	| { press: UiRef }
	/** Set its value: a text field's text, a slider's value, a switch's "on" or "off". */
	| { set: UiRef; value: string }
	/** One of its actions, by the platform's name. */
	| { perform: UiRef; action: string }
	/** On a touch screen, a tap; button right is a long press there. */
	| { click: UiRef | Point; button?: "left" | "right"; count?: 1 | 2 | 3 }
	/** Type text, into the element when named, else where the focus is. */
	| { type: string; into?: UiRef }
	/** A chord: names in KEYS or one printable character, joined by "+", the last of which may be "+" itself: "super+s", "enter", "ctrl+shift+t", "shift++". */
	| { key: string }
	/** The system's own navigation (feature ui.nav). */
	| { nav: "back" | "home" | "app_switch" }
	/** Scroll the element, or what is at the point, by points: dy > 0 shows what is below, dx > 0 what is right. */
	| { scroll: UiRef | Point; dx?: number; dy?: number }
	/** Press at the first point, move through the rest, let go at the last: 2 or more points, over ms. */
	| { drag: Point[]; ms?: number };

/**
 * What the caller expects to see once the steps ran, checked on the computer against the whole window, polled until
 * it holds or timeoutMs passes. text: some node's name or value holds it. ref: the element exists. Both: that element's
 * name or value holds the text. window: the act's app shows a window that matches it (its main one), whose state the
 * act then answers. gone: the opposite of each. One of text and ref (or both), or window alone.
 */
export interface UiExpect {
	text?: string;
	ref?: UiRef;
	/** A window of the act's app: its title holds title, and its role is role. At least one of the two. */
	window?: { title?: string; role?: UiRole };
	gone?: boolean;
	/** Default DEFAULT_EXPECT_MS, at most MAX_EXPECT_MS. */
	timeoutMs?: number;
}

export interface UiActParams {
	/** Where keys and typing without a ref go. Default: the state's app and window, else the app in front. */
	target?: UiTarget;
	/** The state the steps' points were read from. A step at a point needs it. */
	state?: string;
	/** At most MAX_STEPS; their drag ms add up to at most MAX_BATCH_WAIT_MS. No steps and an expect is a wait. */
	steps: UiStep[];
	expect?: UiExpect;
	/** Let steps take the foreground route, which moves the user's pointer and focus. Default false. */
	foreground?: boolean;
}

export type UiStepResult =
	/** It ran by this route; verified when a readback showed it took (the value set, the element pressed). */
	| { route: UiRoute; verified: boolean }
	/** It was refused: stale, denied (a secure field, an app the call may not touch), unsupported (with the feature's off reason). */
	| { error: { kind: DaemonErrorKind; message: string } };

export interface UiActResult {
	/** One per step tried, in order. A refused step is the last: the steps after it do not run. */
	steps: UiStepResult[];
	/** The state after the steps, once the window settled (at most MAX_SETTLE_MS). Absent when window is "closed". */
	state?: string;
	/**
	 * "closed": a step closed the act's window and its app has no window left (super+w on the last one), so there is no
	 * state to answer. The steps that ran keep their results. Absent while the act has a window.
	 */
	window?: "closed";
	/**
	 * Whether the window changed between before the first step and the settled state: its nodes, or its image when it
	 * has no nodes. True when the window closed.
	 */
	changed: boolean;
	/** Whether the expect held in time. Absent with no expect, or when a step was refused. */
	expect?: "met" | "unmet";
}

/** Moves init's own deadline. Init refuses an earlier one. Typed now; the daemon answers it from the X11 shim's PR on. */
export interface DeadlineExtendParams {
	/** ISO time. */
	at: string;
}

export interface DeadlineExtendResult {
	/** The deadline init holds after the call, ISO time. */
	at: string;
}

/**
 * mount.sync: asks the computer's resident Archil sync server (its socket, ARCHIL_SYNC_SOCKET) for one sync of
 * /workspace, coalesced with any in flight, and answers its exit code: 0 is every write so far durable. A computer with
 * no Archil mount has no server: not_found.
 */
export interface MountSyncResult {
	exitCode: number;
}

/** holder.take: the number this connection's caller holds the computer by, a whole number from 1 to 2^53 - 1. */
export interface HolderTakeParams {
	holder: number;
}

export interface HolderTakeResult {
	holder: number;
}

/**
 * What a caller that shares a computer with others, one at a time, calls first on each of its connections
 * (DaemonClient.takeHolder). A higher number takes the computer over: when it is answered, every call and program of a
 * lower one has ended, and that one's later calls are `refused`. A connection that never calls it is outside all of this:
 * nothing of its is refused or ended. Apart from DaemonMethods, as it is no part of what a run or an agent calls: only
 * whoever opens the connection does. hello does not list it: a computer without it answers `unsupported`.
 */
export interface HolderMethods {
	"holder.take": { params: HolderTakeParams; result: HolderTakeResult };
}

/** HolderMethods' names, as DAEMON_METHODS is DaemonMethods'. */
export const HOLDER_METHODS = { "holder.take": true } satisfies Record<keyof HolderMethods, true>;

/** Every method the daemon answers, but holder.take (HolderMethods): its params and its result. */
export interface DaemonMethods {
	hello: { params: HelloParams; result: HelloResult };
	ping: { params: PingParams; result: PingResult };
	"exec.run": { params: ExecRunParams; result: ExecRunResult };
	"files.read": { params: FilesReadParams; result: FilesReadResult };
	"files.write": { params: FilesWriteParams; result: FilesWriteResult };
	"files.stat": { params: FilesStatParams; result: FileStat };
	"files.list": { params: FilesListParams; result: FilesListResult };
	"files.mkdir": { params: FilesMkdirParams; result: Empty };
	"files.move": { params: FilesMoveParams; result: Empty };
	"files.remove": { params: FilesRemoveParams; result: Empty };
	"tar.pull.begin": { params: TarPullBeginParams; result: TarPullBeginResult };
	"tar.pull.read": { params: TarPullReadParams; result: TarPullReadResult };
	"tar.pull.end": { params: TarPullEndParams; result: Empty };
	"tar.push.begin": { params: TarPushBeginParams; result: TarPushBeginResult };
	"tar.push.write": { params: TarPushWriteParams; result: Empty };
	"tar.push.end": { params: TarPushEndParams; result: TarPushEndResult };
	"process.start": { params: ProcessStartParams; result: ProcessStartResult };
	"process.read": { params: ProcessReadParams; result: ProcessReadResult };
	"process.write": { params: ProcessWriteParams; result: Empty };
	"process.signal": { params: ProcessSignalParams; result: ProcessSignalResult };
	"process.resize": { params: ProcessResizeParams; result: Empty };
	"process.list": { params: ProcessListParams; result: ProcessListResult };
	"process.wait": { params: ProcessWaitParams; result: ProcessExit };
	"screen.shot": { params: ScreenShotParams; result: ScreenShotResult };
	"screen.read": { params: ScreenReadParams; result: ScreenReadResult };
	"screen.watch": { params: ScreenWatchParams; result: ScreenWatchResult };
	"input.actions": { params: InputActionsParams; result: InputActionsResult };
	"apps.list": { params: Empty; result: AppsListResult };
	/** The installed app. */
	"apps.install": { params: AppsInstallParams; result: App };
	"apps.launch": { params: AppsLaunchParams; result: Empty };
	"apps.terminate": { params: AppsTerminateParams; result: Empty };
	"ui.observe": { params: UiObserveParams; result: UiObserveResult };
	"ui.act": { params: UiActParams; result: UiActResult };
	"deadline.extend": { params: DeadlineExtendParams; result: DeadlineExtendResult };
	"wasm.run": { params: WasmRunParams; result: WasmRunResult };
	"mount.sync": { params: Empty; result: MountSyncResult };
}

export type DaemonMethod = keyof DaemonMethods;

/**
 * Every daemon method, as a value: what a caller checks a method name against at run time (serve refuses a call to a
 * method the protocol doesn't have before it reaches a computer). `satisfies` keeps it equal to DaemonMethods: a method
 * added there and not here, or here and not there, fails the build.
 */
export const DAEMON_METHODS = {
	hello: true,
	ping: true,
	"wasm.run": true,
	"exec.run": true,
	"files.read": true,
	"files.write": true,
	"files.stat": true,
	"files.list": true,
	"files.mkdir": true,
	"files.move": true,
	"files.remove": true,
	"tar.pull.begin": true,
	"tar.pull.read": true,
	"tar.pull.end": true,
	"tar.push.begin": true,
	"tar.push.write": true,
	"tar.push.end": true,
	"process.start": true,
	"process.read": true,
	"process.write": true,
	"process.signal": true,
	"process.resize": true,
	"process.list": true,
	"process.wait": true,
	"screen.shot": true,
	"screen.read": true,
	"screen.watch": true,
	"input.actions": true,
	"apps.list": true,
	"apps.install": true,
	"apps.launch": true,
	"apps.terminate": true,
	"ui.observe": true,
	"ui.act": true,
	"deadline.extend": true,
	"mount.sync": true,
} satisfies Record<DaemonMethod, true>;

/**
 * What answers a computer's methods: computerd over a stream (DaemonClient), or, with daemon none, the provider in
 * process. Callers and the conformance suite see one surface.
 */
export interface ComputerClient {
	/** `keepAnswer`: a save that fails after this call keeps the call's own answer on its error (ComputerError.answer).
	 *  `saveFailed` fires once the caller already fails for a save that did not land: from then the call asks for no save,
	 *  waits no more for one, and answers as the computer did. Only a client that saves (syncingClient) reads them, and
	 *  only a caller that hands a command's output on, or tells a failed save from a failed call, gives them. */
	call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal; keepAnswer?: true; saveFailed?: AbortSignal }): Promise<Result<DaemonMethods[M]["result"]>>;
	/** What the computer has sent on this connection that answers no request, where the client counts it; undefined for none.
	 *  A caller that leaves a connection still up reads it here: no error says it. */
	brought?(): UnaskedSent | undefined;
	/** Takes the computer for its caller's number (DaemonClient.takeHolder), where the client's connection is its caller's
	 *  alone: never on one that several share. */
	takeHolder?(holder: number, options?: { signal?: AbortSignal }): Promise<Result<HolderTakeResult>>;
	/** Ends the connection: pending and later calls fail with `gone`. */
	close(): void;
}

/** error.data.kind in the daemon's error replies. */
export type DaemonErrorKind =
	| "not_found"
	| "invalid"
	| "timeout"
	| "aborted"
	| "denied"
	| "limit"
	| "unsupported"
	| "exists"
	| "not_dir"
	| "is_dir"
	/** A ref whose element is gone, or a point whose window moved or redrew under it since its state. */
	| "stale"
	/** The call exists, but this value or state is not one it serves: a step on a disabled control. */
	| "refused";

export const JSONRPC_CODES = {
	parse: -32700,
	invalidRequest: -32600,
	methodNotFound: -32601,
	invalidParams: -32602,
	server: -32000,
	requestCancelled: -32800,
} as const;
