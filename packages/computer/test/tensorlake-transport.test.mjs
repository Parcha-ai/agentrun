import assert from "node:assert/strict";
import childProcess, { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs, { existsSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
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

test("closing the master removes its directory even when OpenSSH unlinks the control socket during cleanup", async (t) => {
	const control = createServer();
	const master = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
	let directory, socket, raced = false;
	const spawn = t.mock.method(childProcess, "spawn", (_cmd, _args, { cwd }) => {
		directory = cwd;
		socket = join(cwd, "control");
		control.listen(socket, () => master.stdout.write("ready\n"));
		return master;
	});
	const remove = fs.rmSync;
	const rm = t.mock.method(fs, "rmSync", (path, options) => {
		if (control.listening && (path === directory || path === socket)) {
			control.close(); // The master wins the unlink.
			raced = !existsSync(socket);
			// Node can stop its recursive walk at the vanished entry, before rmdir.
			if (path === directory && options.recursive) return;
		}
		remove(path, options);
	});
	syncBuiltinESMExports();
	const client = new certificateSsh.Client();
	const sock = new PassThrough();
	try {
		const ready = once(client, "ready");
		client.connect({ certificate, privateKey: "not-a-secret", sock, hostVerifier: (key) => key.toString() === "test host" });
		await ready;
		client.end();
		assert.ok(raced);
		assert.ok(!existsSync(directory));
	} finally {
		spawn.mock.restore();
		rm.mock.restore();
		syncBuiltinESMExports();
		client.destroy();
		sock.destroy();
		if (control.listening) control.close();
		if (directory) remove(directory, { recursive: true, force: true });
	}
});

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
