// A fetch whose answer's body waits unread (a slow client holds the model proxy back; a download pauses between writes)
// while its server closes the connection: the undici that Node 22.23 and 24 bundle throws from the socket's end event
// (nodejs/undici#5360), which no caller can catch, and the process ends with every run in it. undici-dispatcher.ts puts
// undici 8's client under fetch, which completes the paused answer instead. Each case runs in a process of its own, the
// install being the process's: the dispatcher alone, then under installEnvProxy with a proxy named (loopback direct).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";

const DISPATCHER = new URL("../dist/undici-dispatcher.js", import.meta.url).href;
const ENV_PROXY = new URL("../dist/env-proxy.js", import.meta.url).href;

// A server that answers a 64 KiB body (the size at which the client's body stream pauses unread) with Connection: close
// and closes its side at once; the fetch never reads the body, then, after the close has landed, reads it whole.
const ANSWER_THEN_CLOSE = `
import net from "node:net";
const BODY = Buffer.alloc(64 * 1024, 0x61);
const server = net.createServer((sock) => sock.once("data", () => {
  sock.write(["HTTP/1.1 200 OK", "Content-Type: application/octet-stream", "Content-Length: " + BODY.length, "Connection: close", "", ""].join("\\r\\n"));
  sock.write(BODY);
  sock.end();
}));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const answer = await fetch("http://127.0.0.1:" + server.address().port + "/");
await new Promise((resolve) => setTimeout(resolve, 500));
const body = await answer.arrayBuffer();
server.close();
console.log(JSON.stringify({ status: answer.status, bytes: body.byteLength }));
`;

function child(prelude, env = {}) {
	return new Promise((resolve) => {
		execFile(process.execPath, ["--input-type=module", "-e", prelude + ANSWER_THEN_CLOSE], { env: { PATH: process.env.PATH, ...env }, timeout: 20_000 }, (error, stdout, stderr) =>
			resolve({ code: error ? (error.code ?? 1) : 0, stdout: stdout.trim(), stderr }),
		);
	});
}

test("with the dispatcher installed, a fetch whose unread body's server closes the connection ends well: the process lives and the body reads whole", async () => {
	const run = await child(`import ${JSON.stringify(DISPATCHER)};\n`);
	assert.equal(run.code, 0, `the process ended: ${run.stderr.slice(-600)}`);
	assert.deepEqual(JSON.parse(run.stdout), { status: 200, bytes: 64 * 1024 });
});

test("with a proxy named, installEnvProxy keeps undici 8 under fetch: the same answer ends well, loopback going direct", async () => {
	const run = await child(`import ${JSON.stringify(DISPATCHER)};\nimport { installEnvProxy } from ${JSON.stringify(ENV_PROXY)};\ninstallEnvProxy();\n`, { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" });
	assert.equal(run.code, 0, `the process ended: ${run.stderr.slice(-600)}`);
	assert.deepEqual(JSON.parse(run.stdout), { status: 200, bytes: 64 * 1024 });
});
