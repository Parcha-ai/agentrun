// Read a temperature in Fahrenheit per line. The sensor bridge can report events
// and answer a presence check. It has no job, shell, file or actuator methods.
import { randomBytes } from "node:crypto";
import { constants, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync, renameSync, closeSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket from "ws";

const hello = {
  protocol: "0.3", version: "0.3.0", kind: "embedded",
  os: ({ darwin: "macos", win32: "windows" })[process.platform] ?? process.platform,
  arch: process.arch, groups: ["events"], device: { maker: "Lab", model: "Thermometer" },
  features: { "events.temperature_f": true },
};

class Notice extends Error {}
const usage = "Run pair <device API origin> <computer id> or stream <computer id>.";
const validToken = (value) => typeof value === "string" && /^art_[A-Za-z0-9_-]{43}$/.test(value);

function endpoint(value) {
  const url = new URL(value);
  const local = url.hostname === "127.0.0.1" && url.protocol === "http:";
  if (url.username || url.password || url.search || url.hash || (!local && url.protocol !== "https:")) throw new Notice(usage);
  if (url.pathname === "/" || url.pathname === "/v2/computers") return url.origin + "/v2/computers";
  if (url.pathname === "/v2/embedded-device") return url.origin + url.pathname;
  throw new Notice(usage);
}

async function post(url, body, token, signal = AbortSignal.timeout(12000)) {
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal,
    headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    body: JSON.stringify(body),
  });
  if (response.status !== (token ? 202 : 201)) throw new Notice(`Request returned HTTP ${response.status}. Check the device in Settings before continuing.`);
  return response.json();
}

async function pair(file, address, computer) {
  const hidden = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const input = createInterface({ input: process.stdin, output: hidden, terminal: !!process.stdin.isTTY, historySize: 0 });
  process.stderr.write("Pairing code (hidden)\n");
  let code;
  try { for await (const line of input) { code = line.trim().toUpperCase(); break; } }
  finally { input.close(); process.stdin.pause(); }
  if (!code || !/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(code)) throw new Notice("Invalid pairing code.");
  // Reserve only once the code is ready. Interrupting the prompt cannot leave an empty file.
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(12000)]);
  const fd = openSync(file, "wx", 0o600);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const result = await post(address + "/pair", { code, hello, name: "Thermometer" }, undefined, signal);
    if (result.computer !== computer || !validToken(result.token)) throw new Notice("Pairing did not match. Check and revoke the new pairing in Settings.");
    writeFileSync(fd, JSON.stringify({ address, computer, token: result.token }));
  } catch (error) {
    closeSync(fd);
    unlinkSync(file);
    if (signal.aborted) throw new Notice("Pairing interrupted. The code may have been used. Check Settings before requesting a new code.");
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  closeSync(fd);
  console.error("Thermometer paired. Start stream to report readings.");
}

// A restarted producer must not silently send readings older than the service's cursor.
function lastReport(file) {
  const saved = lstatSync(file, { throwIfNoEntry: false });
  if (!saved) return 0;
  if (saved.isFile() && saved.size <= 16) {
    const time = Number(readFileSync(file, { encoding: "utf8", flag: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) }));
    if (Number.isSafeInteger(time) && time > 0) return time;
  }
  throw new Notice("Invalid last report time. Check the bridge state before restarting.");
}

