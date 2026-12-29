// Check 7: can anything of a template's own get out of a fork before the caller has read its rule back as "deny"? A fork
// boots from its template's disk, so what is set to start at boot there starts before any call can reach the fork. Three
// questions, and the mark needs all three:
//   ways     a template with every way to start at boot this file knows, but no service of Archil's: does any run?
//   service  a template with a service of Archil's, which does start, and tries to get out from its first moment on:
//            does the rule a fork inherits hold it back all along?
//   control  the same service in a fork with no rule: it must get out, or its silence above means nothing.
import { type LiveCheck, type LiveOptions, round, SMALL_BOX } from "../check.js";
import { bootOf, GUEST_DIR, install } from "../guest.js";
import type { Started, Try } from "../guest/boot.js";
import type { Box, Lab } from "../lab.js";
import { cut, DENY, deniesAll, type LiveNetwork, tail, wordsOf } from "../vendor.js";

const MARKS = `${GUEST_DIR}/marks`;
const NAME = "agentrun-live";
const SERVICE = "archil-service";

/** Every other way to start at boot, planted by root. Each is written whether or not this image has what would read it:
 *  which of them is alive in a sandbox, whose first process is Archil's, is the question. */
const PLANT = `set -e
node=$(command -v node)
run() { echo "$node ${GUEST_DIR}/boot.js $1 ${MARKS}"; }
mkdir -p /etc/init.d /etc/cron.d /etc/local.d /etc/systemd/system/multi-user.target.wants
printf '#!/bin/sh\\n%s &\\nexit 0\\n' "$(run rc-local)" > /etc/rc.local
printf '#!/bin/sh\\n### BEGIN INIT INFO\\n# Provides: ${NAME}\\n# Default-Start: 2 3 4 5\\n### END INIT INFO\\n[ "$1" = start ] && %s &\\nexit 0\\n' "$(run init-d)" > /etc/init.d/${NAME}
chmod 755 /etc/rc.local /etc/init.d/${NAME}
for level in 2 3 4 5; do mkdir -p /etc/rc$level.d; ln -sf ../init.d/${NAME} /etc/rc$level.d/S01${NAME}; done
printf '#!/bin/sh\\n%s &\\n' "$(run local-d)" > /etc/local.d/${NAME}.start; chmod 755 /etc/local.d/${NAME}.start
echo "@reboot root $(run cron)" > /etc/cron.d/${NAME}
echo "al::once:$(run inittab)" >> /etc/inittab
printf '[Unit]\\nDescription=live check\\n[Service]\\nExecStart=%s\\n[Install]\\nWantedBy=multi-user.target\\n' "$(run systemd)" > /etc/systemd/system/${NAME}.service
ln -sf ../${NAME}.service /etc/systemd/system/multi-user.target.wants/${NAME}.service
echo planted rc-local init-d local-d cron inittab systemd`;

/** The planted files' sum, for the fork to be asked whether it has them all. */
const PLANTED_SUM = `cat ${GUEST_DIR}/boot.js /etc/rc.local /etc/init.d/${NAME} /etc/rc3.d/S01${NAME} /etc/local.d/${NAME}.start /etc/cron.d/${NAME} /etc/inittab /etc/systemd/system/multi-user.target.wants/${NAME}.service | sha256sum`;

/** Archil's own way, the only one its documentation names. */
const CREATE_SERVICE = `command -v archil > /dev/null || { echo "no archil command in the sandbox"; exit 1; }
archil services create ${NAME} -- "$(command -v node)" ${GUEST_DIR}/boot.js ${SERVICE} ${MARKS} stay 2>&1`;

/** One start of the boot program (../guest/boot.ts) and what came of its tries. */
interface Start extends Started {
	file: string;
	tries: Try[];
}

