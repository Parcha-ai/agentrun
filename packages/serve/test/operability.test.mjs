// Running the server as an operator does: a stop inside the platform's grace, a token link that survives any token, one
// stdout line per request, run and refused credential (never a token), and the stored token printed only once.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BOX_IDS } from "../dist/place-offers.js";
import { agent, client, FAUX, follow, printed, scratch, serve, startServe, withEnv } from "./support.mjs";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const DOCKER = new URL("../docker/", import.meta.url);
const ROOT = new URL("../../../", import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A token with every character a query string bends: "+" (a space in a form), "/" and "=". */
const AWKWARD = "Ab+cD/ef=Gh+iJ/kl=Mn+oP/qr=St+uV/wx==";

/** The bin on `data`, its stdout kept; resolves once it printed its banner. */
async function bin(t, data, args = [], env = {}) {
  // A home beside the data, not this machine's: a first start counts the sessions in its home for setup's offer.
  const child = spawn(process.execPath, [CLI, "--data", data, "--port", "0", "--faux", FAUX, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: dirname(data), ...env } });
  t.after(() => child.exitCode === null && child.kill("SIGKILL"));
  const seen = { out: "", err: "" };
  child.stdout.on("data", (chunk) => (seen.out += chunk));
  child.stderr.on("data", (chunk) => (seen.err += chunk));
  await printed(child, /^Open /m);
  const base = /AGENTRUN_BASE_URL=(\S+)/.exec(seen.out)[1];
  return { child, seen, base, exited: new Promise((resolve) => child.once("exit", (code) => resolve(code))) };
}

test("the image drains within Docker's 10 s grace, and Compose gives the stop more than the drain", async () => {
  const dockerfile = await readFile(new URL("Dockerfile", DOCKER), "utf8");
  const drain = /"--drain-timeout", "(\d+)s"/.exec(dockerfile);
  assert.ok(drain, "the image's CMD names its drain");
  assert.ok(Number(drain[1]) < 10, `the image drains ${drain[1]} s`);
  const compose = await readFile(new URL("compose.yaml", ROOT), "utf8");
  const grace = /stop_grace_period: (\d+)s/.exec(compose);
  assert.ok(grace && Number(grace[1]) > Number(drain[1]), "compose's stop_grace_period is above the drain");
  const render = await readFile(new URL("render.yaml", ROOT), "utf8");
  assert.match(render, /maxShutdownDelaySeconds/, "render.yaml says how Render's grace stands");
});

test("with accounts off the token's link signs no browser in, whatever the token holds; the launch link does, and a wrong code is a 401", async (t) => {
  const data = join(await scratch(t), "agents");
  const server = await startServe({ data, port: 0, token: AWKWARD });
  t.after(() => server.close());
  const open = (query) => fetch(`${server.url}/?${query}`, { redirect: "manual" });
  for (const query of [`token=${AWKWARD}`, `token=${encodeURIComponent(AWKWARD)}`, `token=${AWKWARD.replaceAll("+", "%2B")}`]) {
    const res = await open(query);
    assert.deepEqual([res.status, res.headers.get("location"), res.headers.get("set-cookie")], [303, "/", null], query);
  }
  const launched = await open(`launch=${server.launchCode}`);
  assert.equal(launched.status, 303);
  assert.match(launched.headers.get("set-cookie") ?? "", /HttpOnly/);
  assert.equal((await open(`launch=${server.launchCode.replace(/^./, (c) => (c === "A" ? "B" : "A"))}`)).status, 401);
});

