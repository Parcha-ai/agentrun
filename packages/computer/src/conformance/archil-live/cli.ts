// The live checks for a long-lived Archil sandbox, from the repository's root:
//
//   pnpm --filter @parcha/agentrun-computer run live:archil --dry-run
//   pnpm --filter @parcha/agentrun-computer run live:archil --only size,no-way-out
//
// They ask of a real account what a sandbox kept for days leans on: its size, how fast a fork of a stopped template
// starts, pause and wake, no way out, control without a network, the app's port, that nothing starts
// early, AgentRun inside, and many at once. They stand beside the conformance suite and not in it: the suite asks the
// provider's contract of one computer from the box image, and never forks, stops, or opens a port.
// Like it, they run only with AGENTRUN_COMPUTER_LIVE_ARCHIL=1 and COMPUTER_ARCHIL_API_KEY and COMPUTER_ARCHIL_REGION
// (../archil-sandbox.ts). --dry-run reads none of them; --sweep needs no live switch, since it makes nothing.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isCommand } from "../../entry.js";
import { vendorSdk } from "../../vendor-sdk.js";
import { ARCHIL } from "../../descriptors/archil.js";
import type { Env } from "../module-kit.js";
import { newRunId, RUN_ID } from "../runner.js";
import { type CheckContext, FULL, type LiveCheck, type LiveOptions, type Outcome, SMALL } from "./check.js";
import { liveChecks } from "./checks/index.js";
import { bounded, Lab, sweepRun, type SweepResult, type Timing, TIMING, upNow } from "./lab.js";
import { type CheckReport, type LiveReport, planTable, resultTable } from "./report.js";
import { ENV } from "../archil-sandbox.js";
import { ARCHIL_IMAGE, type LiveArchil, openArchil, Redactor, wordsOf } from "./vendor.js";

const ids = liveChecks.map(({ id }) => id).join(", ");
const USAGE = `usage: pnpm --filter @parcha/agentrun-computer run live:archil [--dry-run] [--only <check>,...] [--full] [options]
       pnpm --filter @parcha/agentrun-computer run live:archil --sweep <run id> [--delete]
  --dry-run       print what would be made, for how long, and the most it could cost; needs no key and makes nothing
  --only          these checks alone, by number (1 to 9) or name: ${ids}
  --full          the pass marks' own counts: ${FULL.forks} forks, ${FULL.cycles} cycles, ${FULL.bootForks} boot forks, ${FULL.together} at once, ${FULL.maxRunning} running at most
  --forks <n>     check 2's forks (default ${SMALL.forks})
  --cycles <n>    check 3's pauses and wakes (default ${SMALL.cycles})
  --boot-forks <n>  check 7's denied forks with a service that starts at boot (default ${SMALL.bootForks})
  --together <n>  check 9's sandboxes at once (default ${SMALL.together})
  --max-running <n>  the most sandboxes that run at once (default ${SMALL.maxRunning}); check 2 forks that many at a time
  --cpus <n> --memory-gb <n> --disk-gb <n>  the size checks 1 and 9 ask for (default ${SMALL.cpus}, ${SMALL.memoryGb}, ${SMALL.diskGb})
  --transfer-mb <n>  check 5's transfer each way (default ${SMALL.transferMb})
  --late <n>      check 6's late requests (default ${SMALL.lateRequests})
  --work <n>      check 9's work, 1 being about 20 s a part and round (default ${SMALL.work})
  --server <version>  check 8's @parcha/agentrun-serve, an npm version or tag (default ${SMALL.server})
  --image <ref>   what the sandboxes start from (default ${ARCHIL_IMAGE})
  --run <id>      the run's id, 12 hex characters (default a fresh one)
  --out <file>    the JSON report (default archil-live-<run id>.json here), written again after each check
  --sweep <id>    list what is left of a run; with --delete, delete it
exit: 0 every check passed and nothing is left; 1 one did not, or something is left; 2 a usage error`;

