// `pnpm --filter @parcha/agentrun-computer run conformance --provider <id> | ./module.js [--image <image>] [--only <groups> | --kind <kind>] [--json]`
// An id is resolved through the provider registry (../providers.ts) and nothing else, so a new computer needs no edit here.
// Exits 0 when Core passes, 1 when it fails, 2 on a usage error, and 3 when --only left Core cases out and every case
// that ran passed: a partial run is never a Core pass, so no script reads its exit code as one. With --kind it exits on
// the kind's verdict alone: 0 when the provider passes the kind, 1 when it does not.
// `--tti <n> [--burst <n>]` measures time to interactive (./tti.ts) instead of running the suite: 0 when every computer
// came up and none was left, 1 otherwise.
// `--exec-stream --machine <id> [--quick]` runs the exec pre-check (./exec-stream.ts) alone, on a machine the vendor made
// by hand, through the module's createHost(): 0 when exec passes every check, 1 when one fails.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isCommand } from "../entry.js";
import type { ComputerProvider } from "../provider.js";
import { type ConformanceModule, descriptorOf, isProviderId, type ProviderEnv, providerIds, providerModule } from "../providers.js";
import type { KindCapabilities } from "../kinds.js";
import { type ComputerSettingKind, SETTING_KIND_NAMES } from "../setting-kinds.js";
import type { MachineHost } from "../host.js";
import { browserCases, casesFor, conformanceCases } from "./cases/index.js";
import { checkExecStream, DEFAULT_LONG_MS, type ExecStreamOptions, formatExecStream, QUICK_LONG_MS } from "./exec-stream.js";
import { kindRunProblem } from "./kind.js";
import type { CdpDialer } from "./cdp.js";
import { formatReport } from "./report.js";
import { RUN_ID, runConformance } from "./runner.js";
import { formatTti, measureTti } from "./tti.js";
import type { Case, CaseResult, Clock, ConformanceOptions } from "./types.js";

/** A stream as main writes to it: done is called once the text is handed on, as Writable.write's callback is. */
export interface Writer {
	write(text: string, done?: (error?: Error | null) => void): unknown;
}

/** Writes text and settles once the stream has taken it, so an exit after it cuts nothing off. */
const write = (stream: Writer, text: string) => new Promise<void>((resolve) => void stream.write(text, () => resolve()));

export interface CliIo {
	stdout?: Writer;
	stderr?: Writer;
	/** Where a module path is resolved from; default the directory npm was run in. */
	cwd?: string;
	/** The cases to run; default the browser case set for a provider of kind browser, else the whole suite. */
	cases?: Case[];
	/** How the browser cases open a CDP socket; default a WebSocket. A test gives a fake browser's. */
	cdp?: CdpDialer;
	signal?: AbortSignal;
	/** Print each case to stderr as it ends. */
	progress?: boolean;
	/**
	 * Given to the module's createProvider(), createDriftedProvider() and conformanceImage(), which may ignore them; its env
	 * is where a conformance module reads its settings (default process.env). A provider file with no conformance module
	 * is given them, but the env, as create()'s options. A test gives a fake SDK or a shorter bound through it.
	 */
	providerOptions?: { env?: ProviderEnv } & Record<string, unknown>;
	/**
	 * --exec-stream's bounds, over its defaults (each named in ExecStreamOptions; longMs over --quick's too). A test gives
	 * shorter ones, so a pre-check of a good exec does not sit out the 10 s stdout is left unread.
	 */
	execStreamBounds?: Pick<ExecStreamOptions, "longMs" | "stepMs" | "largeBytes" | "largeMs" | "unreadMs">;
	/** The clock the run reads, a TTI run's times among it; default the wall clock. A test gives one it moves. */
	clock?: Clock;
}

