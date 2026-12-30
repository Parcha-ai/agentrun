// The machine host: what a vendor writes to put computers on its machines. A host has eleven members: its descriptor
// and its facts, five calls about its own machines (create, get, list, delete, exec), and four optional hooks (upload,
// errorCode, extend, check). An exec host whose exec output is slow may also have download, a file's way out. A host
// whose machines dial the server (facts.connect "dial") has no exec, no upload and no download. A host whose machines
// park by pause (facts.parks) has pause and resume too: a run's park pauses its computer, and attach resumes it.
// HostedProvider (./hosted/provider.ts) owns everything else a ComputerProvider does: the spec's check, the daemon's
// upload, install and start, the stdio bridge, the read-back and the probe, labels (packed where the host declares it),
// list and attach, the deadline and extend, the wait after a delete, the sweep of a lost create, the Archil mount, and
// the words of every refusal. These doc comments are the contract a new vendor reads (PROVIDERS.md, "The eleven
// members").
import type { ProviderDescriptor } from "./descriptor.js";
import type { ImageSpec } from "./image-spec.js";
import type { LastingMachines } from "./lasting.js";
import type { BulkRecoveryFilter, CapacityChoice, ComputerCapabilities, ComputerResources, ComputerSpec, GpuSpec, PortOpen, Refusal } from "./provider.js";
import type { ComputerErrorCode } from "./result.js";

/**
 * One vendor's machines. Every call answers its value or throws: a failure whose code the host knows throws a
 * HostError with that code, and any other error is read through errorCode (default "vendor"); an AbortError or a
 * TimeoutError the adapter reads itself. The adapter bounds each call by ctx.timeoutMs and ctx.signal; a host passes
 * both on to its vendor call when it can.
 */
