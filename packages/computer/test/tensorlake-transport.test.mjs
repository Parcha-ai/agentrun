import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { certificateSsh } from "../dist/hosted/certificate-ssh.js";
import { SshExec } from "../dist/hosted/ssh-exec.js";
import { TensorlakeProvider } from "../dist/tensorlake.js";
import { API_URL, fakeRest, fakeTensorlake, KEY } from "./fake-tensorlake.mjs";

const CTX = { timeoutMs: 10_000 };

function proxyAt(sandbox_url) {
	const rest = fakeRest();
	rest.fail("GET", /\/sandboxes\/box$/, () => Response.json({ id: "box", status: "running", sandbox_url }));
	// Stop on the very first request to the proxy, before any certificate or tunnel.
	rest.fail("POST", /\/ssh\/setup$/, () => Response.json({ auth: "off" }));
	const { host } = new TensorlakeProvider({ apiKey: KEY, apiUrl: API_URL, fetch: rest.fetch, ssh2: certificateSsh });
	return { host, rest };
}

for (const url of [
	"https://other.example/tensorlake.ai",
	"https://tensorlake.ai.evil.com",
	"https://nottensorlake.ai",
	"https://tensorlake.ai@other.example",
	"https://other.example@sandbox.tensorlake.ai",
	"http://sandbox.tensorlake.ai",
]) test(`exec never sends a request to an untrusted sandbox_url (${url})`, async () => {
	const { host, rest } = proxyAt(url);
	const error = await host.exec("box", ["true"], CTX).catch((cause) => cause);
	assert.deepEqual(rest.calls.map(({ host, method }) => [host, method]), [[new URL(API_URL).host, "GET"]]);
	assert.equal(error.code, "vendor");
	assert.match(error.message, /sandbox_url/);
	assert.ok(!error.message.includes(url));
});

for (const domain of ["tensorlake.ai", "box.sandbox.tensorlake.ai"]) test(`exec reaches an HTTPS proxy at ${domain}`, async () => {
	const { host, rest } = proxyAt(`https://${domain}/`);
	await assert.rejects(host.exec("box", ["true"], CTX), /did not enable certificate SSH/);
	assert.equal(rest.calls[1].host, domain);
});

test("the native master gets private files only until ready and exec uses only that master", async (t) => {
	const fake = await fakeTensorlake({ native: true });
	t.after(() => fake.sshd.close());
	const files = ["identity", "signed.pub", "hosts"];
	const mode = (path) => statSync(path).mode & 0o777;
	let directory, modes, atReady;
	const commands = [];
	// Observe the actual OpenSSH boundary before the master can read or remove its files.
	const spawn = ChildProcess.prototype.spawn;
	t.mock.method(ChildProcess.prototype, "spawn", function (options) {
		if (options.file === "ssh") {
			if (options.args.includes("-M")) {
				directory = options.cwd;
				modes = [mode(directory), ...files.map((file) => mode(join(directory, file)))];
			} else commands.push(options.args);
		}
		return spawn.call(this, options);
	});
	class ObservedClient extends certificateSsh.Client {
		constructor() {
			super();
			this.once("ready", () => { atReady = files.filter((file) => existsSync(join(directory, file))); });
		}
	}
	const { host } = new TensorlakeProvider({ ...fake.options, ssh2: { Client: ObservedClient } });
	const made = await fake.rest.fetch(`${API_URL}/sandboxes`, {
		method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: JSON.stringify({ wait: true }),
	});
	const { sandbox_id: id } = await made.json();
	try {
		const command = await host.exec(id, ["true"], CTX);
		await command.end();
		assert.equal(await command.wait(), 0);
		assert.deepEqual(modes, [0o700, 0o600, 0o600, 0o600]);
		assert.deepEqual(atReady, []);
		assert.equal(commands.length, 1);
		assert.ok(commands[0].some((arg, i, args) => arg === "-o" && args[i + 1] === "ProxyCommand=false"));
	} finally {
		await host.delete(id, CTX);
	}
	assert.ok(!existsSync(directory));
});

const certificate = { host: "ssh-ed25519 " + Buffer.from("test host").toString("base64"), line: "test certificate" };

