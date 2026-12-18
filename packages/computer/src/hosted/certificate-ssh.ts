// OpenSSH user certificates need the certificate algorithm for the public key and the underlying
// algorithm for the signature. ssh2 1.17 uses one for both. Use OpenSSH's native certificate support
// over the provider's authenticated stream. Neither child receives the provider key or inherits the
// server environment. The private socket directory also contains the one connection's key material.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ssh2Channel, Ssh2ConnectConfig, Ssh2Module } from "./ssh-exec.js";

const PROXY = `ProxyCommand="$NODE" -e 'const s=require("node:net").connect("stream");s.pipe(process.stdout);process.stdin.pipe(s);s.on("close",()=>process.exit())'`;
const BASE = ["-F", "/dev/null", "-T", "-S", "control", "-o", "BatchMode=yes", "-o", "IdentityAgent=none"];
const TARGET = "tl-user@sandbox";
// Commands may contain environment assignments. Send them on stdin, never in the local process list.
// The remote shell writes one byte before reading the encoded command. Until then there is
// no command to run, so an open failure is safe to retry even if the master disappeared.
const COMMAND = 'printf . || exit 1; IFS= read -r line || exit 1; exec sh -c "exec $(printf %s "$line" | base64 -d)"';

class CertificateClient extends EventEmitter {
	#directory?: string;
	#server?: Server;
	#bridge?: Socket;
	#master?: ChildProcessWithoutNullStreams;
	#closed = false;
	#ready = false;

	#spawn(args: string[]) {
		return spawn("ssh", [...BASE, ...args], { cwd: this.#directory, env: { PATH: "/usr/bin:/bin", NODE: process.execPath, LANG: "C" } });
	}

	connect(config: Ssh2ConnectConfig) {
		const { certificate, privateKey, hostVerifier, sock } = config;
		if (!certificate || !privateKey || !hostVerifier?.(Buffer.from(certificate.host.split(" ")[1]!, "base64"))) {
			throw new Error("SSH host key verification failed");
		}
		// The tunnel destroys the stream with an error when its WebSocket fails. Unheard, that error would
		// crash the server, so it closes this connection like any other failure.
		sock.on("error", () => this.#ready ? this.end() : this.#fail("could not connect the SSH stream"));
		const directory = mkdtempSync(join(tmpdir(), "tl-"));
		this.#directory = directory;
		const save = (file: string, text: string) => writeFileSync(join(directory, file), text.trim() + "\n", { mode: 0o600, flag: "wx" });
		try {
			save("identity", privateKey);
			save("signed.pub", certificate.line);
			save("hosts", "sandbox " + certificate.host);
			const server = createServer((bridge) => {
				if (this.#closed || this.#bridge) return bridge.destroy();
				this.#bridge = bridge;
				server.close();
				bridge.on("error", () => sock.destroy());
				bridge.on("close", () => sock.destroy());
				sock.on("close", () => bridge.destroy());
				sock.pipe(bridge).pipe(sock);
			});
			this.#server = server;
			server.once("error", () => this.#fail("could not connect the SSH stream"));
			server.listen(join(directory, "stream"), () => {
				if (this.#closed) return server.close();
				const master = this.#spawn(["-M", "-N", "-i", "identity", "-o", "CertificateFile=signed.pub",
					"-o", "IdentitiesOnly=yes", "-o", "UserKnownHostsFile=hosts", "-o", "GlobalKnownHostsFile=/dev/null",
					"-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", PROXY,
					"-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "-o", "PermitLocalCommand=yes",
					"-o", "LocalCommand=echo ready", TARGET]);
				this.#master = master;
				let denied = false;
				master.stderr.on("data", (line: Buffer) => { if (line.includes("Permission denied")) denied = true; });
				master.on("error", () => this.#fail("Tensorlake requires the OpenSSH client"));
				master.once("close", () => {
					if (this.#ready || this.#closed) this.end();
					else this.#fail(denied ? "SSH certificate refused" : "SSH handshake or host key verification failed", denied);
				});
				master.stdout.once("data", () => {
					if (this.#closed) return;
					this.#ready = true;
					for (const file of ["identity", "signed.pub", "hosts"]) rmSync(join(directory, file), { force: true });
					this.emit("ready");
				});
			});
		} catch (error) {
			this.end();
			throw error;
		}
	}

	#fail(message: string, denied = false) {
		if (this.#closed) return;
		this.emit("error", Object.assign(new Error(message), { level: denied ? "client-authentication" : "client-socket" }));
		this.end();
	}

	exec(command: string, callback: (error: Error | undefined, channel: Ssh2Channel) => void) {
		if (!this.#ready || this.#closed) throw new Error("SSH connection is closed");
		// Only the authenticated master may open a channel. Never dial the host separately.
		const child = this.#spawn(["-o", "ProxyCommand=false", TARGET, COMMAND]);
		child.stdin.on("error", () => {});
		let opened = false;
		let killing = false;
		const channel = Object.assign(new EventEmitter(), {
			stderr: child.stderr,
			pipe: (destination: NodeJS.WritableStream) => child.stdout.pipe(destination),
			resume: () => child.stdout.resume(),
			write: (bytes: Uint8Array, done?: (error?: Error | null) => void) => child.stdin.write(bytes, done),
			eof: () => child.stdin.end(),
			killing: () => { killing = true; },
			close: () => child.kill(),
		});
		// Spawning the local client says nothing about the master's ability to open a session.
		// Pause after the acknowledgement until the caller pipes the command's stdout.
		child.stdout.once("data", (ready: Buffer) => {
			child.stdout.pause();
			if (ready.length !== 1 || ready[0] !== 0x2e) return child.kill();
			opened = true;
			callback(undefined, channel);
			// A caller whose open expired closes the channel in the callback.
			if (!child.killed) child.stdin.write(Buffer.from(command).toString("base64") + "\n");
		});
		child.on("error", () => {
			// A failed spawn also emits close. Report an open failure there exactly once.
			if (opened) channel.emit("error", new Error("SSH command failed"));
		});
		child.on("close", (code) => {
			if (!opened) return callback(new Error("could not open the SSH command"), channel);
			// OpenSSH reports a signal as 255. A program may exit 255 itself, so only translate it on kill.
			channel.emit("exit", killing && code === 255 ? null : code);
			channel.emit("close");
		});
	}

	end() {
		if (this.#closed) return;
		this.#closed = true;
		this.#server?.close();
		this.#bridge?.destroy();
		this.#master?.kill();
		if (this.#directory) removeDirectory(this.#directory);
		this.emit("close");
	}

	destroy() {
		this.end();
		this.#master?.kill("SIGKILL");
	}
}

// The master, signalled just before, unlinks its control socket as it exits. A recursive rmSync that finds an entry gone
// partway through its walk returns without an error and leaves the directory (Node 24), so each entry is removed on its
// own first, an entry already gone counting as removed, and then the directory, empty by then. A directory already gone
// (removed while the connection was open) counts as removed, as it did under `force`.
function removeDirectory(directory: string): void {
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	for (const name of names) rmSync(join(directory, name), { recursive: true, force: true });
	rmSync(directory, { recursive: true, force: true });
}

export const certificateSsh: Ssh2Module = { Client: CertificateClient };
