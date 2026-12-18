import { createHash } from "node:crypto";
import { request } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket from "ws";

const hello = {
  protocol: "0.3", version: "0.3.0", os: "esp-idf", kind: "embedded", arch: "xtensa",
  groups: ["wasm"], device: { maker: "M5Stack", model: "StackChan K151" },
  features: { "wasm.named": true, "wasm.mic_event": true, "wasm.simulated": true },
};

const maxBytes = 16 * 1024;

// Only these reviewed binaries reach the native engine. Each has one guest function,
// no memory, tables, start, loops or recursion, and at most eight import calls.
// Never derive this set from a request or a mutable WAT file.
const reviewed = new Set([
  "53ba612893133bca164995ed564775f05131261103379e708f7986a5933e59fd", // dance.wat
  "7f024ee98e9fb0ab15bd665fd5c518a71da9d6aebe38a8652beb3085f5fe9985", // mail.wat
  "32e9891ae7d3cedff10d21cea1ae3a989d4fb5424b89b9c2f93328535cf30af7", // return 42
  "9859932b6fb2da982f47e26550f726ab87a7e2241c01d5de464e2bc2b7315f63", // mic_peak()
  "eb31bf243c114b933e6d713b66c323de0294373ae903fde146eccdf01a7b214d", // pan then unreachable
  "d6c4d8667c5eae69e8feb9950c475da8a8b2fc510f9d807e949239701d7fe298", // pan then invalid LED
]);

// In the reviewed clap.wat, only the signed LEB128 operand at byte 74 may vary.
// Pin every other byte, including the opcode and both lengths, for each valid width.
function reviewedClap(bytes) {
  const wide = bytes.length === 130;
  if (!wide && bytes.length !== 129) return false;
  const [lo, mid, hi] = bytes.subarray(74, 77);
  if (lo < 128 || (wide ? mid < 128 || hi > 2 : mid >= 64)) return false;
  const peak = (lo & 127) + ((mid & 127) << 7) + (wide ? hi << 14 : 0);
  if (peak < 500 || peak > 32768 || wide !== (peak >= 8192)) return false;
  const digest = createHash("sha256").update(bytes.subarray(0, 74)).update(bytes.subarray(wide ? 77 : 76)).digest("hex");
  return digest === (wide ? "a969c598272f927e38ec5017b1eeaa419f13d7e8526468d638edc8d3a949feec"
    : "c2945792f039d9c5a9f22454f788eb8f17e5a42222c8183e55a486b1a49c6a8a");
}

const limits = [["display", 0, 9999], ["led", 0, 255], ["pan", -45, 45], ["clip", 0, 2]];

function execute(bytes, moduleSha256, peak) {
  const reject = (reason) => ({ outcome: "rejected", reason, effects: [] });
  if (!reviewed.has(moduleSha256) && !reviewedClap(bytes)) return reject("Only reviewed virtual Board programs can run.");
  const effects = [];
  function emit(index, value) {
    const [kind, min, max] = limits[index] ?? [];
    if (!kind || value < min || value > max || effects.length >= 8 ||
        (kind === "clip" && effects.some((item) => item.kind === "clip"))) {
      throw new RangeError("Board effect rejected");
    }
    effects.push({ kind, value });
  }
  try {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { board: { emit, mic_peak: () => peak } });
    const result = instance.exports.run();
    return { outcome: "completed", result, effects };
  } catch (error) {
    return reject(error instanceof RangeError ? error.message : "Wasm guest trapped");
  }
}

function run(params, sequence, peakFor) {
  const started = performance.now();
  const { module, tool = "wasm.run", event } = params ?? {};
  if (typeof tool !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/.test(tool)) return;
  if (event !== undefined && (typeof event !== "string" || !/^[a-f0-9]{32}$/.test(event))) return;
  if (typeof module !== "string" || !module || module.length > 4 * Math.ceil(maxBytes / 3)) return;
  const bytes = Buffer.from(module, "base64");
  if (bytes.length > maxBytes || bytes.toString("base64") !== module) return;
  const moduleSha256 = createHash("sha256").update(bytes).digest("hex");
  const before = performance.now();
  const outcome = execute(bytes, moduleSha256, peakFor(event));
  const end = performance.now();
  return {
    ...outcome, moduleSha256, tool, sequence, moduleBytes: bytes.length,
    elapsedMs: Math.floor(end - started), runtimeUs: Math.floor((end - before) * 1000),
    effectsApplied: false,
  };
}

function endpointOf(server) {
  const url = new URL(server);
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || !/^\/(v2(\/embedded-device)?\/?)?$/.test(url.pathname)) {
    throw new Error("Use the loopback HTTP origin of a local AgentRun server.");
  }
  return url.origin + (url.pathname.startsWith("/v2/embedded-device") ? "/v2/embedded-device" : "/v2/computers");
}