test("the printed link holds the launch code and never the token, and a token the first boot did not make is never printed", async () => {
  const { banner } = await import("../dist/print.js");
  assert.equal(typeof banner, "function", "the banner's lines come from one function");
  const made = banner({ url: "http://127.0.0.1:7340", baseUrl: "http://127.0.0.1:7340/v2", data: "/data", token: AWKWARD, source: "made", launchCode: "LAUNCH-CODE-FOR-THE-TEST" });
  assert.ok(made.includes(`AGENTRUN_API_KEY=${AWKWARD}`));
  assert.ok(made.includes("Open http://127.0.0.1:7340/?launch=LAUNCH-CODE-FOR-THE-TEST"), made.join("\n"));
  assert.ok(!made.find((line) => line.startsWith("Open "))?.includes(AWKWARD.slice(0, 8)), "the link holds no token");
  const kept = banner({ url: "http://127.0.0.1:7340", baseUrl: "http://127.0.0.1:7340/v2", data: "/data", token: AWKWARD, source: "file", launchCode: "LAUNCH-CODE-FOR-THE-TEST" });
  assert.ok(kept.includes("AGENTRUN_API_KEY=<in /data/.token>"), kept.join("\n"));
  assert.ok(kept.includes("Open http://127.0.0.1:7340/?launch=LAUNCH-CODE-FOR-THE-TEST"), kept.join("\n"));
  const env = banner({ url: "http://127.0.0.1:7340", baseUrl: "http://127.0.0.1:7340/v2", data: "/data", token: AWKWARD, source: "env" });
  for (const lines of [kept, env]) assert.ok(!lines.join("\n").includes(AWKWARD.slice(0, 8)), "no token, nor its start");
});

test("the stored token is printed on the boot that made it, and on no later one", { timeout: 60_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const first = await bin(t, data, [], { AGENTRUN_ACCOUNTS: "0" });
  const token = (await readFile(join(data, ".token"), "utf8")).trim();
  assert.ok(first.seen.out.includes(`AGENTRUN_API_KEY=${token}`));
  first.child.kill("SIGTERM");
  await first.exited;
  const second = await bin(t, data, [], { AGENTRUN_ACCOUNTS: "0" });
  assert.ok(second.seen.out.includes(`AGENTRUN_API_KEY=<in ${join(data, ".token")}>`), second.seen.out);
  assert.match(second.seen.out, /^Open http:\/\/127\.0\.0\.1:\d+\/\?launch=[A-Za-z0-9_-]{32}$/m, second.seen.out);
  assert.equal(second.seen.out.includes(token) || second.seen.out.includes(token.slice(0, 12)), false, "the second boot prints no token value");
});

