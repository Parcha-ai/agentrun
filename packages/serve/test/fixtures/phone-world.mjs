// A phone provider's account and its phones for real server and runner processes (phone-calls-pg.test.mjs): the fake of
// packages/computer/test/fake-phone-harness.mjs behind sockets. Each process gets an environment of its own (env): the
// provider's API on a port of its own, so every request is kept with who made it, and an `adb` first in PATH whose server
// passes each connection on to the fake's phones. Nothing here leaves the loopback.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer as netServer } from "node:net";
import { dirname, join } from "node:path";
import { fakePhoneHarness, KEY, stubPhoned } from "../../../computer/test/fake-phone-harness.mjs";
import { scratch } from "../support.mjs";
import { jarBytes, jarVersion } from "./phone-world-jar.mjs";

/** What a phone's screen shows: one pixel. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PICTURE = { id: "shot-1", size: Buffer.from(PIXEL, "base64").length, data: PIXEL, eof: true, width: 1, height: 1 };
const HOOK = new URL("./phone-world-hook.mjs", import.meta.url).href;
const listen = async (server) => (server.listen(0, "127.0.0.1"), await once(server, "listening"), server.address().port);
const frame = (text) => `${Buffer.byteLength(text).toString(16).padStart(4, "0")}${text}`;

/** The stand-in adb: start-server leaves a server on the -P port that pipes each connection to `adbPort` and ends with the
 *  test; every other command is asked of `cliPort`. */
const adbScript = (adbPort, cliPort) => `#!${process.execPath}
const net = require("node:net");
const [, port, command, ...rest] = process.argv.slice(2);
if (command === "serve") {
  const leash = net.connect(${adbPort}, "127.0.0.1", () => leash.write("leash"));
  leash.on("close", () => process.exit(0)).on("error", () => process.exit(0));
  net.createServer((from) => {
    const to = net.connect(${adbPort}, "127.0.0.1");
    from.on("error", () => to.destroy()).on("close", () => to.destroy());
    to.on("error", () => from.destroy()).on("close", () => from.destroy());
    from.pipe(to).pipe(from);
  }).on("error", () => process.exit(1)).listen(Number(port), "127.0.0.1", () => process.send("up", () => process.disconnect()));
} else if (command === "start-server") {
  const child = require("node:child_process").spawn(process.execPath, [__filename, "-P", port, "serve"], { stdio: ["ignore", "ignore", "ignore", "ipc"], detached: true });
  child.once("exit", () => process.exit(1));
  child.once("message", () => process.exit(0));
} else if (command !== "kill-server") {
  fetch("http://127.0.0.1:${cliPort}/", { method: "POST", body: JSON.stringify([command, ...rest]) }).then((res) => res.json()).then(({ exitCode, stdout, stderr }) => {
    process.stderr.write(stderr);
    process.stdout.write(Buffer.from(stdout, "base64"), () => process.exit(exitCode));
  });
}
`;

/** The account: `env(who, key)` a process's environment, `calls(op)` the API's requests as { who, method, path, status },
 *  `up()` the phones there now. `onAnswer({ who, method, path, status })` may answer a promise that holds the API's answer: the
 *  request was carried out, and its caller does not know yet. */
export async function phoneWorld(t, { onAnswer } = {}) {
  const root = await scratch(t);
  const versions = new Map();
  const fake = fakePhoneHarness({ clock: { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }, startPhoned: ({ jar }) => stubPhoned({ version: versions.get(jar.match(/phoned-([0-9a-f]{16})/)[1]), answers: { "screen.shot": PICTURE } }) });
  const calls = [];
  const servers = [];
  const sockets = new Set();
  const kept = (server) => (servers.push(server), server.on("connection", (socket) => sockets.add(socket.on("close", () => sockets.delete(socket)).on("error", () => socket.destroy()))), server);
  t.after(() => {
    for (const server of servers) server.close();
    for (const socket of sockets) socket.destroy();
  });

  const adbPort = await listen(kept(netServer((socket) => {
    let buffer = Buffer.alloc(0);
    let transport;
    const read = async (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.subarray(0, 5).equals(Buffer.from("leash")) || buffer.length < 4) return;
      const length = Number.parseInt(buffer.subarray(0, 4).toString("latin1"), 16);
      if (Number.isNaN(length)) return void socket.destroy();
      if (buffer.length < 4 + length) return;
      const service = buffer.subarray(4, 4 + length).toString("utf8");
      buffer = buffer.subarray(4 + length);
      const bound = /^host:transport-id:(\d+)$/.exec(service);
      if (bound) return void ((transport = bound[1]), socket.write("OKAY"));
      const failed = (answer) => socket.end(`FAIL${frame(answer.error.message)}`);
      if (service.startsWith("exec:")) {
        socket.off("data", read);
        const opened = await fake.adb.open(service, { transport });
        if (!opened.ok) return failed(opened);
        socket.write("OKAY");
        socket.pipe(opened.value).pipe(socket);
        return;
      }
      const answer = await fake.adb.server(service, transport === undefined ? {} : { transport });
      if (!answer.ok) return failed(answer);
      socket.end(transport === undefined ? `OKAY${frame(answer.value)}` : `OKAY${answer.value}`);
    };
    socket.on("data", read);
  })));
  const body = async (req) => Buffer.concat(await req.toArray()).toString("utf8");
  const cliPort = await listen(kept(httpServer(async (req, res) => {
    if (req.method !== "POST") return void res.writeHead(404).end(); // Another program on this machine looking at a new port.
    const args = JSON.parse(await body(req));
    const at = args.indexOf("push");
    if (at >= 0 && args[at + 1].endsWith("/phoned.jar")) {
      const bytes = jarBytes(args[at + 1]);
      versions.set(createHash("sha256").update(bytes).digest("hex").slice(0, 16), jarVersion(args[at + 1]));
      args[at + 1] = join(root, `phoned-${versions.size}.jar`);
      await writeFile(args[at + 1], bytes);
    }
    const { value } = await fake.adb.run(args);
    res.end(JSON.stringify({ ...value, stdout: value.stdout.toString("base64") }));
  })));

  return {
    fake,
    calls: (method, path) => calls.filter((one) => (!method || one.method === method) && (!path || path.test(one.path))),
    up: () => [...fake.sessions.values()].filter((one) => one.state !== "closing").map((one) => one.id),
    async env(who, { key = true } = {}) {
      const api = await listen(kept(httpServer(async (req, res) => {
        const text = await body(req);
        if (req.url === "/") return void res.writeHead(404).end(); // As above.
        const call = { who, method: req.method, path: req.url, key: req.headers["idempotency-key"] };
        calls.push(call);
        const answer = await fake.fetch(`http://phones${req.url}`, { method: req.method, headers: req.headers, ...(text ? { body: text } : {}) });
        call.status = answer.status;
        await onAnswer?.(call);
        res.writeHead(answer.status, { "content-type": "application/json" });
        res.end(await answer.text());
      })));
      const bin = join(root, who);
      await mkdir(bin, { recursive: true });
      await writeFile(join(bin, "adb"), adbScript(adbPort, cliPort), { mode: 0o755 });
      return { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, NODE_OPTIONS: `--import=${HOOK}`, PHONE_WORLD_PORT: String(api), ...(key ? { PHONE_HARNESS_API_KEY: KEY } : {}) };
    },
  };
}