export interface MachineHost {
	/**
	 * The provider's descriptor (./descriptors): its id names the vendor of every error of code vendor, its label is the
	 * vendor in words, and capabilities() and check() read its network forms, mount kinds and unmounted kinds, and its
	 * configuration of the adapter's kind: the groups and GPUs.
	 */
	readonly descriptor: HostDescriptor;
	readonly facts: HostFacts;
	/**
	 * Makes one machine, by its options, and answers its id once the vendor has one. It does not wait for the machine to
	 * run (the adapter polls get while it is starting) or to be listed (the adapter waits for that too), except where the
	 * vendor applies a machine's settings only once it is ready: there it may wait for ready within ctx.timeoutMs, set
	 * them, and answer then (PROVIDERS.md, create). The machine
	 * carries req.name where the vendor can find it again by listing: the vendor's native name, or a label. A native name
	 * the vendor already has throws exists (a REST host's named call: hosted/rest.ts), and the adapter adopts the machine
	 * the name lists, as a retry does. An answer that never comes is not a machine the adapter forgets: it lists by
	 * req.labels and deletes what it finds. machine: the machine as the vendor's answer reads it, where the answer holds
	 * it whole (Daytona's POST /sandbox): the adapter starts from it, with no get.
	 */
	create(req: MachineRequest, ctx: HostCall): Promise<{ id: string; machine?: Machine }>;
	/**
	 * One machine as the vendor reads it now; undefined once the vendor no longer has it (not found is that, or a
	 * HostError not_found), and for a record the vendor keeps of a machine that is deleted and will not come back
	 * (Hyperbrowser's closed, Blaxel's TERMINATED), which list leaves out too. gone is one still being destroyed: it holds
	 * the wait after a delete, so a host that reads a kept record gone waits out goneMs on every delete.
	 */
	get(id: string, ctx: HostCall): Promise<Machine | undefined>;
	/**
	 * The machines of the account the vendor's listing shows for these labels, every page, within ctx.timeoutMs in all.
	 * The listing finds; get answers: the adapter takes only the ids from it and reads each one it keeps by get, for its
	 * state, labels and end, so a listing may be stale (one still showing a deleted machine, or an end from before a
	 * timer moved: E2B's). It may answer more machines than carry all the labels (a vendor that filters by some, or
	 * none): the adapter keeps those whose get does. A listing may lag a create: two creates of one request on two
	 * provider instances can then both make a machine, and the adapter deletes every one but the oldest (createdAt), so
	 * a vendor may see a second create deleted.
	 */
	list(labels: Record<string, string>, ctx: HostCall): Promise<Machine[]>;
	/**
	 * Deletes a machine; not found is ok. It answers once the vendor took the delete: the adapter then waits until get
	 * answers none, twice running (a machine get reads gone is still going, and holds the wait).
	 */
	delete(id: string, ctx: HostCall): Promise<void>;
	/**
	 * Deletes the account's named volume (MachineRequest.volumes), its files with it: true where there was one, false
	 * where the account has none of that name. A host whose configuration declares volumes has it.
	 */
	deleteVolume?(name: string, ctx: HostCall): Promise<boolean>;
	/**
	 * Starts argv in the machine as root (the vendor's own command user when it is root, else one with passwordless
	 * sudo), the vendor's agent's own process, outside the computer's tools, and answers once it has started.
	 *
	 * exec is the whole protocol: the adapter installs and starts its daemon through it, then talks to the daemon over
	 * one exec'd process's stdin and stdout for the computer's whole life (the stdio bridge, spec/computer/stdio.md). So:
	 * - Two-way and live. Each write() reaches the process's stdin as it is written, and stdout and stderr come back as
	 *   the process writes them, while it runs. Not request and response, never held until the process exits.
	 * - Text intact. UTF-8 text both ways, every code point as it was: long lines, \r and \r\n kept (no terminal, no
	 *   newline translation), nothing added or dropped. Everything the adapter sends or reads is text (the bridge's JSON
	 *   lines, its upload in base64), and each write() holds whole characters. An exec that carries bytes carries this. A
	 *   vendor whose input call ends what it is given with a newline (Daytona's) holds a write's last partial line until
	 *   its newline or end(), so the process reads its stdin as written: the bridge's lines end in one, and what is
	 *   read by length is followed by end().
	 * - No timeout. The process runs until it exits or kill() ends it: a vendor's command timeout, and any idle timeout
	 *   on the stream, are off.
	 * - stdout and stderr stay apart. wait() answers the process's own exit code. kill() ends the process in the
	 *   machine, not only its streams.
	 * end() ends stdin where the vendor can (the adapter calls it at once for a command it gives no input); where it
	 * can't, end() does nothing, and nothing the adapter runs waits for it: its upload reads a
	 * length, a root command's input is one line, its bridge ends by kill(). A vendor whose exec comes in pieces (a start, an event stream, a call per write, no end or no kill) builds
	 * this from them with framedExec (./hosted/framed-exec.ts), as Daytona's does. The exec pre-check (conformance --exec-stream,
	 * src/conformance/exec-stream.ts) checks each of these on a machine made by hand, with exec alone.
	 *
	 * Every host has it but one whose facts.connect is "dial", which has none (and no upload): its machine's computerd
	 * dials the server instead.
	 */
	exec?(id: string, argv: readonly string[], ctx: HostCall): Promise<MachineProcess>;
	/**
	 * argv run to its end as root in one call, as exec would run it with no input: its exit code and its output whole.
	 * Optional, beside exec, where the vendor has such a call and it is cheaper than exec's pieces (Daytona's
	 * process/execute, one request where a session command is four). The adapter runs every command that takes no input
	 * through it (./hosted/process.ts runToExit); stdin it never has. Never retried by the host: a command may start
	 * something (init), and a second run is not the first's. A vendor that gives its output as one text gives it as
	 * stdout, stderr empty.
	 */
	run?(id: string, argv: readonly string[], ctx: HostCall): Promise<{ exitCode: number; stdout: string; stderr: string }>;
	/**
	 * Puts bytes at path in the machine, as root. Optional: a vendor with no file API leaves it out, and the adapter
	 * streams the file through exec's stdin as base64 text, which root decodes (`base64 -d`, in coreutils and busybox).
	 */
	upload?(id: string, path: string, bytes: Uint8Array, ctx: HostCall): Promise<void>;
	/**
	 * The bytes of the file at path in the machine, whole, read as the user the vendor's exec runs as (root on Daytona,
	 * the machine's user on boxd). Optional, on an exec host alone: one whose exec output is slow has it (Daytona's: its
	 * toolbox's files/download, where exec's stdout is a log read at about 0.3 MB/s; boxd's: its fs.readStream).
	 * A files.read past one chunk then takes its first chunk from the daemon and the rest from one copy of the file the
	 * adapter makes as the daemon's user (./hosted/download.ts), so the vendor's read never shows what that user cannot
	 * read. A path that is not there throws. maxBytes is the most the file may hold: one past it throws a HostError of
	 * code limit, and no more of it than maxBytes and the piece that crossed it is ever held in memory.
	 */
	download?(id: string, path: string, ctx: HostCall, maxBytes: number): Promise<Uint8Array>;
	/**
	 * What agentrun-dial wrote in a dial machine, for a create whose machine never dialed: the adapter adds its last lines
	 * to the timeout's words. undefined when agentrun-dial never started there. A host that started agentrun-dial itself
	 * and can read its output has it (Daytona's: its session command's log). A read that fails throws, and the timeout's
	 * words stay as they were.
	 */
	dialLog?(id: string, ctx: HostCall): Promise<string | undefined>;
	/**
	 * agentrun-dial's exit code in a dial machine once it has exited; undefined while it runs, or where it never started.
	 * A host that started agentrun-dial itself and can read its exit has it (Daytona's: its session command's). The
	 * adapter reads it while it waits for the machine to dial: one that exited never dials, so create stops then, in
	 * dialLog's words, instead of at createMs, and while it runs and writes, the wait may go past createMs. A read that
	 * fails throws, and the wait goes on.
	 */
	dialExit?(id: string, ctx: HostCall): Promise<number | undefined>;
	/**
	 * Starts agentrun-dial once more in a dial machine whose agentrun-dial exited, as create started it: the same env and
	 * token, so the same machine dials. The adapter calls it at most once per machine, for an exit that leaves nothing of
	 * agentrun-dial running (its fetch failed, 3, or its init never listened and was ended, 5); after the start, dialLog
	 * and dialExit read the new one. A start the vendor refuses throws, and create fails in the first exit's words.
	 */
	redial?(id: string, ctx: HostCall): Promise<void>;
	/**
	 * The code of an error the vendor's client threw: one of ComputerErrorCode. Optional: the adapter reads a HostError's
	 * own code, an AbortError as "aborted" and a TimeoutError as "timeout" itself, and anything else a host does not map
	 * is "vendor".
	 */
	errorCode?(error: unknown): ComputerErrorCode;
	/**
	 * Moves the machine's end to endsAt, never past its agentrun.computer.max-deadline label, the most it may live: the
	 * vendor's own timer (facts.lifetime "vendor"), or the janitor's deadline label (facts.lifetime "janitor"). A refusal
	 * (a HostError limit, in words) when no end the vendor takes lands there without moving it earlier than it is or past
	 * the most: nothing moves then. The adapter reads the end back with get (deadlineOf, the deadline label: a vendor that
	 * keeps no label change reads its moved timer as that label), and init's deadline follows it. Optional: a host without
	 * it has no extend.
	 */
	extend?(id: string, endsAt: Date, ctx: HostCall): Promise<void>;
	/**
	 * The vendor's tunnel to `port` of the running machine, in the machine's own network (where the adapter's relay
	 * listens: ./hosted/provider.ts port): its HTTPS URL and the vendor's guard on it (PortAuth), a token the vendor checks
	 * at its edge. Asked again, it answers the port again. It closes with the machine. Optional, exactly where the host's
	 * descriptor declares ports: a vendor that answers no token for a port never has it.
	 */
	port?(id: string, port: number, ctx: HostCall): Promise<PortOpen>;
	/**
	 * The vendor's own rules of a spec, over the adapter's shared ones: an image name it takes, a GPU's image. No call. The
	 * spec is an object, as the caller gave it: its fields are not checked yet (an image may be a number).
	 */
	check?(spec: Partial<ComputerSpec>): Refusal[];
	/**
	 * With facts.parks "pause": parks a running machine with its memory, so its processes are there at resume. The
	 * vendor's attached connections close (the stdio bridge with them), and get reads it stopped until resume. A machine
	 * not running throws in the vendor's words.
	 */
	pause?(id: string, ctx: HostCall): Promise<void>;
	/** With facts.parks "pause": runs a paused machine again, its processes as they were; one running already is ok. */
	resume?(id: string, ctx: HostCall): Promise<void>;
	/** With facts.keeps "pause": give an agent's running machine a fresh backstop when a claim takes it. */
	backstop?(id: string, at: string, ctx: HostCall): Promise<void>;
	/**
	 * The vendor's machines that outlive a run (./lasting.ts), each a fork of a stopped template. Optional: a vendor that
	 * can't deny a machine all outbound traffic, hold it to a time limit and take back a port's token has none. The adapter
	 * calls none of it.
	 */
	readonly lasting?: LastingMachines;
	/**
	 * The names of the programs the vendor starts by itself as this machine boots, before anything of ours is there: none
	 * for a machine that holds none. Read in the running machine by the vendor's own tool, as root; a read that is not
	 * clear throws. With lasting, whose machines are forks: one its template holds starts in every fork. The adapter's admit reads
	 * it.
	 */
	services?(id: string, ctx: HostCall): Promise<string[]>;
	/**
	 * Makes images of the vendor's own that hold the daemon (./hosted/bake.ts): the adapter installs the daemon in a seed
	 * machine made for that alone, then snapshot makes an image of it, which later creates name as MachineRequest.image.
	 * Optional: a host without it installs the daemon in every machine.
	 */
	readonly bake?: MachineBake;
	/**
	 * Builds a caller's image from a spec (image-spec.ts) at the vendor, named name (image-spec.ts builtImageName: its
	 * digest's), and answers the image a create takes as MachineRequest.image: Modal's im- id, the Daytona snapshot's or
	 * the E2B template's name. One the vendor holds already under that name, or by that definition, is answered with no
	 * new build. say: the build's progress in words, where the vendor reads it out. Optional: its descriptor's
	 * images.builds says it has it.
	 */
	buildImage?(spec: ImageSpec, name: string, say: (words: string) => void, ctx: HostCall): Promise<string>;
	/**
	 * Whether the vendor still holds `image`, one buildImage answered: false where it is gone (deleted, expired), so a
	 * create from it fails and a caller that pinned it builds the spec again. Throws where the vendor can't say. A host
	 * with buildImage has it.
	 */
	hasImage?(image: string, ctx: HostCall): Promise<boolean>;
}

