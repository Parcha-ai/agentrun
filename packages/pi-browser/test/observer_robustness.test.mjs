// What the observer and the CDP clients do when the wire misbehaves: a frame that is not JSON (or is JSON of a shape no handler
// expects) never ends the process, a setup that fails after the socket opened leaves no socket open, a request whose URL cannot be
// parsed is refused and never left paused, and a dial's headers reach the browser's upgrade request.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EffectObserver, effectDecider, pageTools } from "@parcha/pi-browser";
import { startFakeCdp } from "./fixtures/fake-cdp-wire.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "observer_robustness_child.mjs");
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

/** A child process runs `mode` against `url`; it prints ALIVE after the wire misbehaved, and exits 0. */
function child(mode, url) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [CHILD, mode, url], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    proc.stdout.on("data", (c) => { out += c; });
    proc.stderr.on("data", (c) => { out += c; });
    const timer = setTimeout(() => proc.kill("SIGKILL"), 60_000);
    proc.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code, signal, out }); });
  });
}

test("a frame that is not JSON, or has a shape no handler expects, never ends the process: the observer, cdpCall, and the Stagehand extension probe", async (t) => {
  for (const mode of ["observer", "cdpcall", "stagehand"]) {
    const fake = await startFakeCdp({
      answer: (m, { send, sendRaw }) => {
        // Before the real answer: a frame that is not JSON, one with no params where handlers read them, and a JSON scalar.
        sendRaw("this is not json{");
        send({ method: "Target.detachedFromTarget" });
        send({ method: "Fetch.requestPaused", sessionId: "S1" });
        // An attachment with no params, and one whose targetInfo is missing.
        send({ method: "Target.attachedToTarget" });
        send({ method: "Target.attachedToTarget", params: { sessionId: "S9", waitingForDebugger: false } });
        sendRaw("42");
        return false;
      },
    });
    t.after(() => fake.close());
    const ended = await child(mode, fake.url);
    assert.equal(ended.code, 0, `${mode}: the process ended (${ended.signal ?? ended.code}): ${ended.out.slice(-400)}`);
    assert.match(ended.out, /ALIVE/, `${mode}: ${ended.out.slice(-300)}`);
  }
});

test("a setup that fails after the socket opened closes the socket", async (t) => {
  const fake = await startFakeCdp({ answer: (m, { send }) => (m.method === "Target.setAutoAttach" ? (send({ id: m.id, error: { message: "refused by the browser" } }), true) : false) });
  t.after(() => fake.close());
  await assert.rejects(EffectObserver.open({ sdkCdpUrl: fake.url }, null), /./, "open fails with the browser's refusal");
  const closed = await Promise.race([fake.closed.then(() => true), settle(3_000).then(() => false)]);
  assert.equal(closed, true, "the observer's socket is closed after its setup failed");
});

