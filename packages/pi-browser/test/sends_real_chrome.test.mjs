// The send watch (core/sends.ts) on a real Chrome (CHROME_PATH, or /usr/bin/google-chrome; skipped without one, failed
// instead under AGENTRUN_REQUIRE_LOCAL_CHROME=1), driven by the raw-CDP driver whose actions mark the agent's input
// (DriverOptions.input), on a page served from a local server that records what reaches it. A send is an agent action
// followed by a request that is not a GET (a form's POST, an XHR, a fetch), same site included, one per action; a page's
// timer, a beacon and a GET are not. A meter that refuses fails the send before it leaves, and GETs still go.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { cdpDriver } from "../dist/driver/cdp.js";
import { SendWatch } from "../dist/core/sends.js";
import { CHROME, NO_CHROME } from "./fixtures/local-chrome.mjs";
import { scratch } from "./fixtures/scratch.mjs";

const PAGE = `<!doctype html><title>Board</title><h1>Board</h1>
<form method="post" action="/submit"><input name="text" aria-label="Message" value="hi"><button>Post</button></form>
<button onclick="fetch('/api', { method: 'POST', body: 'x' })">Like</button>
<button onclick="for (let i = 0; i < 3; i++) fetch('/many', { method: 'POST', body: String(i) })">Follow all</button>
<button onclick="navigator.sendBeacon('/beacon', 'x')">Seen</button>
<button onclick="fetch('/data')">Refresh</button>
<button onclick="setTimeout(() => fetch('/late', { method: 'POST' }), 6000)">Later</button>
<a href="/next">Next page</a>`;

/** A server of PAGE that records each request's method and path. */
async function site(t) {
  const hits = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      if (req.url === "/" || req.url === "/next") { res.setHeader("content-type", "text/html"); res.end(req.url === "/" ? PAGE : "<title>Next</title><p>next</p>"); }
      else if (req.url === "/submit") { res.setHeader("content-type", "text/html"); res.end("<title>Posted</title><p>posted</p>"); }
      else res.end("ok");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }), { timeout: 30_000 });
  const seen = (hit) => hits.filter((one) => one === hit).length;
  const until = async (ready, what, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (ready()) return;
    throw new Error(`${what}: not within ${ms} ms; the server saw ${JSON.stringify(hits)}`);
  };
  return { url: `http://127.0.0.1:${server.address().port}`, hits, seen, until };
}

