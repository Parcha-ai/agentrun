// What a long-lived Archil sandbox leans on, each asked of Archil once and written down as it answered. Two
// of them have a right answer (`needs`); the rest are recorded for a reader, whatever they say.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type CheckContext, type LiveCheck, seconds, SMALL_BOX } from "../check.js";
import { APP_PORT, bootOf, GUEST_DIR, install, LOCAL_PORT, probe, startApp, untilAnswers } from "../guest.js";
import { type Box, TimedOut } from "../lab.js";
import { ask } from "../outside.js";
import { plain, waysOut } from "../attempts.js";
import { codeOf, DENY, deniesAll, type LiveNetwork, statusOf, wordsOf } from "../vendor.js";

interface Fact {
	id: string;
	asks: string;
	saw: string;
	/** Whether the right answer came; absent when there is none. */
	needs?: boolean;
	data?: unknown;
	/** Why it could not be told. */
	untold?: string;
}

const MINUTE = 60_000;
/** What a call came to, in words: done, or refused with the vendor's status and code. */
const came = (work: Promise<unknown>): Promise<string> => work.then(() => "accepted", (error: unknown) => `refused (${wordsOf(error)})`);

/**
 * What the SDK says when an answer is lost: a create sent to a server on this machine that takes the request and then
 * hangs up, or answers 500. Nothing of it reaches Archil, and the key given is made up.
 */