// A store writer can block for ten seconds. Allow for that wait separately on pairing and socket admission.
const admissionTimeoutMs = 15_000;

// Pairing and clap delivery are single-use. Never follow a redirect or retry a POST.
function post(endpoint, path, data, token) {
  return new Promise((resolve, reject) => {
    const headers = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    const req = request(endpoint + path, {
      agent: false, method: "POST", signal: AbortSignal.timeout(path === "/pair" ? admissionTimeoutMs : 5000), headers,
    }, async (response) => {
      try {
        let text = "";
        response.setEncoding("utf8");
        for await (const chunk of response) {
          text += chunk;
          if (text.length > (token ? 65536 : 4096)) {
            if (!token) throw new Error("Oversized pairing reply");
            return resolve({ status: response.statusCode, body: null });
          }
        }
        let body;
        try { body = JSON.parse(text); } catch { body = text || null; }
        // An error page may echo request headers. Keep the pairing credential inside the driver.
        if (token && JSON.stringify(body).includes(token)) body = null;
        resolve({ status: response.statusCode, body });
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    req.on("error", reject);
    req.end(JSON.stringify(data));
  });
}

async function pair(endpoint, code) {
  const { status, body } = await post(endpoint, "/pair", { name: "Virtual Board", code, hello });
  if (status !== 201) throw new Error(`Board pairing failed (HTTP ${status})`);
  const { computer, token } = body ?? {};
  if (typeof computer !== "string" || !/^cmp-[a-z2-9]{16}$/.test(computer) ||
      typeof token !== "string" || !/^art_[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error("Invalid pairing reply");
  }
  return { computer, token };
}

/** Trade an operator's local pairing code and wait for the server to accept the socket. No reconnect or token storage. */
export async function startVirtualBoard({ server, code }) {
  const enrolled = await enrollVirtualBoard({ server, code });
  try {
    return await enrolled.connect();
  } catch (error) {
    // Pairing already consumed the code. Keep an explicit reconnect available to the caller.
    throw Object.defineProperty(error, "enrollment", { value: enrolled });
  }
}

/** Keep one pairing in memory across a local server restart. The credential stays bound to the original origin. */
export async function enrollVirtualBoard({ server, code }) {
  const endpoint = endpointOf(server);
  if (typeof code !== "string" || !code.trim()) throw new Error("A pairing code is required");
  const { computer, token } = await pair(endpoint, code);
  // A runner handoff replaces the socket, but keeps the same microphone and event history.
  const state = { seen: new Set(), snapshot: undefined, sequence: 0 };
  return { computer, connect: (signal) => connect(endpoint, computer, token, state, signal) };
}

async function connect(endpoint, computer, token, state, signal) {
  signal?.throwIfAborted();
  const ws = new WebSocket(endpoint + "/attach", "agentrun.computer.0.3", {
    agent: false, headers: { authorization: `Bearer ${token}` },
    maxPayload: 4 * Math.ceil(maxBytes / 3) + 511, perMessageDeflate: false, handshakeTimeout: admissionTimeoutMs,
  });
  let armedUntil = 0;
  function arm() {
    if (ws.readyState !== WebSocket.OPEN) throw new Error("Board disconnected");
    state.snapshot = undefined;
    armedUntil = performance.now() + 12_000;
  }
  async function doubleClap(input) {
    const now = performance.now();
    if (ws.readyState !== WebSocket.OPEN) throw new Error("Board disconnected");
    if (now >= armedUntil) throw new Error("Arm Board before each double clap");
    const { id, gap_ms, peak } = input ?? {};
    if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id) ||
        !Number.isInteger(gap_ms) || gap_ms < 140 || gap_ms > 750 ||
        !Number.isInteger(peak) || peak < 500 || peak > 32768 || Object.keys(input).length !== 3) {
      throw new Error("Invalid double clap");
    }
    armedUntil = 0;
    // A new subscription could act on a replay. Consume the ID before sending, even if the reply is lost.
    if (state.seen.has(id)) throw new Error("Double clap ID already used");
    if (state.seen.size >= 4096) throw new Error("Pair again to send more virtual events");
    state.seen.add(id);
    const reading = { id, peak, accepted: false, expires: now + 90_000 };
    state.snapshot = reading;
    reading.delivery = post(endpoint, "/events", { id, type: "board.double_clap", gap_ms, peak }, token).then(reply => {
      // One subscription can start before another fails. A lost reply or server error
      // leaves the sample available by event ID only. An explicit refusal clears it.
      if (reply.status === 202) reading.accepted = true;
      else if (reply.status < 500) reading.peak = 0;
      return reply;
    });
    return reading.delivery;
  }
  function peakFor(event) {
    const { snapshot } = state;
    if (!snapshot || performance.now() >= snapshot.expires) return 0;
    return event === snapshot.id || (event === undefined && snapshot.accepted) ? snapshot.peak : 0;
  }

  const waiting = new Map();
  let phase = "opening";
  const ready = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const timeout = setTimeout(() => ws.terminate(), admissionTimeoutMs);
  let lastSeen = performance.now();
  function heard() { lastSeen = performance.now(); }
  const heartbeat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (performance.now() - lastSeen >= 60_000) ws.close(4408);
    else ws.ping();
  }, 20_000);
  ws.on("ping", heard);
  ws.on("pong", heard);
  const stop = () => ws.close(1001);
  signal?.addEventListener("abort", stop, { once: true });
  let refused;
  ws.once("unexpected-response", (_request, response) => {
    if (response.statusCode === 401) refused = 4401;
    if (response.statusCode === 426) refused = 4426;
    response.destroy();
    ws.terminate();
  });
  ws.on("error", () => ws.terminate()); // The close event settles both promises.
  ws.once("close", (code) => {
    signal?.removeEventListener("abort", stop);
    clearInterval(heartbeat);
    clearTimeout(timeout);
    const closeCode = refused ?? code;
    ready.reject(Object.assign(new Error(`Board disconnected before hello was accepted (${closeCode})`), { closeCode }));
    closed.resolve(code);
  });
  ws.on("message", async (data, binary) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (binary) return ws.close(1003);
    heard();
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }
    const { jsonrpc, id, method, params } = message ?? {};
    if (jsonrpc !== "2.0" || typeof method !== "string") return;
    if (id === undefined) {
      if (method === "$/cancelRequest" && waiting.delete(params?.id)) {
        ws.send(JSON.stringify({ jsonrpc, id: params.id, error: { code: -32800, message: "Request cancelled." } }));
      }
      return;
    }
    let result;
    let code = -32601;
    if (method === "hello") result = hello;
    else if (method === "ping") result = {};
    else if (method === "wasm.run" && phase === "admitted") {
      // The job can reach the socket before its event POST returns. Never borrow a later arm's reading.
      const reading = state.snapshot;
      if (reading && params?.event === reading.id) {
        const request = {};
        waiting.set(id, request);
        await reading.delivery.catch(() => {});
        if (waiting.get(id) !== request) return;
        waiting.delete(id);
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      result = run(params, state.sequence + 1, event => reading === state.snapshot ? peakFor(event) : 0);
      if (result) state.sequence++;
      else code = -32602;
    }
    const reply = result ? { result } : { error: { code, message: "Board could not accept that request." } };
    ws.send(JSON.stringify({ jsonrpc, id, ...reply }));
    if (method === "hello" && phase === "opening") phase = "hello";
    // Sending hello alone does not mean the server accepted it. Its RPC ping crosses runner relays too.
    if (method === "ping" && phase === "hello") {
      phase = "admitted";
      clearTimeout(timeout);
      ready.resolve();
    }
  });
  await ready.promise;
  return {
    computer, arm, doubleClap, closed: closed.promise,
    close() {
      ws.close(1001);
      return closed.promise;
    },
  };
}