/**
 * An image the vendor builds (MachineBake.build), named name: FROM image, the spec's, pinned to what it is now; the
 * daemon's bytes at its path in the computer (root's, 0755), held to sha256 as the build copies it; and the entrypoint,
 * whose script each machine of it runs as it boots (./hosted/scripts.ts bakedStart: it idles), at entrypoint.path.
 */
export interface BakeBuild {
	name: string;
	image: string;
	daemon: Uint8Array;
	sha256: string;
	entrypoint: { path: string; script: string };
}

/**
 * An image a bake made or found: its ref, as create takes it, and when the vendor drops it, if it does. build: the
 * vendor's id of this one build, where a ref holds one build after another (Daytona's snapshot id, under a name a new
 * build reuses), so a refusal is of that build alone.
 */
export interface BakedImage {
	image: string;
	build?: string;
	expiresAt?: Date;
}

/**
 * A vendor's image of a machine. snapshot makes one of a running machine's whole state as it is (the daemon installed,
 * nothing started), named name where the vendor names them. find answers the image a bake of that name made before, in
 * this process or another, where the vendor keeps images past a process and finds them by name; none when it has none
 * whole (it may delete what a bake left half made, so the next bake of the name is made). forget deletes one. scope is
 * the account the images are of (a hash, never a key): one account's image is never named by another's create.
 * images lists this account's images whose names start with a prefix, where the vendor keeps images until they are
 * deleted: the adapter forgets the old daemon builds' (./hosted/bake.ts staleBakes). build, in snapshot's place, has
 * the vendor build the image itself (BakeBuild): no seed machine; a create of it starts as one of a snapshot does, with
 * ready. A host may keep more of the vendor's on a bake's image (Daytona's warm pool) in build and find, and let it go in
 * forget: only ever on the image of the name it was given. warm keeps that at this host's own settings on an image the
 * process baked already: the bake is the process's, shared by every provider of its key, while each host's settings
 * are its own, so the adapter calls warm once per provider for an image it did not bake itself.
 */