const USAGE = `usage: pnpm --filter @parcha/agentrun-computer run conformance --provider ${providerIds.join("|")}|<module.js> [--image <image>] [--only <group|case>,... | --kind <kind>] [--fixture <path>] [--gpu <type>[:<count>]] [--long] [--concurrency <n>] [--run <id>] [--json]
       pnpm --filter @parcha/agentrun-computer run conformance --provider <id>|<module.js> [--image <image>] --tti <n> [--burst <n>] [--run <id>] [--json]
  --provider  a computer in the registry (${providerIds.join(", ")}), or a module path: a provider file that exports
              create(options), or a conformance module that exports createProvider() (and, for the drift case,
              createDriftedProvider(); for the mount cases, mountFor(kind), a fresh run folder for that mount kind;
              cases, its own, run beside the suite's)
  --image     the image every computer starts from (default the module's conformanceImage(), else debian:bookworm-slim)
  --only      run only these groups (health, exec, files, process, provider, drift, mount, screen, input, touch,
              apps, lifetime, gpu; browser, run alone for a provider of kind browser) or case ids; a run that leaves Core cases out is partial: no Core verdict, and exit 3 when
              every case that ran passed
  --kind      run a setting kind's cases (sandbox, desktop, phone, browser) and exit on its verdict: the provider passes the kind only
              when it serves it and every case of each required group passes; not with --only
  --fixture   the fixture the screen, input, touch and apps cases check effects with: computerd-fixture for a
              desktop, the fixture APK for an Android phone
  --gpu       the GPU the gpu case's one computer asks for, a type the provider declares and a count (default 1), such
              as T4 or H100:2; it bills by the second, so without it the gpu case skips
  --long      run the long cases too, which wait minutes on a vendor's timer: lifetime.idle leaves a computer quiet
              6 min and reads it running; the live sweep gives it, and without it they skip
  --concurrency
              the most computers alive at once, for a plan that keeps fewer (default no cap; the report says the
              run's peak). The run's computer makes way for a case's own; a case that needs more fails
  --run       the run's id, the one the live sweep's --before printed: every computer of the run carries it, and
              that sweep's --after deletes the run's computers and no other run's (default a fresh id). Two
              processes may share one: each run's own end-of-run sweep deletes only its own computers
  --json      print the report as JSON
  --tti <n> [--burst <n>]
              time to interactive instead of the suite: n computers one at a time, then (--burst) n all at once,
              each timed from its create call to its first command's answer and deleted after; median, p95, p99,
              success rate and ComputeSDK's score per shape. Either flag alone runs that shape alone; with --image,
              --run and --json only. Exits 0 when every computer came up and nothing was left, else 1
  --exec-stream --machine <id> [--quick]
              the exec pre-check, alone: the module's createHost() and host.exec, nothing else, on a machine you made
              by hand. Text of every kind both ways, 8 MiB by sha256, output and stdin while the process runs, stdin while
              stdout is left unread, stderr apart, the exit code, kill, and a silent process of ${DEFAULT_LONG_MS / 1000} s (--quick: ${QUICK_LONG_MS / 1000} s)
              that is not cut off; then what the machine offers: root's network namespace, /dev/fuse, the arch, the
              kernel (gVisor) and the TCP listeners, each with what it means for your host
exit: 0 Core passes, 1 it fails, 2 usage error, 3 partial (--only) and every case that ran passed; with --kind,
      0 the provider passes the kind, 1 it does not; with --exec-stream, 0 every check passes, 1 one fails; with
      --tti or --burst, 0 every computer came up and none was left, 1 otherwise`;
const PROVIDER_METHODS = ["capabilities", "check", "create", "attach", "list", "network", "connect", "release"] as const;

class Usage extends Error {}

interface Args {
	provider: string;
	image?: string;
	only?: string[];
	kind?: ComputerSettingKind;
	fixture?: string;
	gpu?: { type: string; count: number };
	/** --long: the long cases run too. */
	long?: true;
	/** --concurrency: the most computers alive at once. */
	concurrency?: number;
	/** --run: the run's id, the one the live sweep's --before minted. */
	run?: string;
	/** --exec-stream's machine: the pre-check runs alone on it. */
	execStream?: { machine: string; quick: boolean };
	/** --tti: computers timed one at a time. */
	tti?: number;
	/** --burst: computers timed all at once. */
	burst?: number;
	/** --only's names the suite's cases do not hold: each must be a case id of the module's own (ConformanceModule.cases). */
	unknownOnly?: string[];
	json: boolean;
	help: boolean;
}