// Presence is optional for delivery. Holding it while streaming lets the owner
// see the active bridge. Stop immediately on disconnect, never queue readings.
async function stream({ address, token }, cursor) {
  let previous = lastReport(cursor);
  const socket = new WebSocket(address.replace(/^http/, "ws") + "/attach", "agentrun.computer.0.3", {
    headers: { Authorization: "Bearer " + token }, followRedirects: false,
    handshakeTimeout: 10000, maxPayload: 4096, perMessageDeflate: false,
  });
  const ready = Promise.withResolvers();
  // The upgrade has its own deadline. A store writer can still delay admission by ten seconds.
  let timeout;
  socket.once("open", () => { timeout = setTimeout(() => socket.terminate(), 12000); });
  let lines, last = Date.now();
  let helloSent = false;
  const presence = new AbortController();
  const lost = new Notice("Device disconnected. Check job history before streaming fresh readings.");
  socket.on("error", () => socket.terminate());
  socket.once("close", () => {
    presence.abort(lost);
    ready.resolve();
    lines?.close();
  });
  socket.on("message", (data, binary) => {
    try {
      if (binary) return socket.terminate();
      const { jsonrpc, id, method } = JSON.parse(data.toString());
      if (jsonrpc !== "2.0" || id === undefined) return;
      const result = method === "hello" ? hello : method === "ping" ? {} : undefined;
      socket.send(JSON.stringify({ jsonrpc, id, ...(result ? { result } : { error: { code: -32601, message: "Unknown method" } }) }));
      if (method === "hello") helloSent = true;
      // The server can still refuse the hello. Its RPC ping follows admission, even through a relay.
      if (method === "ping" && helloSent) { clearTimeout(timeout); ready.resolve(); }
    } catch { socket.terminate(); }
  });
  socket.on("pong", () => { last = Date.now(); });
  const beat = setInterval(() => {
    if (Date.now() - last > 60000) socket.terminate();
    else if (socket.readyState === WebSocket.OPEN) socket.ping();
  }, 20000);
  try {
    await ready.promise;
    presence.signal.throwIfAborted();
    console.error("Bridge online. Reading temperatures from standard input.");
    lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    // Readline can buffer complete lines while the previous POST is in flight.
    const arrivals = [];
    lines.on("line", () => arrivals.push(Date.now()));
    let lastArrival = previous;
    for await (const line of lines) {
      const arrival = arrivals.shift();
      // Keep tied samples in order using the next tick, never the end of a slow POST.
      const observed_at = Math.max(arrival, previous + 1);
      let now = Date.now();
      while (!presence.signal.aborted && now === previous && now >= arrival) {
        await wait(1);
        now = Date.now();
      }
      if (arrival < lastArrival || now < observed_at) throw new Notice("Clock moved backwards. Check the time before sending more readings.");
      if (now - arrival > 120_000) throw new Notice("Buffered reading expired. Restart with fresh measurements.");
      lastArrival = arrival;
      previous = observed_at;
      const value = Number(line);
      if (!/^-?\d{1,3}(?:\.\d{1,8})?$/.test(line) || value < -100 || value > 250) throw new Notice("Expected one temperature from -100 to 250 F.");
      presence.signal.throwIfAborted();
      const event = { id: randomBytes(16).toString("hex"), type: "sensor.reading", metric: "temperature", unit: "F", value, observed_at };
      // Even a lost response can mean the server recorded the sample. Save the time before sending.
      const next = cursor + "." + randomBytes(8).toString("hex");
      writeFileSync(next, String(observed_at), { flag: "wx", mode: 0o600 });
      renameSync(next, cursor);
      const signal = AbortSignal.any([presence.signal, AbortSignal.timeout(12000)]);
      const { firings } = await post(address + "/events", event, token, signal);
      presence.signal.throwIfAborted();
      if (!Array.isArray(firings)) throw new Notice("Delivery uncertain. Check job history.");
      console.log(JSON.stringify({ value, unit: "F", firings: firings.length }));
    }
    presence.signal.throwIfAborted();
  } finally {
    clearInterval(beat);
    clearTimeout(timeout);
    lines?.close();
    process.stdin.pause();
    socket.terminate();
  }
}

async function main([action, ...args]) {
  if (!["macos", "linux", "windows"].includes(hello.os) || !["x64", "arm64", "arm", "ia32"].includes(hello.arch)) {
    throw new Notice("Use a supported Mac, Linux or Windows bridge.");
  }
  const computer = args.at(-1);
  if (!/^cmp-[abcdefghijkmnpqrstuvwxyz23456789]{16}$/.test(computer) ||
      (action === "pair" ? args.length !== 2 : action !== "stream" || args.length !== 1)) throw new Notice(usage);
  const dir = join(homedir(), ".agentrun", "thermometers");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const folder = lstatSync(dir);
  if (!folder.isDirectory() || (process.getuid && (folder.uid !== process.getuid() || folder.mode & 0o077))) throw new Notice("Use a private pairing directory.");
  const file = join(dir, computer + ".json");
  if (action === "pair") return pair(file, endpoint(args[0]), computer);
  const saved = lstatSync(file);
  if (!saved.isFile() || saved.size > 4096 || (process.getuid && (saved.uid !== process.getuid() || saved.mode & 0o077))) throw new Notice("Expected a private pairing file.");
  const record = JSON.parse(readFileSync(file, { flag: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) }));
  if (record.computer !== computer || !validToken(record.token) || endpoint(record.address) !== record.address) throw new Notice("Unexpected pairing file.");
  await stream(record, file + ".time");
}

try { await main(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof Notice ? error.message : error.code === "EEXIST" ? "Device already paired here." : "Stopped. Check the connection and pairing in Settings. Do not replay an uncertain report.");
  process.exitCode = 1;
}