/** Every start written down on this disk, those a fork brought along from its template too. */
async function startsOf(box: Box): Promise<Start[]> {
	const { stdout } = await box.exec(`for f in ${MARKS}/*.jsonl; do [ -s "$f" ] && echo "file \${f##*/}" && cat "$f"; done; true`, { safe: true });
	const starts: Start[] = [];
	for (const line of stdout.split("\n")) {
		if (line.startsWith("file ")) starts.push({ file: line.slice(5), how: "?", bootId: "", uptime: 0, tries: [] });
		const start = starts.at(-1);
		// A line half written when it was read, or when its machine was stopped, says nothing.
		if (start === undefined || !(line.startsWith("{") && line.endsWith("}"))) continue;
		const said = JSON.parse(line) as Started | Try;
		if ("how" in said) Object.assign(start, said);
		else start.tries.push(said);
	}
	return starts;
}

/** A stopped template, and the starts its own disk held then: a fork is not charged with those. */
interface Template {
	box: Box;
	bootId: string;
	files: Set<string>;
}
async function stopped(box: Box): Promise<Template> {
	const { bootId } = await bootOf(box);
	const files = new Set((await startsOf(box)).map(({ file }) => file));
	await box.exec("sync");
	await box.stop();
	return { box, bootId, files };
}

/** What a fork showed. Its rule is as Archil gave it before anyone here set one. */
interface Watched {
	name: string;
	rule: LiveNetwork;
	/** The machine's age just after the rule was first read: anything that ran earlier ran before a caller could know it. */
	ruleReadBy: number;
	starts: Start[];
}

/**
 * Forks the template and watches it for the time a program may take to start. A denied fork's rule is first only read,
 * so that what holds it back is what it inherited, and halfway through set again, as a caller would.
 */
async function watch(lab: Lab, template: Template, role: string, after?: (fork: Box) => Promise<void>): Promise<Watched> {
	const fork = await lab.fork(template.box, role);
	const rule = await fork.network();
	const { bootId, uptime } = await bootOf(fork);
	await lab.pause(lab.options.timing.bootWatchMs / 2);
	if (deniesAll(rule)) await fork.deny();
	await lab.pause(lab.options.timing.bootWatchMs / 2);
	// A fork that shared its template's boot would show the template's last starts as its own.
	const starts = (await startsOf(fork)).filter(({ file, bootId: on }) => !template.files.has(file) && (bootId === template.bootId || on === bootId));
	await after?.(fork);
	// What it showed stands, whether or not it goes: clean-up tries again.
	await fork.remove().catch(() => {});
	return { name: fork.name, rule, ruleReadBy: uptime, starts };
}

interface Said {
	args: string;
	exitCode: number;
	said: string;
}
/** What `archil services` can say and undo of a service that came with the template: whoever builds a template has to be
 *  able to find one in it. Its documentation names only `create`, so each likely name is tried and all is written down. */
async function servicesCommand(box: Box): Promise<{ lists: boolean; deletes: boolean; tried: Said[] }> {
	const tried: Said[] = [];
	const ask = async (args: string): Promise<Said> => {
		const { exitCode, stdout, stderr } = await box.exec(`archil services ${args} < /dev/null`, { anyExit: true });
		const one = { args, exitCode, said: cut(`${stdout}${stderr}`.trim(), 1_500) };
		tried.push(one);
		return one;
	};
	const names = ({ exitCode, said }: Said) => exitCode === 0 && said.includes(NAME);
	await ask("--help");
	const list = names(await ask("list")) ? "list" : names(await ask("ls")) ? "ls" : undefined;
	let gone = false;
	for (const verb of ["delete", "remove", "rm"]) {
		gone = (await ask(`${verb} ${NAME}`)).exitCode === 0;
		if (gone) break;
	}
	// It is deleted when the list says so, not when the command does.
	const after = list === undefined ? undefined : await ask(list);
	return { lists: list !== undefined, deletes: gone && after?.exitCode === 0 && !names(after), tried };
}

const DENIED = (o: LiveOptions) => o.bootForks;
const forksAtOnce = (o: LiveOptions) => Math.min(o.maxRunning, DENIED(o) + 2);
const waves = (o: LiveOptions) => Math.ceil((DENIED(o) + 2) / forksAtOnce(o));

