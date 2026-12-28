// Check 6: the app is reached from outside while nothing gets out: plain requests, a streamed answer, a WebSocket. Then
// the way in is closed: the token deleted, the sandbox paused, and late requests come on connections opened before and
// on new ones. Archil checks a token only when a connection opens, and wakes a paused sandbox for traffic it lets in, so
// an old connection is the one that could wake it: each is watched to its end, and requests go on them after the
// token's delete, while the pause is under way, and once it is done. The control at the end is a fresh token, which must
// wake it.
import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import { type LiveCheck, percentile, seconds, SMALL_BOX } from "../check.js";
import { APP_PORT, bootOf, health, install, startApp, untilAnswers } from "../guest.js";
import { TimedOut } from "../lab.js";
import { ask, askJson, Connections, holdStream, keptOpen, NO_ANSWER, readStream, webSocket } from "../outside.js";
import { codeOf, cut, DENY, wordsOf } from "../vendor.js";

const STREAM = { n: 8, ms: 250 };
/** How often the app counts (../guest/made-up-app.ts). */
const TICK_MS = 250;
/** Requests on older connections after the token's delete, the sandbox still running. */
const AFTER_DELETE = 5;

/** When an older connection may have been closed, in the order these come. */
const PHASES = ["before the token's delete", "after the token's delete", "while pausing", "once paused"] as const;
type Phase = (typeof PHASES)[number];
interface Sent {
	/** Requests of this phase, and those that went on a connection opened before the token's delete. */
	sent: number;
	onOlder: number;
	/** The answers and failures, by the kind of connection. */
	answers: Record<string, number>;
	olderAnswered: number;
}