/** --gpu's value: a type, then :count (default 1), such as T4 or H100:2; whether the provider offers it is check()'s. */
function gpuOf(text: string): { type: string; count: number } {
	const match = /^([^:\s]+)(?::([1-9][0-9]*))?$/.exec(text);
	if (match === null) throw new Usage(`--gpu: ${JSON.stringify(text)} is not <type>[:<count>], such as T4 or H100:2`);
	return { type: match[1] as string, count: match[2] === undefined ? 1 : Number(match[2]) };
}

/** A flag's value that counts computers: a whole number, 1 or more. */
function computersOf(flag: string, given: string): number {
	if (!/^[1-9][0-9]*$/.test(given) || !Number.isSafeInteger(Number(given))) throw new Usage(`${flag}: ${JSON.stringify(given)} is not a whole number of computers, 1 or more`);
	return Number(given);
}

/** Why an --only name is neither a group nor a case id of these cases, or undefined when it is one. */
function onlyProblem(name: string, cases: readonly Case[]): string | undefined {
	const groups = [...new Set(cases.map((c) => c.group))];
	if (groups.includes(name as Case["group"]) || cases.some((c) => c.id === name)) return undefined;
	return `--only: ${name} is neither a group (${groups.join(", ")}) nor a case id`;
}

function parse(argv: string[], cases: Case[]): Args {
	const args: Partial<Args> & { json: boolean; help: boolean } = { json: false, help: false };
	let execStream = false;
	let quick = false;
	let machine: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		const [flag = "", inline] = (argv[i] ?? "").split(/=(.*)/s, 2);
		const value = () => {
			const given = inline ?? argv[++i];
			if (given === undefined || given === "") throw new Usage(`${flag} needs a value`);
			return given;
		};
		if (flag === "--provider") args.provider = value();
		else if (flag === "--image") args.image = value();
		else if (flag === "--only") args.only = value().split(",").map((part) => part.trim()).filter(Boolean);
		else if (flag === "--kind") {
			const kind = value();
			if (!(SETTING_KIND_NAMES as readonly string[]).includes(kind)) throw new Usage(`--kind: ${JSON.stringify(kind)} is not a kind (${SETTING_KIND_NAMES.join(", ")})`);
			const problem = kindRunProblem(kind as ComputerSettingKind);
			if (problem !== undefined) throw new Usage(`--kind ${kind}: ${problem}`);
			args.kind = kind as ComputerSettingKind;
		} else if (flag === "--fixture") args.fixture = value();
		else if (flag === "--gpu") args.gpu = gpuOf(value());
		else if (flag === "--long") args.long = true;
		else if (flag === "--concurrency") args.concurrency = computersOf(flag, value());
		else if (flag === "--tti") args.tti = computersOf(flag, value());
		else if (flag === "--burst") args.burst = computersOf(flag, value());
		else if (flag === "--run") {
			const given = value();
			if (!RUN_ID.test(given)) throw new Usage(`--run: ${JSON.stringify(given)} is not a run id the live sweep's --before mints (12 hex characters)`);
			args.run = given;
		} else if (flag === "--exec-stream") execStream = true;
		else if (flag === "--machine") machine = value();
		else if (flag === "--quick") quick = true;
		else if (flag === "--json") args.json = true;
		else if (flag === "--help" || flag === "-h") args.help = true;
		else throw new Usage(`unknown option ${flag}`);
	}
	if (args.help) return { provider: "", json: false, help: true };
	if (args.provider === undefined) throw new Usage("--provider is required");
	if (execStream) {
		if (machine === undefined) throw new Usage("--exec-stream needs --machine <id>, a machine you made by hand");
		const others = (["image", "only", "kind", "fixture", "gpu", "long", "concurrency", "run", "tti", "burst"] as const).filter((name) => args[name] !== undefined);
		if (others.length > 0) throw new Usage(`--exec-stream runs alone: drop ${others.map((name) => `--${name}`).join(", ")}`);
		return { provider: args.provider, execStream: { machine, quick }, json: args.json, help: false };
	}
	if (machine !== undefined || quick) throw new Usage(`${machine !== undefined ? "--machine" : "--quick"} goes with --exec-stream`);
	if (args.tti !== undefined || args.burst !== undefined) {
		// The suite's flags shape its cases; a TTI run has its own, and --burst is its own count of computers at once.
		// --run stays: a TTI run's computers carry the live sweep's id like the suite's, so its --after finds them.
		const others = (["only", "kind", "fixture", "gpu", "long", "concurrency"] as const).filter((name) => args[name] !== undefined);
		if (others.length > 0) throw new Usage(`--tti and --burst measure time to the first command alone: drop ${others.map((name) => `--${name}`).join(", ")}`);
		return {
			provider: args.provider,
			...(args.image === undefined ? {} : { image: args.image }),
			...(args.tti === undefined ? {} : { tti: args.tti }),
			...(args.burst === undefined ? {} : { burst: args.burst }),
			...(args.run ? { run: args.run } : {}),
			json: args.json,
			help: false,
		};
	}
	if (args.kind !== undefined && args.only !== undefined) throw new Usage("--kind and --only go apart: a kind runs its own cases");
	// A name the suite lacks may be a case of the module's own, known once it loads: main checks it then.
	const unknownOnly = (args.only ?? []).filter((name) => onlyProblem(name, cases) !== undefined);
	return {
		provider: args.provider,
		...(args.image === undefined ? {} : { image: args.image }),
		...(args.only ? { only: args.only } : {}),
		...(unknownOnly.length > 0 ? { unknownOnly } : {}),
		...(args.kind ? { kind: args.kind } : {}),
		...(args.fixture ? { fixture: args.fixture } : {}),
		...(args.gpu ? { gpu: args.gpu } : {}),
		...(args.long ? { long: args.long } : {}),
		...(args.concurrency ? { concurrency: args.concurrency } : {}),
		...(args.run ? { run: args.run } : {}),
		json: args.json,
		help: false,
	};
}

