// A MachineHost with exec alone, for the exec pre-check's tests (exec-stream.test.mjs): every exec is a real process on
// this machine, on pipes, so the pre-check's sh, printf, cat, sleep and kill -0 run as they would in a vendor's box. The
// machine id is ignored. Options break exec the ways a vendor's can, each as one flag, so a test shows the pre-check
// catches it and says what is wrong:
//  - tty: stdout's \n comes back as \r\n, as a terminal's output does;
//  - decodePieces: each piece of stdout is decoded as UTF-8 text on its own and encoded again, so a character split
//    across two pieces comes back as U+FFFD (a vendor SDK's onStdout(string) without a streaming decoder);
//  - bufferOutput: stdout and stderr come only once the process has exited;
//  - holdStdin: writes are kept until end(), then given all at once;
//  - mergeStderr: stderr comes back on stdout;
//  - commandTimeoutMs: the process is killed once this many ms pass (a vendor's command timeout);
//  - exitCode: wait() answers this, whatever the process exited with;
//  - killDetaches: kill() lets go of the streams and leaves the process running;
//  - closeStdoutEarly: stdout ends after its first chunk, while the process still runs;
//  - slowWriteMs: each write() answers this many ms late.
//  - stdinWaitsOnStdout: once 64 KiB of stdout sits unread, write() never answers again, read or not (a stdin window
//    that a stalled reader deadlocks).
//  - stdinWaitsForReader: while 64 KiB of stdout sits unread, write() waits, and goes on once the reader drains it (a
//    stdin window with backpressure, as it should be).
import { spawn } from "node:child_process";

/**
 * A stream fed by a process, read as an async iterable until it ends; `unread` is the bytes not yet taken from it, and
 * taken() answers once the reader takes the next piece, or the stream ends.
 */
function feed() {
	const queue = [];
	let ended = false;
	let wake;
	let unread = 0;
	const took = [];
	const tookOne = () => {
		for (const done of took.splice(0)) done();
	};
	return {
		get unread() {
			return unread;
		},
		taken: () => (ended ? Promise.resolve() : new Promise((done) => took.push(done))),
		push(bytes) {
			if (ended) return;
			queue.push(bytes);
			unread += bytes.byteLength;
			wake?.();
		},
		end() {
			ended = true;
			wake?.();
			tookOne();
		},
		iterable: {
			async *[Symbol.asyncIterator]() {
				for (;;) {
					if (queue.length > 0) {
						const bytes = queue.shift();
						unread -= bytes.byteLength;
						tookOne();
						yield bytes;
					}
					else if (ended) return;
					else await new Promise((done) => (wake = done));
				}
			},
		},
	};
}

export function fakeExecHost(options = {}) {
	const { tty = false, decodePieces = false, bufferOutput = false, holdStdin = false, mergeStderr = false, commandTimeoutMs, exitCode, killDetaches = false, closeStdoutEarly = false, slowWriteMs = 0, stdinWaitsOnStdout = false, stdinWaitsForReader = false } = options;
	const children = new Set();
	const host = {
		descriptor: { id: "fake-exec" },
		calls: [],
		async exec(id, argv, ctx) {
			host.calls.push({ id, argv, ctx });
			const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
			children.add(child);
			// A write or end after the command exited is a closed pipe: the write's own callback says so.
			child.stdin.on("error", () => {});
			const out = feed();
			const err = feed();
			const held = { out: [], err: [] };
			const toOut = (chunk) => {
				const text = decodePieces ? new TextDecoder().decode(chunk) : undefined;
				const bytes = tty ? new Uint8Array(Buffer.from(chunk.toString("latin1").replaceAll("\n", "\r\n"), "latin1")) : text !== undefined ? new Uint8Array(Buffer.from(text, "utf8")) : new Uint8Array(chunk);
				if (bufferOutput) held.out.push(bytes);
				else out.push(bytes);
				if (closeStdoutEarly) out.end();
			};
			const toErr = (chunk) => {
				if (mergeStderr) return toOut(chunk);
				if (bufferOutput) held.err.push(new Uint8Array(chunk));
				else err.push(new Uint8Array(chunk));
			};
			child.stdout.on("data", toOut);
			child.stderr.on("data", toErr);
			const gone = new Promise((done) => child.once("exit", done));
			const timer = commandTimeoutMs === undefined ? undefined : setTimeout(() => child.kill("SIGKILL"), commandTimeoutMs);
			const exited = new Promise((done) => {
				child.on("error", () => done(127));
				child.on("close", (code, signal) => {
					clearTimeout(timer);
					children.delete(child);
					for (const bytes of held.out) out.push(bytes);
					for (const bytes of held.err) err.push(bytes);
					out.end();
					err.end();
					done(exitCode ?? (code ?? (signal ? 137 : -1)));
				});
			});
			await new Promise((started, failed) => {
				child.once("spawn", started);
				child.once("error", failed);
			});
			const pending = [];
			let stalled = false;
			return {
				stdout: out.iterable,
				stderr: err.iterable,
				async write(bytes) {
					stalled ||= stdinWaitsOnStdout && out.unread >= 64 * 1024;
					if (stalled) return new Promise(() => {});
					while (stdinWaitsForReader && out.unread >= 64 * 1024 && children.has(child)) await Promise.race([out.taken(), exited]);
					if (slowWriteMs > 0) await new Promise((done) => setTimeout(done, slowWriteMs));
					if (holdStdin) pending.push(Buffer.from(bytes));
					else await new Promise((done, fail) => child.stdin.write(Buffer.from(bytes), (error) => (error ? fail(error) : done())));
				},
				async end() {
					if (pending.length > 0) child.stdin.write(Buffer.concat(pending.splice(0)));
					child.stdin.end();
				},
				wait: () => exited,
				async kill() {
					// A host's kill() answers once the process has ended.
					if (!killDetaches) {
						child.kill("SIGKILL");
						await gone;
					}
					out.end();
					err.end();
				},
			};
		},
		/** Ends every process still running: a test's cleanup. */
		stopAll() {
			for (const child of children) child.kill("SIGKILL");
		},
	};
	return host;
}