/** A real Chrome on `url`, headless with its sandbox on and its debugging port on loopback; its DevTools URL. */
async function chromeOn(t, url) {
  const root = await scratch(t, "sends-", "/tmp");
  const profile = path.join(root, "profile");
  const tmp = path.join(root, "t");
  await mkdir(tmp);
  const chrome = spawn(CHROME, ["--headless=new", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", url], { stdio: "ignore", detached: true, env: { ...process.env, TMPDIR: tmp } }); // key-gate: loopback-rule a test Chrome's DevTools socket
  t.after(async () => {
    try { process.kill(-chrome.pid, "SIGKILL"); } catch { /* gone */ }
    await new Promise((resolve) => (chrome.exitCode !== null || chrome.signalCode !== null ? resolve() : chrome.once("exit", resolve)));
  }, { timeout: 30_000 });
  let port;
  let browserPath;
  for (const end = Date.now() + 20_000; Date.now() < end && !port; await new Promise((r) => setTimeout(r, 100))) {
    const [p, b] = (await readFile(path.join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n");
    if (/^\d+$/.test(p ?? "") && b) [port, browserPath] = [Number(p), b.trim()];
  }
  assert.ok(port, "Chrome opened its debugging port");
  return `ws://127.0.0.1:${port}${browserPath}`; // key-gate: loopback-rule a test Chrome's DevTools socket
}

/** The watch over `meter` and the driver whose actions it is told of, on the page loaded. */
async function driven(t, server, meter) {
  const devtools = await chromeOn(t, `${server.url}/`);
  await server.until(() => server.seen("GET /") > 0, "the page loaded");
  const watch = await SendWatch.open({ sdkCdpUrl: devtools }, meter);
  t.after(() => watch.close(), { timeout: 30_000 });
  const driver = await cdpDriver()({ sdkCdpUrl: devtools }, undefined, { batchTimeoutMs: 60_000, input: () => watch.input() });
  t.after(() => driver.close(), { timeout: 30_000 });
  const ids = async () => {
    const shot = await driver.snapshot();
    return (role, name) => {
      const found = new RegExp(`\\[(\\d+-\\d+)\\] ${role} "${name}"`).exec(shot);
      assert.ok(found, `the snapshot shows a ${role} "${name}":\n${shot}`);
      return found[1];
    };
  };
  const click = async (role, name) => driver.run({ actions: [{ op: "click", id: (await ids())(role, name) }] });
  return { watch, driver, click };
}

/** A meter that records each host it is asked of and refuses past `most` (none: never). */
const meterOf = (holds, most = Infinity) => {
  const asked = [];
  return { asked, meter: { holds, admit: async ({ host }) => { asked.push(host); return asked.length > most ? "The send was not made." : undefined; } } };
};

test("a real Chrome, a meter that never refuses: a click's POSTs are sends, same site included, one per click; a timer's POST, a beacon and a GET are not", { skip: NO_CHROME, timeout: 120_000 }, async (t) => {
  const server = await site(t);
  const { asked, meter } = meterOf(false);
  const { watch, click } = await driven(t, server, meter);

  // An XHR POST to the page's own site, after a click: one send.
  await click("button", "Like");
  await server.until(() => server.seen("POST /api") === 1, "the like reached the server");
  await watch.settled();
  assert.deepEqual(asked, ["127.0.0.1"], "the same-site POST after a click is one send, its host alone");

  // One click that starts three POSTs is one send.
  await click("button", "Follow all");
  await server.until(() => server.seen("POST /many") === 3, "the three follows reached the server");
  await watch.settled();
  assert.equal(asked.length, 2, "three POSTs of one click are one send");

  // A beacon after a click, and a GET fetch after a click, are no sends.
  await click("button", "Seen");
  await server.until(() => server.seen("POST /beacon") === 1, "the beacon reached the server");
  await click("button", "Refresh");
  await server.until(() => server.seen("GET /data") === 1, "the refresh reached the server");
  await watch.settled();
  assert.equal(asked.length, 2, "a beacon and a GET are not sends");

  // A POST the page makes on a timer, long after the click that set it: no action precedes it, so it is no send.
  await click("button", "Later");
  await server.until(() => server.seen("POST /late") === 1, "the timer's POST reached the server", 20_000);
  await watch.settled();
  assert.equal(asked.length, 2, "a timer's POST with no action before it is not a send");

  // A form's POST after a click: one send; a meter that never refuses lets every send through, and a GET link is no send.
  await click("button", "Post");
  await server.until(() => server.seen("POST /submit") === 1, "the form's POST reached the server");
  await watch.settled();
  assert.equal(asked.length, 3, "the form's POST is a send");
  assert.deepEqual(watch.told(), [], "nothing is told: nothing was refused");
});

test("a real Chrome, a meter that refuses past two sends: the third is failed before it leaves and its words are told; a GET after a click still goes, and so does the next GET link", { skip: NO_CHROME, timeout: 120_000 }, async (t) => {
  const server = await site(t);
  const { asked, meter } = meterOf(true, 2);
  const { watch, driver, click } = await driven(t, server, meter);

  await click("button", "Like");
  await server.until(() => server.seen("POST /api") === 1, "the first like reached the server");
  await click("button", "Like");
  await server.until(() => server.seen("POST /api") === 2, "the second like reached the server");
  await watch.settled();
  assert.deepEqual(watch.told(), [], "two sends, none refused");

  // The third: refused, so the server never sees it.
  await click("button", "Like");
  await watch.settled();
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(asked.length, 3, "the third was weighed");
  assert.equal(server.seen("POST /api"), 2, "the refused send never reached the server");
  assert.deepEqual(watch.told(), ["The send was not made."], "its words are kept for the model, once");

  // A GET after a click still goes: reading is never held.
  await click("button", "Refresh");
  await server.until(() => server.seen("GET /data") === 1, "the refresh reached the server");
  await click("link", "Next page");
  await server.until(() => server.seen("GET /next") === 1, "the link's page reached the server");
  await watch.settled();
  assert.equal(asked.length, 3, "GETs are never weighed");

  // A lost watch counts nothing: the next input action is not done (a goto back to the board is no input).
  await driver.run({ actions: [{ op: "goto", url: `${server.url}/` }] });
  watch.close();
  await assert.rejects(click("button", "Like"), /send watch was lost, so this action was not done/);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(server.seen("POST /api"), 2, "nothing was sent");
});