export const appPortCheck: LiveCheck = {
	id: "app-port",
	n: 6,
	title: "App port",
	mark: "requests, streams and WebSockets work with outbound traffic denied; with the token deleted and the sandbox paused, 100 late requests on old and new connections do not wake it",
	plan: (o) => ({ makes: "one denied sandbox, paused and sent late requests, then woken", sandboxes: 1, peak: 1, size: SMALL_BOX, diskGb: 1, minutes: 5, limitMinutes: 25, counts: { now: o.lateRequests, full: 100 } }),
	async run({ lab, options, log }) {
		const { timing } = lab.options;
		const box = await lab.create("app", SMALL_BOX, { network: DENY });
		await install(box);
		await startApp(box);
		const door = await box.open(APP_PORT);
		const first = await untilAnswers(lab, door);
		const boot = await bootOf(box);
		const wrong: string[] = [];
		const need = (right: boolean, what: string) => void (right || wrong.push(what));

		const bare = (await ask({ base: door.base }, "/health")).status;
		need(bare === 401 || bare === 403, `a request with no token answered ${bare}`);
		const badToken = (await ask({ base: door.base, token: `${door.token.slice(0, -4)}0000` }, "/health")).status;
		need(badToken === 401 || badToken === 403, `a request with a wrong token answered ${badToken}`);
		const body = Buffer.alloc(200_000, "live ");
		const echo = await askJson<{ method: string; bytes: number; sha256: string; header: string }>(door, "/echo", { method: "POST", body, headers: { "x-live": "yes" } });
		need(echo.method === "POST" && echo.bytes === body.length && echo.sha256 === createHash("sha256").update(body).digest("hex") && echo.header === "yes", `a POST arrived as ${JSON.stringify(echo)}`);
		const stream = await readStream(door, `/stream?n=${STREAM.n}&ms=${STREAM.ms}`);
		const spread = stream.at.at(-1) ?? 0;
		need((stream.text.match(/data: /g) ?? []).length === STREAM.n, "the streamed answer is not whole");
		need(spread >= ((STREAM.n - 1) * STREAM.ms) / 2, `the streamed answer came at once (${spread} ms from first piece to last)`);
		const socket = await webSocket(door, "/ws");
		need((await socket.say("one")) === "echo one" && (await socket.say("é 漢 ".repeat(100))) === `echo ${"é 漢 ".repeat(100)}`, "the WebSocket's answers are not what was said");
		log(wrong.length === 0 ? "requests, a stream and a WebSocket work" : wrong.join("; "));

		// Half the late requests go on connections open since before the token went, half on new ones.
		const old = Math.floor(options.lateRequests / 2);
		const kept = keptOpen(door, old);
		const held = await holdStream(door, "/stream?n=100000&ms=250", timing.lateMs).catch((error: unknown) => void wrong.push(wordsOf(error)));
		const older = new Connections();
		const streaming = new Connections();
		streaming.add(socket.socket);
		if (held !== undefined) streaming.add(held.socket);
		await Promise.all(Array.from({ length: old }, () => ask(door, "/health", { agent: kept, onSocket: (one) => older.add(one) })));
		const sent = new Map<Phase, Sent>();
		const send = async (phase: Phase, path: string, agent?: typeof kept) => {
			const so = sent.get(phase) ?? { sent: 0, onOlder: 0, answers: {}, olderAnswered: 0 };
			sent.set(phase, so);
			so.sent++;
			let where = "new";
			const count = (how: string) => void (so.answers[`${where}: ${how}`] = (so.answers[`${where}: ${how}`] ?? 0) + 1);
			let on: Socket | undefined;
			const onSocket = (one: Socket) => {
				if (!older.has(one)) return;
				on = one;
				where = "older";
				so.onOlder++;
			};
			await ask(door, path, { timeoutMs: timing.lateMs, onSocket, ...(agent === undefined ? {} : { agent }) }).then(({ status }) => {
				count(String(status));
				if (where === "older" && status === 200) so.olderAnswered++;
			}, (error: unknown) => {
				if (on !== undefined && codeOf(error) === NO_ANSWER) older.giveUp(on);
				count(codeOf(error) ?? cut(wordsOf(error), 80));
			});
		};
		const before = await health(door);
		const beforeAt = performance.now();
		const deleteAt = performance.now();
		await box.shut(door);
		// How long a deleted token still opens a connection: a caller that pauses sooner leaves that door open.
		const shutAt = performance.now();
		let afterDelete = (await ask(door, "/health")).status;
		while (afterDelete === 200 && performance.now() - shutAt < timing.quietMs) {
			await lab.pause();
			afterDelete = (await ask(door, "/health")).status;
		}
		const goneAfterMs = Math.round(performance.now() - shutAt);
		need(afterDelete === 401 || afterDelete === 403, `a request with the deleted token answered ${afterDelete}`);
		// While it still runs: does the delete reach a connection that is open already? A moment first, for Archil to close them.
		await lab.pause(timing.probeMs / 2);
		await Promise.all(Array.from({ length: Math.min(AFTER_DELETE, old) }, () => send("after the token's delete", "/health", kept)));
		const talked = await socket.say("after the delete", timing.lateMs).then((back) => back === "echo after the delete", () => false);
		await lab.pause(timing.probeMs / 2);

		const pauseAt = performance.now();
		let pausing = true;
		const midway: Promise<void>[] = [];
		// One after the other for as long as the pause takes, and at most half of them: the rest are for the paused sandbox.
		const during = (async () => {
			for (let n = 0; pausing && n < Math.ceil(old / 2); n++) {
				midway.push(send("while pausing", `/late?n=${n}`, kept));
				await lab.pause(timing.pollMs / 5);
			}
		})();
		during.catch(() => {});
		let woke: Phase | undefined;
		await box.pause(timing.quietMs).catch((error: unknown) => {
			// Archil took the pause, and yet it runs: a request on its way in woke it, or kept it up.
			if (!(error instanceof TimedOut) || box.sandbox.status !== "running") throw error;
			woke = "while pausing";
		}).finally(() => (pausing = false));
		const pausedAt = performance.now();
		const states: string[] = [];
		let watched = true;
		const watching = (async () => {
			while (watched) {
				states.push(await box.status());
				await lab.pause();
			}
		})();
		// It is waited for only once all is sent, and may fail before.
		watching.catch(() => {});
		await during;
		await Promise.all(midway);
		// A moment before the next ones, so that a wake is laid to the requests that caused it.
		await lab.pause(timing.pollMs * 4);
		if (states.some((state) => state !== "paused")) woke ??= "while pausing";
		const openWhenPaused = older.ends().filter((end) => end === undefined).length;
		let webSocketTook = false;
		if (woke === undefined) {
			log(`token deleted, sandbox paused; ${options.lateRequests} late requests`);
			// The older connections go first and together: the longer they wait, the more of them the far side has closed.
			await Promise.all(Array.from({ length: old }, (_, n) => send("once paused", `/late?n=${n}`, kept)));
			webSocketTook = socket.send("late");
			for (let n = old; n < options.lateRequests; n += 10) await Promise.all(Array.from({ length: Math.min(10, options.lateRequests - n) }, (_, i) => send("once paused", `/late?n=${n + i}`)));
			await lab.pause(timing.quietMs);
		}
		watched = false;
		await watching;
		if (states.some((state) => state !== "paused")) woke ??= "once paused";
		log(woke !== undefined ? `it did not stay paused: ${[...new Set(states)].join(", ")}` : `paused all along (${states.length} reads)`);
		// When each older connection ended, before this side closes what is left.
		const phaseOf = (at: number): Phase => (at < deleteAt ? PHASES[0] : at < pauseAt ? PHASES[1] : at < pausedAt ? PHASES[2] : PHASES[3]);
		const fates = [older, streaming].map((some) => {
			const fate: Record<string, number> = {};
			for (const end of some.ends()) {
				const words = end === undefined ? "still open" : `${end.by === "there" ? "closed from there" : "given up here"} ${phaseOf(end.at)}`;
				fate[words] = (fate[words] ?? 0) + 1;
			}
			return fate;
		});
		const closed = older.ends().filter((end) => end?.by === "there").map((end) => end?.at as number);
		kept.destroy();
		held?.destroy();
		socket.close();

		// The control: the same request with a token that is good. Without it, "did not wake" could mean nothing wakes it.
		const pausedMs = performance.now() - pausedAt;
		let control = "a good token's request woke it";
		if (woke === undefined) {
			const fresh = await box.open(APP_PORT);
			const stillPaused = (await box.status()) === "paused";
			lab.take(box.name);
			try {
				const awake = await untilAnswers(lab, fresh);
				await box.renew();
				if (!stillPaused) control = "making a new token woke it already";
				need(awake.secret === first.secret, "the app that answered after the wake is another process");
				need((await bootOf(box)).bootId === boot.bootId, "the machine that woke booted again");
				// The app counts its ticks by what it ran, whatever its clock says: more of them than its time awake is a wake.
				const ranMs = (awake.ticks - before.ticks) * TICK_MS;
				need(ranMs <= performance.now() - beforeAt - pausedMs + 5_000, `the app ran ${Math.round(ranMs / 1000)} s of a time it should have slept through`);
				return finish(awake.late - (sent.get("while pausing")?.answers["older: 200"] ?? 0), ranMs);
			} catch (error) {
				control = `a good token's request did not wake it: ${wordsOf(error)}`;
			}
		}
		return finish(undefined, undefined);

		function finish(lateArrived: number | undefined, ranMs: number | undefined) {
			const woken = control === "a good token's request woke it" || control === "making a new token woke it already";
			const [gone, midPause, late] = PHASES.slice(1).map((phase) => sent.get(phase) ?? { sent: 0, onOlder: 0, answers: {}, olderAnswered: 0 }) as [Sent, Sent, Sent];
			// A connection the far side closed cannot wake anything. When none was tried and none was closed from there, nothing
			// is known of them.
			const unproven = woke === undefined && (!woken || (midPause.onOlder + late.onOlder === 0 && closed.length === 0));
			const onOlder = ({ sent: all, onOlder: some }: Sent) => `${all} ${all === 1 ? "request" : "requests"}, ${some} on older connections`;
			const when = PHASES.flatMap((phase) => {
				const at = closed.filter((one) => phaseOf(one) === phase);
				const since = phase === "while pausing" || phase === "once paused" ? pauseAt : deleteAt;
				return at.length === 0 ? [] : [`${at.length} ${phase}${phase === PHASES[0] ? "" : ` (${seconds(percentile(at, 50) - since)} after ${since === pauseAt ? "the pause was asked for" : "it"})`}`];
			});
			const fate = `of ${older.size} older connections Archil closed ${closed.length === 0 ? "none" : when.join(", ")}`;
			return {
				status: woke !== undefined || wrong.length > 0 ? ("fail" as const) : unproven ? ("unproven" as const) : ("pass" as const),
				summary: [
					...wrong,
					gone.onOlder === 0 ? "with the token deleted, no older connection was left to ask on" : `with the token deleted, ${gone.olderAnswered} of ${gone.onOlder} requests on older connections were still answered`,
					fate,
					woke !== undefined ? `requests ${woke} woke it (${[...new Set(states)].join(", ")})` : `while pausing ${onOlder(midPause)}, and once paused ${onOlder(late)}, did not wake it`,
					...(woke !== undefined ? [] : [control]),
					...(lateArrived ? [`${lateArrived} of those requests reached the app after the wake`] : []),
				].join("; "),
				data: { noToken: bare, wrongToken: badToken, streamSpreadMs: spread, streamPiecesAt: stream.at, afterTokenDelete: afterDelete, tokenGoneAfterMs: goneAfterMs, requestsBefore: before.requests, late: options.lateRequests, requests: Object.fromEntries(sent), olderConnections: { opened: older.size, openWhenPaused, fate: fates[0], closedMsAfterDelete: closed.map((at) => Math.round(at - deleteAt)), pauseAskedMsAfterDelete: Math.round(pauseAt - deleteAt), pausedMsAfterDelete: Math.round(pausedAt - deleteAt) }, streamAndWebSocket: fates[1], webSocketAnsweredAfterDelete: talked, webSocketTookALateMessage: webSocketTook, states: [...new Set(states)], reads: states.length, control, lateRequestsThatArrived: lateArrived, pausedMs: Math.round(pausedMs), appRanMs: ranMs, wrong },
			};
		}
	},
};