class Usage extends Error {}

interface Args {
	options: LiveOptions;
	checks: LiveCheck[];
	dryRun: boolean;
	run: string;
	out?: string;
	sweep?: string;
	remove: boolean;
	help: boolean;
}

const COUNTS: Record<string, { field: keyof LiveOptions; whole: boolean }> = {
	"--forks": { field: "forks", whole: true },
	"--cycles": { field: "cycles", whole: true },
	"--boot-forks": { field: "bootForks", whole: true },
	"--together": { field: "together", whole: true },
	"--max-running": { field: "maxRunning", whole: true },
	"--cpus": { field: "cpus", whole: true },
	"--memory-gb": { field: "memoryGb", whole: false },
	"--disk-gb": { field: "diskGb", whole: false },
	"--transfer-mb": { field: "transferMb", whole: false },
	"--late": { field: "lateRequests", whole: true },
	"--work": { field: "work", whole: false },
};

function checksOf(names: string): LiveCheck[] {
	const asked = names.split(",").map((name) => name.trim()).filter(Boolean);
	if (asked.length === 0) throw new Usage(`--only names no check; they are 1 to 9 or ${ids}`);
	for (const name of asked) if (!liveChecks.some((check) => check.id === name || String(check.n) === name)) throw new Usage(`--only: ${name} is no check; they are 1 to 9 or ${ids}`);
	return liveChecks.filter((check) => asked.includes(check.id) || asked.includes(String(check.n)));
}

export function parse(argv: readonly string[]): Args {
	let checks = [...liveChecks];
	let given: Partial<LiveOptions> = {};
	let full = false;
	const args: Omit<Args, "options" | "checks"> = { dryRun: false, run: newRunId(), remove: false, help: false };
	for (let i = 0; i < argv.length; i++) {
		const [flag = "", inline] = (argv[i] ?? "").split(/=(.*)/s, 2);
		// pnpm hands a "--" of its own on to the script.
		if (flag === "--" && inline === undefined) continue;
		const value = () => {
			const next = inline ?? argv[++i];
			if (next === undefined || next === "" || (inline === undefined && next.startsWith("--"))) throw new Usage(`${flag} needs a value`);
			return next;
		};
		const id = () => {
			const text = value();
			if (!RUN_ID.test(text)) throw new Usage(`${flag}: ${JSON.stringify(text)} is not a run id, 12 hex characters`);
			return text;
		};
		const count = COUNTS[flag];
		if (count !== undefined) {
			const text = value();
			const number = Number(text);
			if (!(count.whole ? /^[1-9]\d*$/ : /^\d+(\.\d+)?$/).test(text) || !(number > 0)) throw new Usage(`${flag}: ${JSON.stringify(text)} is not a ${count.whole ? "whole " : ""}number over 0`);
			given = { ...given, [count.field]: number };
		} else if (flag === "--dry-run") args.dryRun = true;
		else if (flag === "--full") full = true;
		else if (flag === "--only") checks = checksOf(value());
		else if (flag === "--server") {
			const version = value();
			if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(version)) throw new Usage(`--server: ${JSON.stringify(version)} is not an npm version or tag`);
			given.server = version;
		} else if (flag === "--image") given.image = value();
		else if (flag === "--run") args.run = id();
		else if (flag === "--sweep") args.sweep = id();
		else if (flag === "--delete") args.remove = true;
		else if (flag === "--out") args.out = value();
		else if (flag === "--help" || flag === "-h") args.help = true;
		else throw new Usage(`unknown option ${flag}`);
	}
	if (args.remove && args.sweep === undefined) throw new Usage("--delete goes with --sweep");
	const options = { ...SMALL, image: ARCHIL_IMAGE, ...(full ? FULL : {}), ...given };
	for (const check of checks) {
		const { peak } = check.plan(options);
		if (peak > options.maxRunning) throw new Usage(`check ${check.id} runs ${peak} sandboxes at once, over --max-running ${options.maxRunning}`);
	}
	return { ...args, options, checks };
}