const LINE = /^at=\S+ event=(boxes|harness_offers|harness_links_clean|server_id|page_guard_config|result_guard_config|cost_heal|run_listing_relist|scrubber_check|request|auth_failed|run_started|run_ended|step)( [a-z_][a-z0-9_]*=("[^"]*"|\S+))*$/;
const fields = (line) => Object.fromEntries([...line.matchAll(/([a-z_][a-z0-9_]*)=("[^"]*"|\S+)/g)].map(([, k, v]) => [k, v.replace(/^"|"$/g, "")]));

/** Waits for a line of `event`: the runner says a run's end after the run is final, so a test that saw it complete reads the log after. */
async function lineOf(lines, event) {
  for (let i = 0; i < 200 && !lines.some((line) => line.includes(` event=${event} `) || line.endsWith(` event=${event}`)); i++) await sleep(50);
}

test("one log line per request (method, path without its query, status, ms), per run start and end, and per refused credential; never a token", async (t) => {
  const lines = [];
  const server = await serve(t, { port: 0, faux: FAUX, log: (line) => lines.push(line) });
  const api = client(server.baseUrl, server.token);
  assert.equal((await api("POST", "/agents", agent("calc"))).status, 201);
  const { body: run } = await api("POST", "/agents/calc/runs", { input: { content: "What is six times seven?" } });
  await follow(api, run.run_id, ["completed"]);
  await lineOf(lines, "run_ended");
  assert.equal((await client(server.baseUrl, "wrong-token-value")("GET", "/agents")).status, 401);
  assert.equal((await client(server.baseUrl)("GET", "/runs")).status, 401);
  assert.equal((await fetch(`${server.url}/?launch=${server.token.slice(0, 20)}`)).status, 401);
  await api("GET", "/capabilities?probe=1");
  for (const line of lines) {
    assert.match(line, LINE);
    assert.ok(!line.includes(server.token) && !line.includes(server.token.slice(0, 12)) && !line.includes("wrong-token"), `no token in ${line}`);
  }
  const of = (event) => lines.filter((line) => line.includes(` event=${event} `) || line.endsWith(` event=${event}`)).map(fields);
  const requests = of("request");
  assert.ok(requests.some((r) => r.method === "GET" && r.path === "/v2/capabilities" && r.status === "200" && /^\d+$/.test(r.ms)), JSON.stringify(requests));
  assert.ok(requests.every((r) => !r.path.includes("?")), "no query");
  assert.ok(requests.some((r) => r.method === "POST" && r.path === "/agents/calc/runs".replace(/^/, "/v2") && r.status === "202"));
  assert.deepEqual(of("auth_failed").map((a) => [a.route, a.reason]), [["/v2/agents", "wrong_token"], ["/v2/runs", "no_credential"], ["/", "wrong_launch_code"]]);
  assert.deepEqual(of("run_started").map((r) => [r.run, r.agent, r.kind, r.run_outcomes_v1]), [[run.run_id, "calc", "agentic", "1"]]);
  assert.deepEqual(of("run_ended").map((r) => [r.run, r.agent, r.status, r.cost_usd, r.run_outcomes_v1]), [[run.run_id, "calc", "completed", "0", "1"]]);
  // One line at start says which boxes this server has (boxes.ts): with AGENTRUN_BOXES=none (the tests', support.mjs), none.
  assert.deepEqual(of("boxes").map((b) => [b.available, b.unavailable]), [["none", BOX_IDS.join(",")]]);
  // One line at start says whether it relisted the failed runs' listings (run-listing.ts): a new store's first start does, and has none to mark.
  assert.deepEqual(of("run_listing_relist").map((r) => [r.keyed, r.marked]), [["true", "0"]]);
  // The run's create and its queue, its step marks on the server's side (step-marks.ts).
  assert.deepEqual(of("step").map((s) => [s.run, s.step]), [[run.run_id, "run.create"], [run.run_id, "run.queued"]]);
});

test("requestLevel: a 500 or another fault says error, a 502, 503 or 504 warn, a 501 and every status under 500 none", async () => {
  const { requestLevel } = await import("../dist/print.js");
  const said = (status) => requestLevel(status).level;
  assert.deepEqual([200, 204, 301, 400, 401, 404, 409, 429, 499].map(said), Array(9).fill(undefined), "under 500: the request's own outcome");
  assert.equal(said(501), undefined, "a feature this server does not offer is the request's own reason");
  assert.deepEqual([502, 503, 504].map(said), ["warn", "warn", "warn"], "unavailable for now: an outside service, the server's stop, a busy read");
  assert.deepEqual([500, 505, 507, 599].map(said), ["error", "error", "error", "error"]);
});

test("a request the server answers 500 is said at error and one answered 503 at warn (its line's level, which ships it at that level); one answered 2xx or 4xx says no level", { timeout: 120_000 }, async (t) => {
  const { openStore } = await import("../dist/store/index.js");
  const { ApiError } = await import("../dist/errors.js");
  // The server's own store, through a double that passes every call through until `broken` names an error, then throws
  // it on any (the double of live-route.test.mjs): a read the route makes fails, and the route answers what it maps to.
  let broken;
  const guarded = (fn, self) => (...args) => {
    if (broken) throw broken();
    return fn.apply(self, args);
  };
  const breaking = async (options) => {
    const real = await openStore(options);
    const part = (value) => new Proxy(value, {
      get(target, key) {
        const inner = Reflect.get(target, key);
        if (typeof inner === "function") return guarded(inner, target);
        return inner !== null && typeof inner === "object" ? part(inner) : inner;
      },
    });
    return new Proxy(real, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value === "function") return guarded(value, target);
        return value !== null && typeof value === "object" && value !== target ? part(value) : value;
      },
    });
  };
  const lines = [];
  const server = await serve(t, { runner: false, openStore: breaking, log: (line) => lines.push(line) });
  const api = client(server.baseUrl, server.token);
  assert.equal((await api("GET", "/runs")).status, 200);
  assert.equal((await client(server.baseUrl, "wrong-token-value")("GET", "/agents")).status, 401);
  try {
    broken = () => new Error("the store is down");
    assert.equal((await api("GET", "/runs")).status, 500);
    broken = () => new ApiError("unavailable", "the store is busy; try again", { retry_after_ms: 1_000 });
    assert.equal((await api("GET", "/runs")).status, 503);
  } finally {
    broken = undefined;
  }
  const requests = () => lines.filter((line) => line.includes(" event=request ")).map(fields);
  for (let i = 0; i < 100 && requests().filter((r) => r.path === "/v2/runs").length < 3; i++) await sleep(20);
  const said = requests().map((r) => [r.method, r.path, r.status, r.level]);
  assert.deepEqual(said.filter(([, path]) => path === "/v2/runs"), [["GET", "/v2/runs", "200", undefined], ["GET", "/v2/runs", "500", "error"], ["GET", "/v2/runs", "503", "warn"]], JSON.stringify(said));
  assert.deepEqual(said.filter(([, path]) => path === "/v2/agents"), [["GET", "/v2/agents", "401", undefined]], "a refused credential is the caller's doing: no level");
});

test("a harness install that fails on its own says level=error; one the server's stop cuts says it failed with no level", { timeout: 120_000 }, async (t) => {
  withEnv(t, { ANTHROPIC_API_KEY: "not-a-secret" });
  // The installer of a harness that installs on first use (claude-agent), which an agent's save starts: one that fails
  // at once, as npm exiting 1 does, then one that holds until the server's stop aborts it, as npm's SIGTERM ends it.
  const installed = (installer) => async () => {
    const lines = [];
    const served = await serve(t, { faux: undefined, harnesses: false, runner: false, harnessInstall: installer, log: (line) => lines.push(line) });
    assert.equal((await served.api("POST", "/agents", agent("claude", { harness: "claude-agent", model: "anthropic/claude-haiku-5-5" }))).status, 201);
    return { served, failed: () => lines.filter((line) => line.includes(" event=harness_install_failed ")).map(fields) };
  };
  const failing = await installed(async () => { throw new Error("npm exited 1: E404"); })();
  for (let i = 0; i < 200 && !failing.failed().length; i++) await sleep(20);
  assert.deepEqual(failing.failed().map((f) => [f.harness, f.level]), [["claude-agent", "error"]], "a failed install is the server's trouble");
  let began;
  const asked = new Promise((resolve) => (began = resolve));
  const holding = await installed((_entry, _dir, _pins, signal) => new Promise((_, reject) => {
    began();
    signal.addEventListener("abort", () => reject(new Error("the server stopped, and npm with it")), { once: true });
  }))();
  await asked;
  await holding.served.stop();
  for (let i = 0; i < 200 && !holding.failed().length; i++) await sleep(20);
  assert.deepEqual(holding.failed().map((f) => [f.harness, f.level]), [["claude-agent", undefined]], "an install the stop cut is no failure of the server's");
});

test("AGENTRUN_LOG=quiet keeps the boxes, harness offers, page guard, start relist, run and refused-credential lines and omits requests", async (t) => {
  withEnv(t, { AGENTRUN_LOG: "quiet" });
  const lines = [];
  const server = await serve(t, { port: 0, faux: FAUX, log: (line) => lines.push(line) });
  const api = client(server.baseUrl, server.token);
  await api("POST", "/agents", agent("calc"));
  const { body: run } = await api("POST", "/agents/calc/runs", { input: { content: "What is six times seven?" } });
  await follow(api, run.run_id, ["completed"]);
  await lineOf(lines, "run_ended");
  await client(server.baseUrl)("GET", "/runs");
  await lineOf(lines, "scrubber_check");
  const events = lines.map((line) => fields(line).event);
  // The start's relist line comes from the lister's first pass, which runs beside the requests: it is there once, wherever it falls.
  assert.equal(events.filter((event) => event === "run_listing_relist").length, 1, "one start relist line");
  // A run's step marks stay too: they are its timeline (step-marks.ts), not per-request noise.
  // The start's scrubber check (scrubber-check.ts) runs after the start, so its line lands wherever it finishes: once, ok.
  assert.deepEqual(lines.filter((line) => fields(line).event === "scrubber_check").map((line) => fields(line).ok), ["true"], "one scrubber check, ok");
  assert.deepEqual(lines.map(fields).filter((row) => row.event === "harness_links_clean").map((row) => row.harness).sort(), ["claude-agent", "codex"]);
  assert.deepEqual(events.filter((event) => event !== "run_listing_relist" && event !== "scrubber_check" && event !== "harness_links_clean"), ["boxes", "harness_offers", "server_id", "page_guard_config", "result_guard_config", "step", "step", "run_started", "run_ended", "auth_failed"]);
});

test("a server says its id at each start: the one its store keeps, the same after a restart", async (t) => {
  const data = await scratch(t);
  const said = [];
  for (let start = 0; start < 2; start++) {
    const lines = [];
    const server = await serve(t, { port: 0, faux: FAUX, data, log: (line) => lines.push(line) });
    said.push(lines.map(fields).filter((row) => row.event === "server_id").map((row) => row.server));
    await server.close();
  }
  assert.match(said[0][0], /^[0-9a-f]{12}$/);
  assert.deepEqual(said, [[said[0][0]], [said[0][0]]]);
});

test("the bin writes the log lines to stdout", { timeout: 60_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const server = await bin(t, data);
  await fetch(`${server.base}/capabilities`);
  for (let i = 0; !/ event=request method=GET path=\/v2\/capabilities status=200 /.test(server.seen.out); i++) {
    assert.ok(i < 100, server.seen.out);
    await sleep(50);
  }
});

test("the bin's runner prints one run_started and one run_ended on stdout for a run",{ timeout: 60_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const server = await bin(t, data, [], { AGENTRUN_ACCOUNTS: "0" });
  const api = client(server.base, (await readFile(join(data, ".token"), "utf8")).trim());
  assert.equal((await api("POST", "/agents", agent("calc"))).status, 201);
  const { body: run } = await api("POST", "/agents/calc/runs", { input: { content: "What is six times seven?" } });
  await follow(api, run.run_id, ["completed"]);
  for (let i = 0; !/ event=run_ended /.test(server.seen.out); i++) {
    assert.ok(i < 100, server.seen.out);
    await sleep(50);
  }
  const of = (event) => server.seen.out.split("\n").filter((line) => line.includes(` event=${event} `)).map(fields);
  assert.deepEqual(of("run_started").map((r) => [r.run, r.agent, r.kind]), [[run.run_id, "calc", "agentic"]]);
  assert.deepEqual(of("run_ended").map((r) => [r.run, r.status]), [[run.run_id, "completed"]]);
});

test("compose: every command the docs give works in a fresh shell (DOCKER_GID goes to .env once, before the first), and another port takes AGENTRUN_PUBLIC_URL with it", async () => {
  const compose = await readFile(new URL("compose.yaml", ROOT), "utf8");
  // The link's default names the default port (a loopback address with a variable port is refused by the key gate's
  // loopback rule), so the README says to set AGENTRUN_PUBLIC_URL with AGENTRUN_PORT.
  assert.match(compose, /AGENTRUN_PUBLIC_URL: "\$\{AGENTRUN_PUBLIC_URL:-http:\/\/127\.0\.0\.1:7340\/\}"/);
  assert.match(await readFile(new URL("packages/serve/README.md", ROOT), "utf8"), /`AGENTRUN_PORT`; set `AGENTRUN_PUBLIC_URL` with it, so the printed link names that port/);
  // compose.yaml needs DOCKER_GID to be read at all (group_add's ${DOCKER_GID:?}): a value given to one command alone
  // leaves every later one, `docker compose logs` included, unable to read it.
  // The root README points at deploy/compose.yaml (no Docker socket, so no DOCKER_GID); only these two give the root
  // compose file's commands.
  for (const [name, text] of [["compose.yaml", compose], ["packages/serve/README.md", await readFile(new URL("packages/serve/README.md", ROOT), "utf8")]]) {
    const commands = text.split("\n").map((line) => line.replace(/^[#\s]*/, "")).filter((line) => /^(echo .*DOCKER_GID|DOCKER_GID=|docker compose )/.test(line));
    assert.ok(commands.length >= 2, `${name} gives its compose commands: ${JSON.stringify(commands)}`);
    assert.ok(!commands.some((line) => /^DOCKER_GID=.* docker compose/.test(line)), `${name}: no DOCKER_GID given to one command alone`);
    assert.match(commands[0], /^echo "DOCKER_GID=\$\(stat -c %g \/var\/run\/docker\.sock\)" >> \.env$/, `${name}: the first writes DOCKER_GID to .env`);
  }
});