const DEFAULT_IMAGE = "debian:bookworm-slim";

interface Target {
	provider: ComputerProvider;
	drifted?: () => Promise<ComputerProvider>;
	/** What the provider declares of itself, for health.declared. */
	declared?: readonly KindCapabilities[];
	/** The provider built with planted secrets, for health.no-key-in-errors. */
	planted?: ConformanceOptions["planted"];
	/** The module's run folders for the mount cases: mountFor(kind). */
	mountFor?: ConformanceOptions["mountFor"];
	/** The module's server for a dial host's machines: dialKit(). */
	dial?: ConformanceOptions["dial"];
	/** The module's image for a run that names none. */
	image?: string;
	/** The module's notes for the report. */
	notes?: string[];
	/** The module's clock: conformanceClock. */
	clock?: Clock;
	/** The module's own cases, run beside the suite's. */
	cases?: Case[];
}

/** A bare name, which is an id; a module path has a slash or an extension. */
// Any bare name, whatever its case: "Docker" is an unknown provider, not a module path.
const BARE = /^[A-Za-z][A-Za-z0-9-]*$/;

/**
 * The conformance module for --provider: a registry id's provider file, or the module at a path. A provider file's
 * conformance() module is run when it has one, else its create() alone, given the CLI's options but the env (a provider
 * reads no environment), with no drifted twin.
 */
async function conformanceModule(name: string, cwd: string): Promise<{ label: string; module: Partial<ConformanceModule>; declared?: readonly KindCapabilities[] }> {
	const found = await moduleFor(name, cwd);
	// What a registry provider declares of itself, its descriptor's configurations, for health.declared.
	const declared = isProviderId(name) ? descriptorOf(name)?.capabilities : undefined;
	return { label: found.label, module: found.module, ...(declared === undefined ? {} : { declared }) };
}

