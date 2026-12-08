import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DockerProvider } from "../../dist/docker.js";
import { newRequest } from "./request.mjs";

/** A non-root uid that does not own the daemon's copy, which this process owns. */
export const DAEMON_USER = process.getuid() === 1000 ? "2000" : "1000";

export function daemonModeFixture() {
	const arch = execFileSync("docker", ["version", "--format", "{{.Server.Arch}}"], { encoding: "utf8" }).trim();
	const built = fileURLToPath(new URL(`../../dist/computerd-linux-${arch}`, import.meta.url));
	assert.ok(existsSync(built), `no daemon for Docker's arch at ${built}: run npm run build:daemon`);
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "computer-daemon-mode-")));
	try {
		const installed = join(dir, "computerd");
		// What `umask 077; npm i` leaves: the package's 0755 file, less the umask's bits.
		copyFileSync(built, installed);
		chmodSync(installed, 0o755 & ~0o077);
		assert.equal(statSync(installed).mode & 0o7777, 0o700);
		const cache = join(dir, "cache");
		const provider = new DockerProvider({ env: process.env, daemonPath: installed, daemonCache: cache });
		return { dir, installed, cache, provider };
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

export async function createDaemonModeComputer(provider) {
	const created = await provider.create({ image: "debian:bookworm-slim", lifetimeMs: 10 * 60_000, network: "none", user: DAEMON_USER, labels: { "agentrun.test": "daemon-mode" } }, newRequest("daemon-mode"));
	assert.equal(created.ok, true, JSON.stringify(created));
	return created.value;
}