test("the native client checks the supplied host key before creating the master", (t) => {
	const client = new certificateSsh.Client();
	t.after(() => client.destroy());
	const sock = new PassThrough();
	t.after(() => sock.destroy());
	const checked = [];
	const config = { certificate, privateKey: "not-a-secret", sock };
	assert.throws(() => client.connect({ ...config, hostVerifier: (key) => {
		checked.push(key.toString());
		return false;
	} }), /host key verification failed/);
	assert.deepEqual(checked, ["test host"]);
	assert.throws(() => client.connect(config), /host key verification failed/);
});

test("the client's directory is gone after its end even when its entries vanish while the end removes them", async (t) => {
	// The master unlinks its control socket as it exits, while end() removes the directory. Here another process unlinks
	// 400 entries, and each end starts once that process has removed the first and before it reaches the last, so the
	// end's removal runs while entries vanish: a recursive rmSync that finds one gone partway through its walk returns
	// without an error and leaves the directory (Node 24). The overlap rests on the scheduler: the end's removal is one
	// synchronous call that nothing here can pause. So rounds run until 20 have overlapped, 300 at most, and a round whose
	// unlinks did not overlap its end (all done before the end, or none) still checks the directory but is not counted.
	const parent = mkdtempSync(join(tmpdir(), "tl-ends-"));
	const tmp = process.env.TMPDIR;
	t.after(() => {
		if (tmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = tmp;
		rmSync(parent, { recursive: true, force: true });
	});
	const names = Array.from({ length: 400 }, (_, i) => `entry${String(i).padStart(3, "0")}`);
	let overlapped = 0;
	let round = 0;
	for (; round < 300 && overlapped < 20; round++) {
		process.env.TMPDIR = mkdtempSync(join(parent, "round-"));
		const client = new certificateSsh.Client();
		const sock = new PassThrough();
		client.connect({ certificate, privateKey: "not-a-secret", sock, hostVerifier: () => true });
		const [name] = readdirSync(process.env.TMPDIR);
		const directory = join(process.env.TMPDIR, name);
		for (const entry of names) writeFileSync(join(directory, entry), "");
		// rm takes the sorted glob in order: entry000 goes first, entry399 last.
		const unlinking = spawn("rm", ["-f", ...names], { cwd: directory });
		const unlinked = new Promise((done) => unlinking.on("close", done));
		const until = Date.now() + 5_000;
		while (existsSync(join(directory, names[0])) && Date.now() < until);
		const live = !existsSync(join(directory, names[0])) && existsSync(join(directory, names.at(-1)));
		client.end();
		await unlinked;
		sock.destroy();
		if (live) overlapped++;
		assert.ok(!existsSync(directory), `round ${round}: the directory is left after end()`);
	}
	t.diagnostic(`the unlinks overlapped ${overlapped} of ${round} ends`);
});

test("the client ends and says so when its directory was removed while it was open", async (t) => {
	const parent = mkdtempSync(join(tmpdir(), "tl-gone-"));
	const tmp = process.env.TMPDIR;
	t.after(() => {
		if (tmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = tmp;
		rmSync(parent, { recursive: true, force: true });
	});
	process.env.TMPDIR = parent;
	const client = new certificateSsh.Client();
	const sock = new PassThrough();
	t.after(() => sock.destroy());
	client.connect({ certificate, privateKey: "not-a-secret", sock, hostVerifier: () => true });
	const [name] = readdirSync(parent);
	rmSync(join(parent, name), { recursive: true, force: true });
	let closed = 0;
	client.on("close", () => closed++);
	assert.doesNotThrow(() => client.end());
	assert.equal(closed, 1);
});

test("a certificate login always requires a valid host pin before a tunnel opens", async () => {
	for (const hostKey of [undefined, "SHA256:short"]) {
		let tunnels = 0;
		const ssh = new SshExec({
			ssh2: certificateSsh,
			loginOf: () => ({ username: "tl-user", privateKey: "not-a-secret", certificate, hostKey }),
			tunnelOf: () => { tunnels++; throw new Error("unexpected tunnel"); },
		});
		await assert.rejects(ssh.exec("box", ["true"], CTX), /names no host key/);
		assert.equal(tunnels, 0);
	}
});