export interface MachineBake {
	readonly scope: string;
	snapshot?(id: string, name: string, ctx: HostCall): Promise<BakedImage>;
	build?(req: BakeBuild, ctx: HostCall): Promise<BakedImage>;
	find?(name: string, ctx: HostCall): Promise<BakedImage | undefined>;
	warm?(image: string, ctx: HostCall): Promise<void>;
	forget(image: string, ctx: HostCall): Promise<void>;
	images?(prefix: string, ctx: HostCall, read?: { use?: boolean }): Promise<ListedBake[]>;
}

/**
 * One image in a vendor's listing (MachineBake.images): its id as the listing answered it, which forget takes; its name
 * without the vendor's team or tag; and its last use as the vendor keeps it (its last start, else its creation), or none
 * when the vendor gave none; lastUseOf: which of the two it is. Where images was asked for use ({ use: true }) and the
 * adapter read it: inUse, whether a machine the vendor lists or a pool it keeps runs from it now, and sandboxes and
 * pools, how many; none where it did not, and then no other group's image is swept (./hosted/bake.ts otherGroupsStale).
 */
export interface ListedBake {
	image: string;
	name: string;
	lastUsedAt?: Date;
	lastUseOf?: "use" | "making";
	inUse?: boolean;
	sandboxes?: number;
	pools?: number;
}

