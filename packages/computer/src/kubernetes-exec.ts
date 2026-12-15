// The control process invokes kubectl. Neither its environment nor its configuration enters the pod.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import type { HostCall, MachineProcess } from "./host.js";

export async function execPod(args: string[], pod: string, argv: readonly string[], ctx: HostCall): Promise<MachineProcess> {
	ctx.signal?.throwIfAborted();
	const marker = "/tmp/computer-" + randomUUID();
	const command = [...args, "exec", "-i", pod, "--"];
	// exec preserves the shell's PID. Kill also checks the per-process marker in the
	// environment, so a PID recycled between calls is never signalled by number alone.
	const wrapper = 'umask 077; set -C; echo $$ > "$1" || exit 125; export COMPUTER_PROCESS="$1"; shift; exec "$@"';
	const child = spawn("kubectl", [...command, "sh", "-c", wrapper, "sh", marker, ...argv]);
	// Allow a full duplex transfer even when the receiver starts reading late.
	// Once the window fills, pipe applies backpressure to the child.
	const stdout = child.stdout.pipe(new PassThrough({ highWaterMark: 8 * 1024 * 1024 }));
	const stderr = child.stderr.pipe(new PassThrough({ highWaterMark: 1024 * 1024 }));
	child.stdin.on("error", () => {});
	const finished = new Promise<number>((resolve) => {
		child.once("error", () => resolve(125));
		child.once("close", (code) => resolve(code ?? 137));
	});
	await new Promise<void>((resolve, reject) => {
		child.once("spawn", resolve);
		child.once("error", reject);
	});
	let killing: Promise<void> | undefined;
	const kill = async () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const stop =
			'pid=$(cat "$1") || exit; case "$pid" in ""|*[!0-9]*) exit 1;; esac; grep -Fzxq "COMPUTER_PROCESS=$1" "/proc/$pid/environ" && kill -KILL "$pid"';
		await new Promise<void>((done) => {
			const control = spawn("kubectl", [...args, "exec", pod, "--", "sh", "-c", stop, "sh", marker], { stdio: "ignore", timeout: 5000 });
			control.once("error", () => done());
			control.once("close", () => done());
		});
		child.kill();
	};
	return {
		stdout,
		stderr,
		write: (bytes) =>
			new Promise<void>((resolve, reject) => {
				child.stdin.write(bytes, (error) => (error ? reject(error) : resolve()));
			}),
		end: async () => {
			child.stdin.end();
		},
		wait: () => finished,
		kill: () => (killing ??= kill()),
	};
}
