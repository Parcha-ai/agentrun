// The dev box image's services started as a hosted Codex session starts them (serve codex-attach.ts devServices): one
// process of their own, process.start with orphans "keep", beside the exec-server and outside it. On real Docker with
// the dev image (AGENTRUN_COMPUTER_LIVE_DOCKER=1 and AGENTRUN_BOX_DEV_IMAGE naming a built one) as its tool user:
// PostgreSQL and Valkey answer across separate commands, each its own process that ends, and outlive a killed
// long-lived process (the exec-server's place). Services started inside an ordinary process (a model's shell call) are
// shown too: what computerd does with them when that process ends. Needs `npm run build` and `npm run build:daemon`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import "./teardown.mjs";
import { DockerProvider } from "../../dist/docker.js";
import { newRequest } from "./request.mjs";

const LIVE = process.env.AGENTRUN_COMPUTER_LIVE_DOCKER === "1";
const IMAGE = process.env.AGENTRUN_BOX_DEV_IMAGE;
const SKIP = !LIVE ? "set AGENTRUN_COMPUTER_LIVE_DOCKER=1 to run on real Docker" : IMAGE === undefined ? "set AGENTRUN_BOX_DEV_IMAGE to a built dev box image" : false;
const decode = (base64) => Buffer.from(base64, "base64").toString("utf8");
const ENV = { HOME: "/tmp", PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };

describe("the dev box image's services, started as a process of their own", { skip: SKIP }, () => {
	let provider;
	let ref;
	let connection;
	const call = async (method, params) => {
		const result = await connection.client.call(method, params);
		assert.equal(result.ok, true, `${method} ${JSON.stringify(params)}: ${JSON.stringify(result)}`);
		return result.value;
	};
	/** A command run to its end as its own process (a model's shell call), its stdout. */
	const command = async (script) => {
		const ran = await call("exec.run", { argv: ["sh", "-c", script], env: ENV, timeoutMs: 60_000 });
		return { code: ran.exitCode, out: decode(ran.stdout).trim() };
	};
	/** A process.start of `argv` waited to its end, its stdout. */
	const started = async (argv, more = {}) => {
		const p = await call("process.start", { argv, env: ENV, ...more });
		const waited = await call("process.wait", { id: p.id, timeoutMs: 120_000 });
		const read = await call("process.read", { id: p.id, stream: "stdout", offset: 0 });
		return { exited: waited, out: decode(read.data).trim() };
	};

	before(async () => {
		const arch = execFileSync("docker", ["version", "--format", "{{.Server.Arch}}"], { encoding: "utf8" }).trim();
		const daemonPath = fileURLToPath(new URL(`../../dist/computerd-linux-${arch}`, import.meta.url));
		assert.ok(existsSync(daemonPath), `no daemon at ${daemonPath}: run npm run build:daemon`);
		provider = new DockerProvider({ env: process.env, daemonPath, user: "2510:2510" });
		const created = await provider.create({ image: IMAGE, lifetimeMs: 10 * 60_000, network: "none", labels: { "agentrun.test": "dev-services" } }, newRequest("dev-services"));
		assert.equal(created.ok, true, JSON.stringify(created));
		ref = created.value;
		const connected = await provider.connect(ref);
		assert.equal(connected.ok, true, JSON.stringify(connected));
		connection = connected.value;
	});

	after(async () => {
		await connection?.close();
		if (ref) execFileSync("docker", ["rm", "--force", "--volumes", ref.name], { stdio: "ignore" });
	});

	it("started with orphans kept, Postgres and Valkey answer across commands that each end, and outlive a killed long-lived process", async () => {
		// As the session finds and starts them: the helper's path stat'd, then run by it.
		await call("files.stat", { path: "/usr/local/bin/agentrun-dev-services" });
		const start = await started(["/usr/local/bin/agentrun-dev-services", "start"], { orphans: "keep", cwd: "/tmp" });
		assert.match(start.out, /^export DATABASE_URL=postgresql:\/\/postgres@127\.0\.0\.1:5432\//m, start.out);
		assert.match(start.out, /^export REDIS_URL=redis:\/\/127\.0\.0\.1:6379/m, start.out);
		// Three shell calls, each its own process that ends.
		assert.equal((await command("psql -h 127.0.0.1 -U postgres -tAc 'create table kept (x int); insert into kept values (7)'")).code, 0);
		assert.equal((await command("redis-cli -p 6379 set k kept")).out, "OK");
		assert.equal((await command("psql -h 127.0.0.1 -U postgres -tAc 'select x from kept'")).out, "7");
		// The exec-server's place: a long-lived process, killed (a reconnect, a session's end).
		const long = await call("process.start", { argv: ["sleep", "300"], env: ENV });
		await call("process.signal", { id: long.id, signal: "KILL" });
		await call("process.wait", { id: long.id, timeoutMs: 20_000 });
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		assert.equal((await command("psql -h 127.0.0.1 -U postgres -tAc 'select x from kept'")).out, "7", "Postgres outlives the killed process");
		assert.equal((await command("redis-cli -p 6379 get k")).out, "kept");
		assert.equal((await command("agentrun-dev-services status")).code, 0);
	});

	it("started inside an ordinary command (a model's shell call), they end with it", async () => {
		const dir = "AGENTRUN_DEV_SERVICES_DIR=/tmp/in-a-call AGENTRUN_DEV_PG_PORT=5442 AGENTRUN_DEV_REDIS_PORT=6389";
		const start = await started(["sh", "-c", `${dir} agentrun-dev-services start`]);
		assert.match(start.out, /DATABASE_URL=/, start.out);
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		const status = await command(`${dir} agentrun-dev-services status`);
		assert.notEqual(status.code, 0, `they ended with the call: ${status.out}`);
	});
});