test("cancelling a pending WebSocket upgrade ends the attach and closes the connection", { timeout: 5000 }, async (t) => {
  const controller = new AbortController();
  const closed = Promise.withResolvers();
  const server = http.createServer();
  let connection;
  server.once("upgrade", (_request, socket) => {
    connection = socket;
    socket.once("end", () => socket.end());
    socket.once("close", closed.resolve);
    controller.abort();
  });
  t.after(() => { connection?.destroy(); server.close(); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const target = { sdkCdpUrl: `ws://127.0.0.1:${server.address().port}/` };
  await assert.rejects(EffectObserver.open(target, effectDecider("deny"), 60_000, { signal: controller.signal }),
    error => error === controller.signal.reason);
  await closed.promise;
});

test("a recording host waits for a child joining during the initial page's interception setup", { timeout: 5000 }, async (t) => {
  const fake = await startFakeCdp({ answer: (m, { send }) => {
    if (m.method === "Fetch.enable" && m.sessionId === "S1") {
      // The child arrives after open started waiting for the page, before the page's reply.
      send({ method: "Target.attachedToTarget", params: {
        sessionId: "S2", targetInfo: { targetId: "T2", type: "iframe", url: "https://example.test/frame" }, waitingForDebugger: false,
      } });
    }
    return false;
  } });
  t.after(() => fake.close());
  const observer = await EffectObserver.open({ sdkCdpUrl: fake.url }, effectDecider("deny"), 1000, { requireRecording: true });
  t.after(() => observer.close());
  assert.equal(observer.holding, true);
  assert.deepEqual(fake.commands.filter(m => m.method === "Fetch.enable").map(m => m.sessionId), ["S1", "S2"]);
});

test("cancelling while interception is pending ends a recording host's attach", { timeout: 5000 }, async (t) => {
  const controller = new AbortController();
  const fake = await startFakeCdp({ answer: m => {
    if (m.method !== "Fetch.enable") return false;
    controller.abort();
    return true;
  } });
  t.after(() => fake.close());
  await assert.rejects(EffectObserver.open({ sdkCdpUrl: fake.url }, effectDecider("deny"), 60_000,
    { requireRecording: true, signal: controller.signal }), { name: "AbortError" });
  await fake.closed;
});

async function requestObserver(t, decisions, answer) {
  const fake = await startFakeCdp({ answer });
  const observer = await EffectObserver.open({ sdkCdpUrl: fake.url }, effectDecider("ask", decisions));
  t.after(async () => { observer.close(); await fake.close(); });
  const request = { method: "POST", url: "https://example.test/save" };
  const pause = (id, sessionId = "S1") => fake.send({ sessionId, method: "Fetch.requestPaused", params: { requestId: id, networkId: id, request } });
  const answers = () => fake.commands.filter(c => c.params.requestId).map(c => [c.method, c.params.requestId]);
  return { fake, observer, request, pause, answers };
}

test("a standalone observer can approve or refuse a held request without a recorder", { timeout: 5000 }, async (t) => {
  const asked = [];
  const { observer, pause, answers } = await requestObserver(t, { approveEffect: async request => {
    asked.push(request.path);
    return asked.length === 1;
  } });
  pause("first");
  await observer.flush(undefined, 100);
  pause("second");
  await observer.flush(undefined, 100);
  assert.deepEqual(asked, ["/save", "/save"]);
  assert.deepEqual(answers(), [["Fetch.continueRequest", "first"], ["Fetch.failRequest", "second"]]);
});

for (const tool of ["run", "browser_upload"]) {
  test(`cancelling ${tool} during judgment refuses the request while the driver is still pending`, { timeout: 5000 }, async (t) => {
    const controller = new AbortController();
    const judging = Promise.withResolvers();
    const verdict = Promise.withResolvers();
    const answered = Promise.withResolvers();
    let asked = 0;
    const { observer, pause, answers } = await requestObserver(t, {
      judgeEffect: () => { judging.resolve(); return verdict.promise; },
      approveEffect: async () => { asked++; return true; },
    }, m => {
      if (m.params.requestId === "save") answered.resolve();
      return false;
    });
    // The driver cannot return (and the tool cannot flush) until the browser gets its answer.
    const action = async () => { pause("save"); await answered.promise; };
    const driver = { run: action, setInputFiles: action, url: async () => null };
    const rows = [];
    const port = {
      session: async () => ({ driver, effects: observer, record: {} }),
      dispatching: async () => {}, mark: async () => {}, journal: async row => { rows.push(row.held); },
    };
    const call = {
      conversationId: 1, callId: "save", redact: text => text, signal: controller.signal,
      files: { resolve: async () => ({ name: "note.txt", mime: "text/plain", bytes: new Uint8Array() }) },
    };
    const args = tool === "run" ? { code: "return 1" } : { path: "note.txt", selector: "input" };
    const pending = pageTools()[tool](args, port, call);
    await judging.promise;
    controller.abort();
    verdict.resolve(null);
    await pending;
    assert.equal(asked, 0);
    assert.deepEqual(answers(), [["Fetch.failRequest", "save"]]);
    assert.deepEqual(rows, ["pending", "denied"]);
  });
}

test("an abort applies only to its recording, including a signal already aborted at record time", { timeout: 5000 }, async (t) => {
  let asked = 0;
  const { observer, pause, answers } = await requestObserver(t, { approveEffect: async () => { asked++; return true; } });
  const journal = () => {};
  const stop = observer.record(journal, undefined, AbortSignal.abort());
  pause("cancelled");
  await observer.flush(undefined, 100);
  stop();
  const previous = new AbortController();
  const stopPrevious = observer.record(journal, undefined, previous.signal);
  const stopCurrent = observer.record(journal);
  previous.abort();
  stopPrevious();
  pause("current");
  await observer.flush(undefined, 100);
  stopCurrent();
  assert.equal(asked, 1);
  assert.deepEqual(answers(), [["Fetch.failRequest", "cancelled"], ["Fetch.continueRequest", "current"]]);
});

test("only a target with interception enabled can ask for approval", { timeout: 5000 }, async (t) => {
  let asked = 0;
  const { fake, observer, pause, answers } = await requestObserver(t, { approveEffect: async () => { asked++; return true; } });
  observer.record(() => {});
  fake.send({ method: "Target.attachedToTarget", params: {
    sessionId: "S2", targetInfo: { targetId: "T2", type: "worker", url: "https://example.test/worker.js" }, waitingForDebugger: false,
  } });
  pause("worker", "S2");
  pause("page");
  await observer.flush(undefined, 100);
  assert.equal(asked, 1);
  assert.deepEqual(answers().sort(), [["Fetch.continueRequest", "page"], ["Fetch.failRequest", "worker"]]);
});

test("a refused Fetch.enable leaves requests visible as unheld", { timeout: 5000 }, async (t) => {
  let asked = 0;
  const enabling = Promise.withResolvers();
  const { fake, observer, request, pause, answers } = await requestObserver(t, { approveEffect: async () => { asked++; return true; } }, m => {
    if (m.method !== "Fetch.enable") return false;
    enabling.resolve(m.id);
    return true;
  });
  const rows = [];
  observer.record(row => rows.push([row.requestId, row.held]));
  const id = await enabling.promise;
  assert.equal(observer.holding, false);
  fake.send({ sessionId: "S1", method: "Network.requestWillBeSent", params: { requestId: "early", request } });
  pause("early");
  fake.send({ id, error: { message: "interception unavailable" } });
  await observer.flush();
  fake.send({ sessionId: "S1", method: "Network.requestWillBeSent", params: { requestId: "seen", request } });
  pause("unexpected");
  await observer.flush(undefined, 100);
  assert.equal(observer.holding, false);
  assert.deepEqual(rows, [["early", null], ["seen", null]]);
  assert.equal(asked, 0);
  assert.deepEqual(answers(), [["Fetch.failRequest", "early"], ["Fetch.failRequest", "unexpected"]]);
  assert.equal(fake.commands.some(c => c.method === "SystemInfo.getProcessInfo"), false);
});

test("an approval belongs to the recording that opened the hold", { timeout: 5000 }, async (t) => {
  const asked = Promise.withResolvers();
  const answer = Promise.withResolvers();
  let count = 0;
  const { observer, pause, answers } = await requestObserver(t, { approveEffect: async () => { count++; asked.resolve(); return answer.promise; } });
  const stop = observer.record(() => {});
  pause("first");
  await asked.promise;
  stop();
  answer.resolve(true);
  pause("between");
  await observer.flush(undefined, 100);
  assert.equal(count, 1);
  assert.deepEqual(answers(), [["Fetch.failRequest", "first"], ["Fetch.failRequest", "between"]]);
});

test("a judgment that finishes after the request ended cannot prompt for approval", { timeout: 5000 }, async (t) => {
  const judging = Promise.withResolvers();
  const verdict = Promise.withResolvers();
  let asked = 0;
  const { fake, observer, pause } = await requestObserver(t, {
    judgeEffect: () => { judging.resolve(); return verdict.promise; },
    approveEffect: async () => { asked++; return true; },
  });
  observer.record(() => {});
  pause("first");
  await judging.promise;
  fake.send({ sessionId: "S1", method: "Network.loadingFailed", params: { requestId: "first" } });
  await observer.flush();
  verdict.resolve(null);
  pause("next");
  await observer.flush(undefined, 100);
  assert.equal(asked, 1, "only the live request sharing the judgment asks");
});

test("a request whose URL cannot be parsed is refused, not left paused; a journaling observer lets it go", async (t) => {
  const bad = "http://[not-a-host/x";
  const holding = await startFakeCdp();
  t.after(() => holding.close());
  const observer = await EffectObserver.open({ sdkCdpUrl: holding.url }, effectDecider("deny"));
  t.after(() => observer.close());
  holding.send({ sessionId: "S1", method: "Fetch.requestPaused", params: { requestId: "P1", networkId: "N1", resourceType: "Fetch", request: { method: "POST", url: bad, headers: {} } } });
  holding.send({ sessionId: "S1", method: "Fetch.requestPaused", params: { requestId: "G1", networkId: "N2", resourceType: "Fetch", request: { method: "GET", url: bad, headers: {} } } });
  for (let i = 0; i < 100 && !holding.commands.some((c) => c.method === "Fetch.failRequest"); i += 1) await settle(25);
  await observer.flush();
  const answers = holding.commands.filter((c) => /^Fetch\.(failRequest|continueRequest)$/.test(c.method)).map((c) => `${c.method} ${c.params.requestId}${c.params.errorReason ? ` ${c.params.errorReason}` : ""}`).sort();
  assert.deepEqual(answers, ["Fetch.continueRequest G1", "Fetch.failRequest P1 BlockedByClient"], "the unparseable POST is refused, the read goes through");

  const journaling = await startFakeCdp();
  t.after(() => journaling.close());
  const watching = await EffectObserver.open({ sdkCdpUrl: journaling.url }, null);
  t.after(() => watching.close());
  journaling.send({ sessionId: "S1", method: "Fetch.requestPaused", params: { requestId: "P2", networkId: "N3", resourceType: "Fetch", request: { method: "POST", url: bad, headers: {} } } });
  for (let i = 0; i < 40 && !journaling.commands.some((c) => c.method === "Fetch.continueRequest"); i += 1) await settle(25);
  assert.ok(journaling.commands.some((c) => c.method === "Fetch.continueRequest" && c.params.requestId === "P2"), "a journaling observer holds nothing");
});

test("the headers of a dial reach the browser's upgrade request, and are not sent as a subprotocol", async (t) => {
  const fake = await startFakeCdp();
  t.after(() => fake.close());
  const observer = await EffectObserver.open({ sdkCdpUrl: "ws://127.0.0.1:1/unused", dial: { url: fake.url, headers: { Authorization: "Bearer dial-token-0123456789" } } }, null);
  t.after(() => observer.close());
  assert.deepEqual(fake.upgrades, [{ authorization: "Bearer dial-token-0123456789", protocol: null }]);
});