async function main(server = "http://127.0.0.1:7340") {
  const { createInterface } = await import("node:readline/promises");
  const input = createInterface({ input: process.stdin, terminal: false });
  if (process.stdin.isTTY) process.stderr.write("Pairing code: ");
  let code;
  for await (const line of input) {
    code = line.trim();
    break;
  }
  const enrolled = await enrollVirtualBoard({ server, code });
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let announced = false, attempt = 0;
  while (!signal.aborted) {
    let status;
    try {
      const board = await enrolled.connect(signal);
      const since = performance.now();
      if (!announced) {
        console.log(JSON.stringify({ kind: "embedded", provider: board.computer }));
        announced = true;
      }
      status = await board.closed;
      if (performance.now() - since >= 60_000) attempt = 0;
    } catch (error) {
      if (signal.aborted) return;
      if (!error.closeCode) throw error;
      status = error.closeCode;
    }
    if (signal.aborted) return;
    if ([4400, 4401, 4426].includes(status)) throw new Error(`Virtual Board disconnected (${status})`);
    // Only the socket redials. Never replay pairing, an event or a guest call.
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempt++, 6));
    await wait(Math.round(delay * (1 - Math.random() / 5)), undefined, { signal })
      .catch(error => { if (!signal.aborted) throw error; });
  }
}

if (import.meta.main) {
  main(process.argv[2]).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