async function moduleFor(name: string, cwd: string): Promise<{ label: string; module: Partial<ConformanceModule>; file: Record<string, unknown> }> {
	let label = name;
	let module: Record<string, unknown>;
	if (isProviderId(name)) {
		module = { ...(await providerModule(name)) };
	} else if (BARE.test(name)) {
		throw new Usage(`unknown computer provider ${JSON.stringify(name)}: the registry holds ${providerIds.join(", ")}; or give a module path, such as ./my-provider.js`);
	} else {
		label = resolve(cwd, name);
		try {
			module = await import(pathToFileURL(label).href);
		} catch (error) {
			throw new Usage(`cannot load the provider module ${label}: ${(error as Error).message.split("\n")[0]}`);
		}
	}
	if (typeof module.conformance === "function") return { label, module: await module.conformance(), file: module };
	if (typeof module.createProvider !== "function" && typeof module.create === "function") {
		const create = module.create as (options: object) => ComputerProvider | Promise<ComputerProvider>;
		return {
			label,
			module: {
				createProvider: (options: object = {}) => {
					const { env: _env, ...rest } = options as { env?: ProviderEnv };
					return create(rest);
				},
			},
			file: module,
		};
	}
	return { label, module: module as Partial<ConformanceModule>, file: module };
}

/** A name of a module's ENV that holds a secret: an API key, a token, a token's secret. */
const SECRET_NAME = /(^|_)(KEY|TOKEN|SECRET)(_|$)/;

/**
 * A fresh planted value for each secret name, and the text to hunt for in answers. A `*_SSH_KEY` name takes a throwaway
 * ed25519 private key (a provider refuses a non-PEM key at build) and its base64 body line is the secret: the armor is
 * public text that the provider's own errors quote. Every other name takes a random string that is its own secret.
 */
export function plantSecrets(names: readonly string[]): { values: string[]; secrets: string[] } {
	const values: string[] = [];
	const secrets: string[] = [];
	for (const name of names) {
		if (name.endsWith("_SSH_KEY")) {
			const { privateKey } = generateKeyPairSync("ed25519", {
				privateKeyEncoding: { type: "pkcs8", format: "pem" },
				publicKeyEncoding: { type: "spki", format: "pem" },
			});
			values.push(privateKey);
			secrets.push(privateKey.split("\n").filter((line) => line !== "" && !line.startsWith("-----")).join(""));
		} else {
			const value = `agentrun-planted-${randomBytes(12).toString("hex")}`;
			values.push(value);
			secrets.push(value);
		}
	}
	return { values, secrets };
}

/**
 * The provider a conformance module makes, its drifted twin and its run folders (mountFor) when it offers them, and what
 * it says of its run: conformanceImage(), the image when --image names none (asked only then: a module's may make or
 * register its image, so it is given the run's signal), conformanceNotes, strings for the report, and
 * conformanceClock, the clock its provider's timers run on.
 */
async function load(label: string, module: Partial<ConformanceModule>, options: object, { imageNamed, signal }: { imageNamed: boolean; signal?: AbortSignal }, declared?: readonly KindCapabilities[]): Promise<Target> {
	const { createProvider, createDriftedProvider, conformanceImage, mountFor, dialKit } = module;
	if (typeof createProvider !== "function") throw new Usage(`${label} does not export createProvider() or create()`);
	const provider = (await createProvider(options)) as ComputerProvider;
	const lacks = PROVIDER_METHODS.filter((name) => typeof provider?.[name] !== "function");
	if (lacks.length > 0 || typeof provider.id !== "string") {
		throw new Usage(`${label}: createProvider() did not return a ComputerProvider: it lacks ${[...lacks, ...(typeof provider?.id === "string" ? [] : ["id"])].join(", ")}`);
	}
	const target: Target = { provider };
	if (typeof createDriftedProvider === "function") target.drifted = async () => (await createDriftedProvider(options)) as ComputerProvider;
	// The provider file's own declaration; without it, the runner takes the kind registry's entry for the provider's id.
	if (declared !== undefined) target.declared = declared;
	// The same provider built with a planted value in each name of its ENV that holds a secret: a fresh one each time.
	const secretNames = Object.values(module.ENV ?? {}).filter((name) => typeof name === "string" && SECRET_NAME.test(name));
	if (secretNames.length > 0) {
		target.planted = async () => {
			const { values, secrets } = plantSecrets(secretNames);
			const given = (options as { env?: ProviderEnv }).env ?? process.env;
			const env: ProviderEnv = { ...given, ...Object.fromEntries(secretNames.map((name, i) => [name, values[i] as string])) };
			return { provider: (await createProvider({ ...options, env })) as ComputerProvider, secrets };
		};
	}
	if (typeof mountFor === "function") target.mountFor = (kind) => mountFor(kind, options);
	if (typeof dialKit === "function") target.dial = () => dialKit(options);
	if (conformanceImage !== undefined && !imageNamed) {
		const image = typeof conformanceImage === "function" ? await conformanceImage(options, signal ? { signal } : {}) : undefined;
		if (typeof image !== "string" || image === "") throw new Usage(`${label}: conformanceImage() did not return an image`);
		target.image = image;
	}
	const notes: unknown = module.conformanceNotes;
	if (notes !== undefined) {
		if (!Array.isArray(notes) || !notes.every((note) => typeof note === "string")) throw new Usage(`${label}: conformanceNotes is not an array of strings`);
		target.notes = notes;
	}
	const clock: unknown = module.conformanceClock;
	if (clock !== undefined) {
		const { now, sleep } = (clock ?? {}) as Partial<Clock>;
		if (typeof now !== "function" || typeof sleep !== "function") throw new Usage(`${label}: conformanceClock is not a clock: it has no now() and sleep(ms)`);
		target.clock = clock as Clock;
	}
	const cases: unknown = module.cases;
	if (cases !== undefined) {
		const isCase = (one: unknown) => typeof (one as Case | null)?.id === "string" && typeof (one as Case).run === "function" && Array.isArray((one as Case).needs);
		if (!Array.isArray(cases) || !cases.every(isCase)) throw new Usage(`${label}: cases is not an array of cases, each with an id, its needs and run(t)`);
		target.cases = cases as Case[];
	}
	return target;
}