/**
 * How far past the most a deadline may reach MachineRequest.backstopAt is: the janitor ends the machine first while the
 * server runs, and the vendor's clock may be off from the server's.
 */
export const BACKSTOP_MARGIN_MS = 300_000;

/** A host's failure whose code it knows: thrown by a host member, read by the adapter as that code, in these words. */
export class HostError extends Error {
	readonly code: ComputerErrorCode;
	/** The HTTP status the vendor's API answered with, where the failure is such an answer (ComputerError.status). */
	readonly status?: number;
	/** The vendor's rate limit refused the call past its waits (ComputerError.rateLimited). */
	readonly rateLimited?: true;
	constructor(code: ComputerErrorCode, message: string, status?: number, rateLimited?: boolean) {
		super(message);
		this.code = code;
		if (status !== undefined) this.status = status;
		if (rateLimited === true) this.rateLimited = true;
	}
}

/** Every call's bound: the adapter's timeout for this kind of call, and the caller's signal when it has one. */
export interface HostCall {
	signal?: AbortSignal;
	timeoutMs: number;
	/** Only used by create(): report a change in boot phase. */
	onProgress?: (words: string) => void;
	/** Only used by list(): the create knows which version of the name it wrote. */
	exactName?: true;
	/** Only used by list(): filter by vendor name before opening a guest. */
	recovery?: BulkRecoveryFilter;
}

/**
 * What create asks of the vendor. A size (cpus, memoryMb) is passed whenever the spec gives one: a vendor whose size is
 * its image's refuses it in its own check.
 */
export interface MachineRequest {
	choice?: CapacityChoice;
	/** computer-<12 hex digits>, from the create's request id: the vendor's native name, or a label it lists by. */
	name: string;
	/** The image or template, as the spec names it (host.check holds it to the vendor's rule). */
	image: string;
	/** The caller's labels and the adapter's own (agentrun.computer*, the Archil mount's), every one to be read back. */
	labels: Record<string, string>;
	/** The spec's lifetime: the vendor's timer (facts.lifetime "vendor"); a janitor's host may leave it. */
	lifetimeMs: number;
	/** An agent's own machine: a backstop pauses it with its processes kept. Absent for a run's machine. */
	kept?: true;
	/**
	 * An ISO time a margin past the most the machine's deadline may reach: create + maxLifetimeMs + BACKSTOP_MARGIN_MS. A
	 * janitor's host whose vendor has a delete or stop timer of its own sets it here, so the machine still ends when the
	 * server that made it is gone. A vendor-lifetime host ignores it.
	 */
	backstopAt: string;
	/**
	 * Whether the machine reaches out: true for an Archil computer's root, which reaches Archil, and for a network open
	 * or a list, whose egress proxy init starts outside its tools' network (./hosted/network.ts), and for every dial
	 * machine (boot), which fetches its daemon from the server and dials it. Its tools' own network is init's, loopback
	 * alone, read from inside, either way.
	 */
	egress: boolean;
	/** facts.daemon "pid1" alone: the machine's main process (the entrypoint that waits for the daemon, then becomes init). */
	command?: readonly string[];
	/** A GPU computer's GPUs; the adapter records them in a label too, so no vendor reads them back. */
	gpu?: GpuSpec;
	/** The account's named volumes by mount path (ComputerSpec.volumes, checkVolumes): each made where missing, mounted there. */
	volumes?: Record<string, string>;
	cpus?: number;
	memoryMb?: number;
	/** With facts.user: the spec's user, uid:gid. */
	user?: string;
	/**
	 * facts.connect "dial" alone: what the machine's environment holds, every name and value as given, in the vendor's
	 * secret-env field where it has one. The box image's agentrun-dial reads it (spec/computer/attach.md, Hosted machines
	 * that dial): AGENTRUN_ATTACH_URL, AGENTRUN_ATTACH_TOKEN, AGENTRUN_DAEMON_URL, AGENTRUN_DAEMON_SHA256 and
	 * AGENTRUN_INIT_ARGS.
	 */
	boot?: { env: Record<string, string> };
}

