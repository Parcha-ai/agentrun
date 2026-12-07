// A SandboxPlease API that runs each exec's command on this machine, in the API's shapes: POST .../exec runs `cmd` under
// sh, to its end ({ exit_code, stdout, stderr }) or streamed as NDJSON lines ({ type, data }, then { type: "exit" }),
// each stream decoded as the API does, a U+FEFF that starts it dropped. A `sudo` on PATH that runs its command as it is
// stands in for the sandbox user's passwordless sudo.
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** fetch for SandboxPlease's exec calls; close() removes the sudo stand-in. */
export function localExec() {
	const bin = mkdtempSync(join(tmpdir(), "fake-sandboxplease-"));
	writeFileSync(join(bin, "sudo"), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n');
	chmodSync(join(bin, "sudo"), 0o755);
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
	const run = (cmd, signal) => {
		const child = spawn("sh", ["-c", cmd], { env, stdio: ["ignore", "pipe", "pipe"] });
		signal?.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
		return child;
	};
	const fetch = async (url, init) => {
		const { pathname } = new URL(url);
		if (init.method !== "POST" || !pathname.endsWith("/exec")) return new Response(JSON.stringify({ error: { code: "not_found", message: "no such route" } }), { status: 404 });
		const { cmd, stream } = JSON.parse(init.body);
		const child = run(cmd, init.signal);
		if (!stream) {
			const out = [];
			const err = [];
			child.stdout.on("data", (bytes) => out.push(bytes));
			child.stderr.on("data", (bytes) => err.push(bytes));
			const code = await new Promise((done) => child.on("close", (exit) => done(exit ?? -1)));
			return new Response(JSON.stringify({ exit_code: code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }), { status: 200 });
		}
		const body = new ReadableStream({
			start(controller) {
				let ended = false;
				const line = (json) => ended || controller.enqueue(new TextEncoder().encode(`${JSON.stringify(json)}\n`));
				const close = () => ended || ((ended = true), controller.close());
				init.signal?.addEventListener("abort", () => ended || ((ended = true), controller.error(init.signal.reason)), { once: true });
				let open = 2;
				for (const type of ["stdout", "stderr"]) {
					const decoder = new TextDecoder();
					child[type].on("data", (bytes) => {
						const data = decoder.decode(bytes, { stream: true });
						if (data) line({ type, data });
					});
					child[type].on("end", () => {
						const data = decoder.decode();
						if (data) line({ type, data });
						if (--open === 0) child.exitCode === null ? child.on("exit", (code) => (line({ type: "exit", exit_code: code ?? -1 }), close())) : (line({ type: "exit", exit_code: child.exitCode }), close());
					});
				}
			},
			cancel: () => child.kill("SIGKILL"),
		});
		return new Response(body, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
	};
	return { fetch, close: () => rmSync(bin, { recursive: true, force: true }) };
}