export interface CliIo {
	/** The result, and the dry run's list. */
	out?(text: string): void;
	/** Progress, a line at a time. */
	err?(text: string): void;
	env?: Env;
	cwd?: string;
	signal?: AbortSignal;
	/** The SDK's Archil class; default the disk package's. A test gives a stand-in. */
	Archil?: LiveArchil;
	/** What loads the class for the check of the SDK itself; default the disk package's. */
	loadArchil?: CheckContext["loadArchil"];
	resolve?: CheckContext["resolve"];
	baseOf?(hostname: string): URL;
	timing?: Partial<Timing>;
}

const SDK_VERSION = (JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { optionalDependencies: Record<string, string> }).optionalDependencies.disk ?? "?";
const NO_SWEEP: SweepResult = { found: 0, deleted: 0, left: [] };

export async function main(argv: readonly string[], io: CliIo = {}): Promise<number> {
	const redactor = new Redactor();
	const { env = process.env, cwd = process.env.INIT_CWD ?? process.cwd(), signal = new AbortController().signal } = io;
	const out = (text: string) => (io.out ?? ((line: string) => void process.stdout.write(`${line}\n`)))(redactor.clean(text));
	const log = (text: string) => (io.err ?? ((line: string) => void process.stderr.write(`${line}\n`)))(redactor.clean(text));
	const timing = { ...TIMING, ...io.timing };
	let args: Args;
	try {
		args = parse(argv);
	} catch (error) {
		if (!(error instanceof Usage)) throw error;
		log(`${error.message}\n${USAGE}`);
		return 2;
	}
	if (args.help) return out(USAGE), 0;
	if (args.dryRun) return out(`${planTable(args.checks, args.options)}\n\nNothing was made. Every name would start with agentrun-live-<run id>.`), 0;

	// Before the client is made: its own failure may quote the key.
	redactor.add(env[ENV.key]);
	let opened: Awaited<ReturnType<typeof openArchil>>;
	try {
		opened = await openArchil(env, { makes: args.sweep === undefined, ...(io.Archil === undefined ? {} : { Archil: io.Archil }) });
	} catch (error) {
		log(wordsOf(error));
		return 2;
	}
	const { client, region } = opened;

	if (args.sweep !== undefined) {
		const swept = await sweepRun({ client, run: args.sweep, timing, log, remove: args.remove });
		out(args.remove ? `${swept.deleted} of ${swept.found} deleted${swept.left.length > 0 ? `; still there:\n${swept.left.join("\n")}` : ""}` : swept.left.length > 0 ? `left of run ${args.sweep}:\n${swept.left.join("\n")}` : `nothing is left of run ${args.sweep}`);
		return swept.left.length > 0 ? 1 : 0;
	}

	const path = resolve(cwd, args.out ?? `archil-live-${args.run}.json`);
	const report: LiveReport = { run: args.run, startedAt: new Date().toISOString(), region, sdk: `disk ${SDK_VERSION}`, node: process.version, options: args.options, checks: [], left: [] };
	const save = () => writeFileSync(path, redactor.clean(`${JSON.stringify(report, null, "\t")}\n`), { mode: 0o600 });
	save();
	log(`run ${args.run} in ${region}; report: ${path}`);

	for (const check of args.checks) {
		if (signal.aborted) break;
		report.checks.push(await one(check));
		save();
		const last = report.checks.at(-1) as CheckReport;
		log(`${check.id}: ${last.status}, ${last.summary}`);
	}
	// Once more over the whole run: a create whose answer was lost may have come true after its check had cleaned up.
	const last = await sweepRun({ client, run: args.run, timing, log, remove: true });
	report.left = last.left;
	report.endedAt = new Date().toISOString();
	save();
	out(`${resultTable(report)}\nReport: ${path}`);
	const finished = report.checks.length === args.checks.length;
	return finished && report.left.length === 0 && report.checks.every(({ status }) => status === "pass") ? 0 : 1;

	/** One check, held to its limit, then its clean-up, whatever became of it. */
	async function one(check: LiveCheck): Promise<CheckReport> {
		const plan = check.plan(args.options);
		const say = (line: string) => log(`  [${check.id}] ${line}`);
		log(`${check.n === undefined ? "" : `${check.n}. `}${check.title}: ${check.mark}`);
		const from = performance.now();
		const ended = new AbortController();
		const stop = AbortSignal.any([signal, ended.signal]);
		// What an earlier check could not delete may be up still. When even the listing fails, all it named counts.
		const elsewhere = await upNow(client, args.run, timing.callMs).catch(() => report.checks.reduce((sum, { cleanUp }) => sum + cleanUp.left.length, 0));
		const lab = new Lab({ client, run: args.run, check: check.id, image: args.options.image, ttlSeconds: Math.max(60, plan.limitMinutes * 60), maxRunning: args.options.maxRunning, elsewhere, signal: stop, log: say, redactor, timing, ...(io.baseOf === undefined ? {} : { baseOf: io.baseOf }) });
		const loadArchil = io.loadArchil ?? (async () => (await vendorSdk<{ Archil: LiveArchil }>(ARCHIL.label, "disk")).Archil);
		const context: CheckContext = { lab, options: args.options, region, log: say, signal: stop, loadArchil, ...(io.resolve === undefined ? {} : { resolve: io.resolve }) };
		let outcome: Outcome | { status: "error"; summary: string; data: unknown };
		try {
			if (plan.peak + elsewhere > args.options.maxRunning) throw new Error(`not run: ${elsewhere} of this run's sandboxes are up still, and with the ${plan.peak} it needs that is over --max-running ${args.options.maxRunning}`);
			outcome = await bounded(check.run(context), plan.limitMinutes * 60_000, `check ${check.id}`, signal);
		} catch (error) {
			outcome = { status: "error", summary: wordsOf(error), data: null };
		}
		// Whatever the check still waits for ends here, before anything is deleted under it.
		ended.abort(new Error(`check ${check.id} has ended`));
		const cleanUp = await lab.cleanUp().catch((error: unknown): SweepResult => ({ ...NO_SWEEP, left: [`the clean-up failed: ${wordsOf(error)}`] }));
		for (const one of cleanUp.left) say(`still there: ${one}`);
		const again = lab.repeats.reduce((sum, { times }) => sum + times, 0);
		if (again > 0) outcome.summary += `; ${again} ${again === 1 ? "call was" : "calls were"} made again after a failure on the way`;
		return { id: check.id, ...(check.n === undefined ? {} : { n: check.n }), title: check.title, mark: check.mark, ...outcome, ...(plan.counts === undefined ? {} : { counts: plan.counts }), seconds: Math.round((performance.now() - from) / 100) / 10, made: lab.made, lostAnswers: lab.lost, repeats: lab.repeats, cleanUp };
	}
}

if (isCommand(import.meta)) {
	const stop = new AbortController();
	// The first Ctrl-C ends the check and cleans up; a second one leaves at once, and --sweep takes what is left.
	process.once("SIGINT", () => {
		console.error("stopping: cleaning up first (Ctrl-C again to leave now, then --sweep <run id> --delete)");
		stop.abort(new Error("stopped by Ctrl-C"));
	});
	process.once("SIGTERM", () => stop.abort(new Error("stopped by SIGTERM")));
	// A closed terminal: nobody reads on, and what was made must still go.
	process.once("SIGHUP", () => stop.abort(new Error("stopped by SIGHUP: the terminal closed")));
	for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
	// A failure nobody waited for ends the check, not the process: its clean-up must still run.
	process.on("unhandledRejection", (error) => stop.abort(error));
	process.exit(await main(process.argv.slice(2), { signal: stop.signal }));
}