/**
 * One machine as the vendor reads it back. The adapter holds the rest itself: what create asked is in the labels, what
 * runs is read from inside (the daemon's hello and sha256, the network probe).
 */
export interface Machine {
	id: string;
	/** Every label it carries, the adapter's own included. */
	labels: Record<string, string>;
	/**
	 * starting: not yet running; stopped: there, not running, and not being deleted (paused, asleep): listed, so the
	 * janitor still ends it; gone: being deleted, ended, or failed (why says how).
	 */
	state: "starting" | "running" | "stopped" | "gone";
	/** With facts.parks "pause": a stopped machine that is paused (its memory and processes kept), which resume runs again. */
	parked?: true;
	/** With parked: the pause is still under way, and the vendor takes no resume, stop or delete until it ends. */
	parking?: true;
	/** With facts.lifetime "vendor": when the vendor's timer ends it. */
	endsAt?: Date;
	/**
	 * When the vendor made it, by its clock, where it says. Two creates of one request on two provider instances can each
	 * make a machine before either is listed: the oldest is kept, by this, or by the lowest id where a machine has none.
	 */
	createdAt?: Date;
	/** The vendor's words for a machine that is gone because it failed: a create stops in them. */
	why?: string;
	/** With state gone: the vendor is deleting it now, where the host can tell that from one that ended or failed. */
	deleting?: true;
	/** What the vendor's answer says the machine was given (its CPUs, memory, disk, GPUs), where it says it, or the
	 *  limits its create set where the vendor reads none back and bills by use up to them (ComputerResources): a create
	 *  returns these as its computer's resources. Absent where neither says any. */
	resources?: ComputerResources;
}

/** A process exec started: its output as it comes, its stdin, and its end. */
export interface MachineProcess {
	stdout: AsyncIterable<Uint8Array>;
	stderr: AsyncIterable<Uint8Array>;
	/** Writes UTF-8 text to its stdin, in order, whole characters each; rejects once the process has ended. */
	write(bytes: Uint8Array): Promise<void>;
	/** Ends its stdin, so it reads end of file, where the vendor can; else nothing (exec's doc). */
	end(): Promise<void>;
	/** Its exit code once it has ended. */
	wait(): Promise<number>;
	/** Ends it, best effort, and lets go of its streams; never throws. */
	kill(): Promise<void>;
	/** Where the host checks the signal, whether kill confirmed that the process was stopped. */
	killConfirmed?(): boolean;
}

/**
 * What the host reads of its provider's descriptor: its id and label, its network forms and mounts, and its
 * configurations, each kind's groups and GPUs.
 */
export type HostDescriptor = Pick<ProviderDescriptor, "id" | "label" | "network" | "mounts" | "unmounted" | "capabilities" | "ports">;

/**
 * What a vendor's machines are, static: with its descriptor (network, mounts, each kind's groups and GPUs) and the
 * adapter's options, capabilities() is built from these alone.
 */
