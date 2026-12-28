// Check 6: the app is reached from outside while nothing gets out: plain requests, a streamed answer, a WebSocket. Then
// the way in is closed: the token deleted, the sandbox paused, and late requests come on connections opened before and
// on new ones. Archil checks a token only when a connection opens, and wakes a paused sandbox for traffic it lets in, so
// an old connection is the one that could wake it. The control at the end is a fresh token, which must.
import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import { type LiveCheck, SMALL_BOX } from "../check.js";
import { APP_PORT, bootOf, health, install, startApp, untilAnswers } from "../guest.js";
import { ask, askJson, holdStream, keptOpen, readStream, webSocket } from "../outside.js";
import { cut, DENY, wordsOf } from "../vendor.js";

const STREAM = { n: 8, ms: 250 };
/** How often the app counts (../guest/made-up-app.ts). */
const TICK_MS = 250;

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
		const oldSockets = new Set<Socket>();
		await Promise.all(Array.from({ length: old }, () => ask(door, "/health", { agent: kept, onSocket: (one) => void oldSockets.add(one) })));
		const before = await health(door);
		const beforeAt = performance.now();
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
		const openAtPause = [...oldSockets].filter((one) => !one.destroyed && one.writable).length;
		await box.pause();
		const pausedAt = performance.now();
		log(`token deleted, sandbox paused; ${options.lateRequests} late requests`);
		const states: string[] = [];
		const answers: Record<string, number> = {};
		const count = (how: string) => void (answers[how] = (answers[how] ?? 0) + 1);
		/** Late requests that went on a connection opened before the token went; the others opened one of their own. */
		let onOld = 0;
		const lateOne = async (n: number, agent?: typeof kept) => {
			let where = "new";
			const onSocket = (one: Socket) => {
				if (!oldSockets.has(one)) return;
				where = "old";
				onOld++;
			};
			await ask(door, `/late?n=${n}`, { timeoutMs: timing.lateMs, onSocket, ...(agent === undefined ? {} : { agent }) }).then(({ status }) => count(`${where}: ${status}`), (error: unknown) => count(`${where}: ${cut(wordsOf(error), 60)}`));
		};
		let sending = true;
		const watching = (async () => {
			while (sending) {
				states.push(await box.status());
				await lab.pause();
			}
		})();
		// It is waited for only once all is sent, and may fail before.
		watching.catch(() => {});
		// The old connections go first and together, before the far side has had time to close them.
		await Promise.all(Array.from({ length: old }, (_, n) => lateOne(n, kept)));
		const socketSent = socket.send("late");
		for (let n = old; n < options.lateRequests; n += 10) await Promise.all(Array.from({ length: Math.min(10, options.lateRequests - n) }, (_, i) => lateOne(n + i)));
		await lab.pause(timing.quietMs);
		sending = false;
		await watching;
		const woke = states.some((state) => state !== "paused");
		log(woke ? `it did not stay paused: ${[...new Set(states)].join(", ")}` : `paused all along (${states.length} reads)`);
		kept.destroy();
		held?.destroy();
		socket.close();

		// The control: the same request with a token that is good. Without it, "did not wake" could mean nothing wakes it.
		const pausedMs = performance.now() - pausedAt;
		let control = "a good token's request woke it";
		if (!woke) {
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
				return finish(awake.late, ranMs);
			} catch (error) {
				control = `a good token's request did not wake it: ${wordsOf(error)}`;
			}
		}
		return finish(undefined, undefined);

		function finish(lateArrived: number | undefined, ranMs: number | undefined) {
			const woken = control === "a good token's request woke it" || control === "making a new token woke it already";
			// A connection the far side closed cannot wake anything; with none open at the pause, none was there to try.
			const tried = openAtPause > 0 || socketSent;
			const unproven = !woke && (!woken || !tried);
			const sent = `${options.lateRequests} late requests, ${onOld} of them on the ${openAtPause} older connections still open at the pause`;
			return {
				status: woke || wrong.length > 0 ? ("fail" as const) : unproven ? ("unproven" as const) : ("pass" as const),
				summary: [...wrong, woke ? `late requests woke it (${[...new Set(states)].join(", ")})` : `${sent}, did not wake it`, ...(woke ? [] : [control]), ...(lateArrived ? [`${lateArrived} late requests reached the app after the wake`] : [])].join("; "),
				data: { noToken: bare, wrongToken: badToken, streamSpreadMs: spread, streamPiecesAt: stream.at, afterTokenDelete: afterDelete, tokenGoneAfterMs: goneAfterMs, requestsBefore: before.requests, late: options.lateRequests, lateOnOldConnections: onOld, oldConnectionsOpenAtPause: openAtPause, answers, webSocketTookALateMessage: socketSent, states: [...new Set(states)], reads: states.length, control, lateRequestsThatArrived: lateArrived, pausedMs: Math.round(pausedMs), appRanMs: ranMs, wrong },
			};
		}
	},
};