/**
 * The exec pre-check: the host the module's createHost() builds (a conformance module's, else the provider file's own),
 * given the CLI's provider options, and its exec alone on the named machine. Nothing else of the host is called.
 */
async function execStreamMain(name: string, { machine, quick }: { machine: string; quick: boolean }, json: boolean, cwd: string, io: CliIo): Promise<number> {
	const { stdout = process.stdout, stderr = process.stderr, signal, progress = false } = io;
	let host: MachineHost;
	try {
		const found = await moduleFor(name, cwd);
		const createHost = (found.module as { createHost?: unknown }).createHost ?? found.file.createHost;
		if (typeof createHost !== "function") {
			throw new Usage(`${found.label} does not export createHost(options): the exec pre-check builds your MachineHost with it, from your conformance module or your provider file`);
		}
		host = (await createHost(io.providerOptions ?? {})) as MachineHost;
		if (typeof host?.exec !== "function") throw new Error(`${found.label}: createHost() did not return a MachineHost with exec`);
	} catch (error) {
		await write(stderr, `${(error as Error).message}\n`);
		if (error instanceof Usage) {
			await write(stderr, `${USAGE}\n`);
			return 2;
		}
		return 1;
	}
	const report = await checkExecStream(host, machine, {
		longMs: quick ? QUICK_LONG_MS : DEFAULT_LONG_MS,
		...io.execStreamBounds,
		...(signal ? { signal } : {}),
		...(progress ? { onCheck: (check) => stderr.write(`${check.status === "pass" ? "✓" : "✗"} ${check.id}\n`) } : {}),
	});
	await write(stdout, json ? `${JSON.stringify(report, null, 2)}\n` : formatExecStream(report));
	return report.pass ? 0 : 1;
}