export interface HostFacts {
	/**
	 * child: the vendor starts the adapter's processes through exec, and the adapter starts init that way at boot, after
	 * it closes the session buses in /tmp (/tmp/dbus-*) to the computer's user, since a network namespace does not cut a
	 * path socket. pid1: init is the machine's main process (Modal's, whose sandbox ends when it does), started by
	 * request.command.
	 */
	daemon: "child" | "pid1";
	isolation: ComputerCapabilities["isolation"];
	/** Who ends a machine at its deadline: the vendor's timer, or the janitor by label. */
	lifetime: "vendor" | "janitor";
	/** The vendor's hard cap of a machine's life; the adapter's maxLifetimeMs may only lower it. */
	maxLifetimeMs: number;
	arch: "amd64" | "arm64";
	/** The TCP ports the vendor's own agent listens on inside the machine (E2B's envd 49983). */
	vendorAgentPorts: number[];
	/** The tunnel ends inside the machine, so its relay must accept connections on loopback alone. */
	readonly loopbackPortRelay?: boolean;
	/** Whether its desktops run a window manager (xfwm4, which its image has), which computerd starts (init --window-manager). Default none. */
	windowManager?: boolean;
	/** What spec.user may ask for, beside the daemon user: with it, the spec's user goes in MachineRequest.user. */
	user?: Array<"root" | "uid">;
	/**
	 * The most a machine's labels may be, the adapter's own with the caller's: count, how many; bytes, every name and
	 * value together, the adapter's at their longest. Past either, check() refuses, and so create, before any host call.
	 * Absent: no bound. packed: the adapter packs the labels it gives create (packLabels, ./hosted/values.ts: one name to
	 * list by, the map in parts of at most valueBytes each), unpacks those get and list answer, and asks list for that
	 * name alone; the host stores and answers them as they are. count and bytes are then the packed labels'. unpacked:
	 * the host's machines may also carry their labels as given (made before it packed): one with no packed map reads as
	 * its stored labels, and a listing by name asks for the labels as given beside the packed name. named: the host's
	 * machine names carry the run and epoch labels beside the adapter's name (Render's), so a create's sweeps for the
	 * machine it made (the wait to be listed, the sweep after a failed create) ask for its run and epoch too where its
	 * spec has both, and the host can look up the one whole name; the machines kept are still those whose get carries the
	 * name's labels. Its first check and convergence ask by the name alone: they look for the request's machine whatever
	 * run or epoch it was made with.
	 */
	labels?: { count?: number; bytes?: number; packed?: { valueBytes?: number; unpacked?: true }; named?: true; runServerInName?: true };
	/**
	 * Paths of the vendor's image that root runs or reads and whose permissions its template build sets wider than
	 * root's: create makes each root's alone (owned by root, writable by no group or other user), and everything under a
	 * directory, before the daemon's upload, so the computer's user can change nothing root runs. Default none.
	 */
	rootOnly?: readonly string[];
	/**
	 * dial: the machine's computerd dials the server, and the host has no exec and no upload. The vendor boots the box
	 * image with MachineRequest.boot.env, where agentrun-dial fetches the server's daemon, checks its sha256, starts init
	 * and dials the attach route with the machine's own token; every connection goes over that socket
	 * (HostedOptions.dial). Absent: the adapter connects through
	 * exec.
	 */
	connect?: "dial";
	/**
	 * The vendor refuses a create whose name a machine already carries (Daytona's 409), so no two machines of one request
	 * are ever made: create asks no listing before the vendor, and the convergence reads run beside the start, settled
	 * before create answers.
	 */
	uniqueNames?: true;
	/** Its machines with no GPU read running within seconds of the create, so one that does not is stuck, not slow. */
	startsInSeconds?: true;
	/**
	 * The bridge carries ready: a child's create from a baked image runs ready in the bridge's own command (ready && the
	 * daemon's stdio, ready's words on stderr) rather than as a command before it, where each command is a round trip of
	 * its own (Daytona's session commands). The same check, as root, before init, with this create's sha256 its argument.
	 */
	readyInBridge?: true;
	/**
	 * pause: the host's machines park by pause, which keeps their memory and processes, and come back by resume. One
	 * stopped otherwise (by its vendor) never comes back: attach answers it gone. The host has pause and resume. Absent:
	 * none.
	 */
	parks?: "pause";
	/** With parks "pause" alone: keeps an agent's own machine across runs, paused at detach and at its backstop. */
	keeps?: "pause";
}