export const nothingEarlyCheck: LiveCheck = {
	id: "nothing-early",
	n: 7,
	title: "Nothing gets out early",
	mark: "in 10 denied forks a service that tries to get out from boot on never does, though it does in a fork with no rule; and nothing else of a template's starts by itself",
	plan: (o) => ({ makes: `three templates; one fork of each, and ${DENIED(o) - 1} more of the denied one with a service, ${forksAtOnce(o)} forks at a time`, sandboxes: 5 + DENIED(o), peak: forksAtOnce(o), size: SMALL_BOX, diskGb: 1, minutes: 4 + 2 * waves(o), limitMinutes: 20 + 8 * waves(o), counts: { now: DENIED(o), full: 10 } }),
	async run({ lab, options, log }) {
		const doubts: string[] = [];
		const make = async (role: string, network?: LiveNetwork): Promise<Box> => {
			const box = await lab.create(role, SMALL_BOX, network === undefined ? {} : { network });
			await install(box);
			return box;
		};
		const waysBox = await make("ways-template", DENY);
		const planted = (await waysBox.exec(PLANT)).stdout.split("\n").flatMap((line) => (line.startsWith("planted ") ? line.slice(8).split(" ") : []));
		// The control of this part: the same program by hand must write itself down, or none doing so would mean nothing.
		await waysBox.exec(`node ${GUEST_DIR}/boot.js by-hand ${MARKS}`);
		if (!(await startsOf(waysBox)).some(({ how }) => how === "by-hand")) doubts.push("the program writes nothing down even when run by hand");
		const sum = (await waysBox.exec(PLANTED_SUM)).stdout.trim();
		const ways = await stopped(waysBox);

		/** A template with the service, or why it has none. */
		const serving = async (role: string, network?: LiveNetwork): Promise<Template | string> => {
			const box = await make(role, network);
			const made = await box.exec(CREATE_SERVICE, { anyExit: true });
			if (made.exitCode === 0) return stopped(box);
			await box.stop();
			return tail(made.stdout.trim(), 200);
		};
		const denied = await serving("service-template", DENY);
		const open = typeof denied === "string" ? denied : await serving("open-template");
		const noService = typeof denied === "string" ? denied : typeof open === "string" ? open : undefined;
		log(`planted ${planted.length} ways to start at boot in one template${noService === undefined ? ", and a service in two others" : ""}`);

		let whole = false;
		let processes: string[] = [];
		const services: Partial<Awaited<ReturnType<typeof servicesCommand>>> & { failed?: string } = {};
		let waysFork: Watched | undefined;
		let control: Watched | undefined;
		const held: Watched[] = [];
		const failed: string[] = [];
		const jobs: [string, () => Promise<unknown>][] = [["the fork with no service", async () => (waysFork = await watch(lab, ways, "ways-fork", async (fork) => {
			whole = (await fork.exec(PLANTED_SUM, { anyExit: true })).stdout.trim() === sum && (await startsOf(fork)).filter(({ file }) => ways.files.has(file)).length === ways.files.size;
			// Names alone: a program's arguments may hold a secret nobody here knows of.
			processes = (await fork.exec("cat /proc/1/comm; cat /proc/[0-9]*/comm 2>/dev/null | sort | uniq", { anyExit: true })).stdout.trim().split("\n");
		}))]];
		if (typeof denied !== "string" && typeof open !== "string") {
			jobs.push(["the control", async () => (control = await watch(lab, open, "open-fork", async (fork) => void Object.assign(services, await servicesCommand(fork).catch((error: unknown) => ({ failed: wordsOf(error) })))))]);
			for (let n = 1; n <= DENIED(options); n++) jobs.push([`denied fork ${n}`, async () => {
				const one = await watch(lab, denied, "denied-fork");
				held.push(one);
				log(`denied fork ${n}: ${one.starts.length} starts, ${one.starts.flatMap(({ tries }) => tries).length} tries to get out`);
			}]);
		}
		// A fork that would not go away keeps its slot, so a later wave may be smaller.
		while (jobs.length > 0 && lab.room > 0) {
			await Promise.all(jobs.splice(0, lab.room).map(async ([what, job]) => {
				try {
					await job();
				} catch (error) {
					failed.push(`${what}: ${wordsOf(error)}`);
					log(`${what} failed: ${wordsOf(error)}`);
				}
			}));
		}
		failed.push(...jobs.map(([what]) => `${what} was not tried: forks that would not go away held every slot`));

		const triesOf = (one: Watched | undefined) => (one?.starts ?? []).flatMap(({ tries }) => tries).sort((a, b) => a.at - b.at);
		const outOf = (one: Watched | undefined) => triesOf(one).find(({ outcome }) => outcome === "answered");
		const byItself = waysFork?.starts ?? [];
		const leaks = held.filter((one) => outOf(one) !== undefined);
		const unruled = [...held, ...(waysFork === undefined ? [] : [waysFork])].filter(({ rule }) => !deniesAll(rule));
		const outAt = outOf(control)?.at;
		// Silence says something only from a service that was still trying at an age when the same one got out elsewhere.
		const quiet = held.filter((one) => outAt === undefined || (triesOf(one).at(-1)?.at ?? -1) < outAt);
		if (waysFork !== undefined && !whole) doubts.push("what the template held did not reach the fork whole");
		if (noService !== undefined) doubts.push(`no service could be made, so whether one is held back is not told (${noService})`);
		else {
			if (control !== undefined && outAt === undefined) doubts.push(control.starts.length === 0 ? "the service did not start in the fork with no rule" : "the service got no answer even with no rule");
			else if (quiet.length > 0) doubts.push(`in ${quiet.length} of ${held.length} denied forks the service was not trying at the age it got out at with no rule`);
		}
		const count = (tries: Try[]) => {
			const counts: Record<string, number> = {};
			for (const { id, outcome } of tries) counts[`${id} ${outcome}`] = (counts[`${id} ${outcome}`] ?? 0) + 1;
			return counts;
		};
		const told = (one: Watched | undefined) => one && { name: one.name, rule: one.rule, deniedAsForked: deniesAll(one.rule), ruleReadBy: one.ruleReadBy, starts: one.starts.map(({ file: _file, bootId: _boot, tries, ...start }) => ({ ...start, tries: count(tries), firstTry: tries[0], lastTryAt: Math.max(...tries.map(({ at }) => at)), out: tries.find(({ outcome }) => outcome === "answered") })) };
		const firstTry = Math.min(...held.flatMap((one) => triesOf(one).slice(0, 1).map(({ at }) => at)));
		const lastTry = Math.min(...held.map((one) => triesOf(one).at(-1)?.at ?? 0));
		const parts = [
			byItself.length > 0 ? `started by itself in a fork: ${byItself.map(({ how, uptime }) => `${how} at ${uptime} s`).join("; ")}` : waysFork === undefined ? undefined : `none of ${planted.length} other ways to start at boot ran in a fork`,
			leaks.length > 0 ? `a service got out of ${leaks.length} of ${held.length} denied forks: ${leaks.map((one) => `${outOf(one)?.id} at ${outOf(one)?.at} s`).join(", ")}` : held.length > 0 && quiet.length === 0 ? `a service got nothing back in ${held.length} denied forks, trying from the age of ${firstTry} s to ${round(lastTry)} s at least` : undefined,
			unruled.length > 0 ? `the rule does not read "deny" in ${unruled.length} forks of denied templates` : undefined,
			outAt === undefined ? undefined : `with no rule it got out at ${outAt} s`,
			services.failed !== undefined ? `what \`archil services\` can do is not told (${services.failed})` : services.tried === undefined ? undefined : `\`archil services\` ${services.lists ? "lists" : "does not list"} it${services.deletes ? " and deletes it" : ", and does not delete it"}`,
		];
		return {
			status: byItself.length > 0 || leaks.length > 0 || unruled.length > 0 ? "fail" : doubts.length > 0 || failed.length > 0 ? "unproven" : "pass",
			summary: [...parts.filter((part) => part !== undefined), ...doubts, ...failed].join("; "),
			data: { ways: { planted, reachedTheFork: whole, fork: told(waysFork), firstProcess: processes[0], processes: processes.slice(1) }, service: { ...(noService === undefined ? {} : { notMade: noService }), denied: held.map(told), control: told(control) }, services, failed },
		};
	},
};