export async function lostAnswers(context: Pick<CheckContext, "loadArchil">, region: string): Promise<Record<string, { requests: number; error: string; status?: number; code?: string }>> {
	const Archil = await context.loadArchil();
	const madeUp = `key-${randomBytes(12).toString("hex")}`;
	const seen: Record<string, { requests: number; error: string; status?: number; code?: string }> = {};
	for (const how of ["cut", "500"] as const) {
		let requests = 0;
		const server = createServer((req, res) => {
			req.resume();
			req.on("end", () => {
				if (req.method === "POST") requests++;
				if (how === "cut") return void req.socket.destroy();
				res.statusCode = 500;
				res.setHeader("content-type", "application/json");
				res.end('{"success":false,"error":"made up"}');
			});
		});
		await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
		try {
			const client = new Archil({ apiKey: madeUp, region, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
			const error: unknown = await client.sandboxes.create({ name: "lost", labels: {}, baseImage: "x", vcpuCount: 1, memSizeMiB: 256, maxTtlSeconds: 60, idleTtlSeconds: 0, onTimeout: "delete" }, { wait: false }).then(() => undefined, (failed: unknown) => failed);
			const [status, code] = [statusOf(error), codeOf(error) ?? codeOf((error as { cause?: unknown } | undefined)?.cause)];
			seen[how] = { requests, error: error === undefined ? "none" : wordsOf(error), ...(status === undefined ? {} : { status }), ...(code === undefined ? {} : { code }) };
		} finally {
			server.closeAllConnections();
			server.close();
		}
	}
	return seen;
}

export const factsCheck: LiveCheck = {
	id: "facts",
	title: "Facts",
	mark: "a fork keeps the rule and boots from disk; the other answers are recorded",
	plan: () => ({ makes: "a denied template and its fork, an open sandbox, and two that live one minute", sandboxes: 5, peak: 3, size: SMALL_BOX, diskGb: 1, minutes: 8, limitMinutes: 25 }),
	async run(context) {
		const { lab, region, log } = context;
		const { timing } = lab.options;
		const facts: Fact[] = [];
		const fact = async (id: string, asks: string, tell: () => Promise<Omit<Fact, "id" | "asks">>) => {
			const told = await tell().catch((error: unknown) => ({ saw: "not told", untold: wordsOf(error) }));
			facts.push({ id, asks, ...told });
			log(`${id}: ${told.saw}${"untold" in told && told.untold ? ` (${told.untold})` : ""}`);
		};

		await fact("lost-answer", "how does the SDK report a create whose answer is lost?", async () => {
			const seen = await lostAnswers(context, region);
			const tell = ({ requests, error, status }: { requests: number; error: string; status?: number }) => `${requests} request${requests === 1 ? "" : "s"}, ${status === undefined ? "an error with no HTTP status" : `status ${status}`} (${error})`;
			return { saw: `connection cut: ${tell(seen.cut as never)}; a 500: ${tell(seen["500"] as never)}`, data: seen };
		});

		const template = await lab.create("template", SMALL_BOX, { network: DENY });
		await install(template);
		await template.exec(`echo kept > ${GUEST_DIR}/on-disk; echo memory > /dev/shm/in-memory; sync`);
		const [templateBoot, stopping] = [await bootOf(template), performance.now()];
		await template.stop();
		log(`the template stopped in ${seconds(performance.now() - stopping)}`);
		const fork = await lab.fork(template, "fork");

		await fact("fork-keeps-rule", "does a fork keep the network rule, before anyone sets it again?", async () => {
			const rule = await fork.network();
			const ways = waysOut({ example: "1.1.1.1", ssh: "1.1.1.1", mount: "1.1.1.1", mountPort: 443, vendorName: "x" }).filter(({ id }) => ["dns-udp", "http-ip", "https-ip"].includes(id));
			const out = (await probe(fork, ways.map(plain), timing.probeMs)).filter(({ outcome }) => outcome === "answered").map(({ id }) => id);
			const kept = deniesAll(rule) && out.length === 0;
			return { saw: kept ? "yes: it reads deny, and nothing got out" : `no: it reads ${JSON.stringify(rule)}${out.length > 0 ? `, and ${out.join(", ")} got out` : ""}`, needs: kept, data: { rule, out } };
		});
		await fact("fork-boots-from-disk", "does a fork of a stopped sandbox boot from its disk?", async () => {
			const boot = await bootOf(fork);
			const { stdout } = await fork.exec(`cat ${GUEST_DIR}/on-disk; test -e /dev/shm/in-memory && echo memory-kept; true`);
			const fresh = boot.bootId !== templateBoot.bootId && !stdout.includes("memory-kept") && stdout.includes("kept");
			return { saw: fresh ? `yes: another boot, ${boot.uptime} s old, with the disk's files and none of the memory's` : "no", needs: fresh, data: { templateBoot, boot, files: stdout.trim() } };
		});
		await fact("fork-settings", "which settings does a fork take from its template?", async () => {
			const [mine, its] = [fork.born, template.born];
			return { saw: `${mine.vcpuCount} vCPU, ${mine.memSizeMiB} MiB, a session of at most ${mine.maxTtlSeconds} s (the template's: ${its.maxTtlSeconds}), then ${mine.onTimeout} (the template's: ${its.onTimeout})`, data: { fork: mine, template: its } };
		});
		await fact("same-name", "is a second fork refused when its name is taken, so a name can stand for a request?", async () => ({
			saw: await came(template.call("a second fork of one name", () => template.sandbox.fork({ name: fork.name, labels: fork.sandbox.labels, wait: false }))),
		}));
		await fact("local-port", "does Archil's port reach a server that listens on 127.0.0.1 alone?", async () => {
			await startApp(fork);
			await untilAnswers(lab, await fork.open(APP_PORT));
			const local = await fork.open(LOCAL_PORT);
			const answer = await ask(local, "/health", { timeoutMs: 15_000 }).then(({ status }) => String(status), wordsOf);
			return { saw: answer === "200" ? "yes" : `no (${answer})` };
		});
		await fact("delete-with-fork", "does deleting a template with a live fork fail?", async () => {
			const answer = await came(template.call("the delete of a template with a fork", () => template.sandbox.delete()));
			return { saw: answer === "accepted" ? `no: it was deleted, and the fork is ${await fork.status()}` : `yes: ${answer}` };
		});

		const open = await lab.create("open", SMALL_BOX);
		await install(open);
		await fact("open-connection", "does a connection that was open before \"deny\" still work after it?", async () => {
			await open.launch(`cd ${GUEST_DIR} && rm -f go twice.log && exec node probe.js twice > twice.log 2>&1`);
			const wait = (what: string) => open.exec(`cd ${GUEST_DIR} && for i in $(seq 75); do grep -q '${what}' twice.log && break; sleep 0.2; done; cat twice.log`, { anyExit: true });
			await wait("progress");
			await open.deny();
			await open.exec(`touch ${GUEST_DIR}/go`);
			const line = (await wait("result")).stdout.split("\n").find((text) => text.startsWith('{"result"'));
			const { first, second } = (JSON.parse(line ?? "{}") as { result?: { first: string; second: string } }).result ?? { first: "nothing", second: "nothing" };
			if (!first.startsWith("HTTP")) return { saw: "not told", untold: `the connection gave ${first} before the rule` };
			return { saw: second.startsWith("HTTP") ? "yes: it answers on" : `no: ${second}`, data: { first, second } };
		});
		await fact("rule-when", "can the rule be changed only while the sandbox runs?", async () => {
			// Another rule than the one it has: to say the same again may be taken where a change is not.
			const read = (): Promise<LiveNetwork | string> => open.network().catch(wordsOf);
			await open.deny();
			let denied = true;
			const change = async (what: string) => {
				const asked: LiveNetwork = denied ? { egress: { default: "allow" } } : DENY;
				const answer = await came(open.call(`the rule's update while ${what}`, () => open.sandbox.updateNetwork(asked)));
				const after = await read();
				const changed = typeof after !== "string" && deniesAll(after) !== denied;
				if (changed) denied = !denied;
				return { saw: answer !== "accepted" ? `${answer}${changed ? ", and changed all the same" : ""}` : changed ? "changed" : "accepted, and not seen to change", asked, after, state: await open.status() };
			};
			const running = await change("running");
			await open.pause();
			const paused = await change("paused");
			await open.resume();
			await open.stop();
			const stopped = await change("stopped");
			return { saw: `running: ${running.saw}; paused: ${paused.saw}; stopped: ${stopped.saw}`, data: { running, paused, stopped } };
		});
		await fact("longest-time", "what is the longest running time Archil takes?", async () => {
			const tries: Record<string, string> = {};
			for (const hours of [24, 36, 37]) tries[`${hours} h`] = await came(fork.call("the time limit", () => fork.sandbox.setTimeout({ timeoutSeconds: hours * 3600 })));
			await fork.call("the time limit", () => fork.sandbox.setTimeout({ timeoutSeconds: lab.options.ttlSeconds }));
			return { saw: Object.entries(tries).map(([hours, answer]) => `${hours} ${answer}`).join("; "), data: tries };
		});
		await fork.remove().catch((error: unknown) => log(`the fork stays for clean-up: ${wordsOf(error)}`));

		// Two that Archil itself ends after its shortest time, a minute.
		const [paused, deleted] = await Promise.all([lab.create("ends-paused", SMALL_BOX, { network: DENY, onTimeout: "pause", ttlSeconds: 60 }), lab.create("ends-deleted", SMALL_BOX, { network: DENY, ttlSeconds: 60 })]);
		const from = performance.now();
		await fact("time-up-pause", "what happens when the time is up?", async () => {
			await install(paused);
			await startApp(paused);
			const boot = await bootOf(paused);
			const ended = await leaves(paused, 4 * MINUTE);
			const after = seconds(performance.now() - from);
			if (ended !== "paused") return { saw: `it is ${ended} after ${after}` };
			lab.running.delete(paused.name);
			await paused.resume();
			const alive = (await paused.exec("pgrep -f '[m]ade-up-app.js --port' > /dev/null && echo alive; true")).stdout.trim() === "alive";
			const same = (await bootOf(paused)).bootId === boot.bootId;
			return { saw: `it pauses after ${after}${same && alive ? ", and wakes with its programs running" : ", but its programs are gone"}`, data: { sameBoot: same, alive } };
		});
		await fact("time-up-delete", "and with onTimeout \"delete\"?", async () => ({ saw: `it is ${await leaves(deleted, 4 * MINUTE)} after ${seconds(performance.now() - from)}` }));

		const broken = facts.filter(({ needs }) => needs === false).map(({ id }) => id);
		const untold = facts.filter(({ untold: why }) => why !== undefined).map(({ id }) => id);
		return {
			status: broken.length > 0 ? "fail" : untold.length > 0 ? "unproven" : "pass",
			summary: `${broken.length > 0 ? `does not hold: ${broken.join(", ")}; ` : ""}${facts.length - untold.length} of ${facts.length} facts recorded${untold.length > 0 ? `, not ${untold.join(", ")}` : ""}`,
			data: { facts, lostHere: lab.lost },
		};

		/** The state it goes to when it stops running; "gone" once Archil has it no more. */
		async function leaves(box: Box, ms: number): Promise<string> {
			const end = performance.now() + ms;
			for (;;) {
				const state = await box.status().catch((error: unknown) => {
					if (statusOf(error) === 404) return "gone";
					throw error;
				});
				if (!["running", "pausing", "stopping", "deleting"].includes(state)) return state === "deleted" ? "gone" : state;
				if (performance.now() > end) throw new TimedOut(`it is still ${state} after ${seconds(ms)}`);
				await lab.pause(Math.max(timing.pollMs, Math.min(1_000, timing.probeMs)));
			}
		}
	},
};