export async function main(argv: string[], io: CliIo = {}): Promise<number> {
	const { stdout = process.stdout, stderr = process.stderr, signal, progress = false } = io;
	let args: Args;
	// --only is read against every case either set holds; the set itself is chosen once the provider says its kind.
	const suite = io.cases ?? [...conformanceCases, ...browserCases.filter((c) => !conformanceCases.includes(c))];
	try {
		args = parse(argv, suite);
	} catch (error) {
		await write(stderr, `${(error as Error).message}\n${USAGE}\n`);
		return 2;
	}
	if (args.help) {
		await write(stdout, `${USAGE}\n`);
		return 0;
	}
	const cwd = io.cwd ?? process.env.INIT_CWD ?? process.cwd();
	if (args.execStream) return execStreamMain(args.provider, args.execStream, args.json, cwd, io);
	// What the provider says that is no failure (onNote, as each remote provider takes it) goes in the report.
	const providerNotes: Array<{ computer: string; note: string }> = [];
	const options = { ...(io.providerOptions ?? {}), onNote: (note: { computer: string; note: string }) => providerNotes.push({ computer: note.computer, note: note.note }) };
	let target: Target;
	try {
		const { label, module, declared } = await conformanceModule(args.provider, cwd);
		target = await load(label, module, options, { imageNamed: args.image !== undefined, ...(signal ? { signal } : {}) }, declared);
	} catch (error) {
		await write(stderr, `${(error as Error).message}\n`);
		if (error instanceof Usage) {
			await write(stderr, `${USAGE}\n`);
			return 2;
		}
		return 1;
	}
	// An --only name the suite lacks must be a case of the module's own.
	const unknown = (args.unknownOnly ?? []).map((name) => onlyProblem(name, [...suite, ...(target.cases ?? [])])).find(Boolean);
	if (unknown !== undefined) {
		await write(stderr, `${unknown}\n${USAGE}\n`);
		return 2;
	}
	// The test's clock, else the module's, else the runner's wall clock.
	const clock = io.clock ?? target.clock;
	const onResult = progress ? (r: CaseResult) => stderr.write(`${r.status === "pass" ? "✓" : r.status === "fail" ? "✗" : "-"} ${r.id}\n`) : undefined;
	if (args.tti !== undefined || args.burst !== undefined) {
		const report = await measureTti(target.provider, {
			image: args.image ?? target.image ?? DEFAULT_IMAGE,
			iterations: args.tti ?? 0,
			burst: args.burst ?? 0,
			...(args.run ? { run: args.run } : {}),
			...(target.notes && target.notes.length > 0 ? { notes: target.notes } : {}),
			...(signal ? { signal } : {}),
			...(clock ? { clock } : {}),
			...(onResult ? { onResult } : {}),
		});
		if (providerNotes.length > 0) report.providerNotes = providerNotes;
		await write(stdout, args.json ? `${JSON.stringify(report, null, 2)}\n` : formatTti(report));
		return report.pass ? 0 : 1;
	}
	const cases = [...(io.cases ?? casesFor(target.provider.capabilities().kind)), ...(target.cases ?? [])];
	const report = await runConformance(target.provider, {
		image: args.image ?? target.image ?? DEFAULT_IMAGE,
		...(target.notes && target.notes.length > 0 ? { notes: target.notes } : {}),
		cases,
		...(args.only ? { only: args.only } : {}),
		...(args.kind ? { kind: args.kind } : {}),
		...(args.fixture ? { fixture: resolve(cwd, args.fixture) } : {}),
		...(args.gpu ? { gpu: args.gpu } : {}),
		...(args.long ? { long: true } : {}),
		...(args.concurrency ? { concurrency: args.concurrency } : {}),
		...(args.run ? { run: args.run } : {}),
		...(signal ? { signal } : {}),
		...(target.drifted ? { drifted: target.drifted } : {}),
		...(target.declared ? { declared: target.declared } : {}),
		...(target.planted ? { planted: target.planted } : {}),
		...(target.mountFor ? { mountFor: target.mountFor } : {}),
		...(target.dial ? { dial: target.dial } : {}),
		...(onResult ? { onResult } : {}),
		...(io.cdp ? { cdp: io.cdp } : {}),
		...(clock ? { clock } : {}),
	});
	if (providerNotes.length > 0) report.providerNotes = providerNotes;
	await write(stdout, args.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
	if (report.kindVerdict) return report.kindVerdict.verdict === "pass" ? 0 : 1;
	return report.core === "pass" ? 0 : report.core === "partial" ? 3 : 1;
}

if (isCommand(import.meta)) {
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	process.exitCode = await main(process.argv.slice(2), { signal: controller.signal, progress: process.stderr.isTTY === true });
	process.off("SIGINT", stop);
	process.off("SIGTERM", stop);
	// The report is written. Node exits once nothing is left; a provider call the runner stopped waiting for may still
	// hold the event loop, so this ends the process after a grace period, without holding it open itself.
	setTimeout(() => process.exit(), 5000).unref();
}
