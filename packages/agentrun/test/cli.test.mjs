// `npx @parcha/agentrun agents list`: the server's API from the terminal, against a server started with a faux model on
// loopback. The CLI finds the server and its token through DIR/.server.json, prints the response's JSON, exits by what
// happened, and never prints the token.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { dropping, scratch as scratchOf, server } from "./support.mjs";

const BIN = new URL("../bin/agentrun.mjs", import.meta.url).pathname;
const ROOT = new URL("../../../", import.meta.url).pathname;
const GENERATOR = join(ROOT, "scripts", "generate-clients.mjs");
const TABLE = join(ROOT, "packages", "agentrun", "lib", "commands.generated.mjs");

const scratch = () => scratchOf("cli");

/** The server on DIR/data with a faux model (support.mjs server). */
const serve = (t, dir, env) => server(t, { data: join(dir, "data"), env, faux: 'export default (context, faux) => faux.message("The answer is 42.");\n' });

/** A loopback HTTP server that records every request under its own random path prefix (part of `base`; a request's `url`
 *  is recorded without it) and answers with `answer(request)`: [status, type, bytes]. Anything else, such as another
 *  test's late retry to a port this one now holds, is a 404, neither answered nor recorded. */
async function listener(t, answer = () => [200, "application/json", "{}"]) {
  const requests = [];
  const prefix = `/${randomBytes(8).toString("hex")}`;
  const server = createHttpServer((req, res) => {
    if (!req.url.startsWith(`${prefix}/`)) return void res.writeHead(404).end();
    req.url = req.url.slice(prefix.length);
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const request = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
      requests.push(request);
      const [status, type, bytes] = answer(request);
      res.writeHead(status, type ? { "content-type": type } : {}).end(bytes);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  return { base: `http://127.0.0.1:${server.address().port}${prefix}/v2`, requests };
}

/** The CLI in a child process, without blocking this one (a listener here answers it); killed after `timeout` ms, its
 *  code then null. */
function run(env, args, { input, extra = {}, timeout } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"], timeout, killSignal: "SIGKILL" });
    const out = [];
    let err = "";
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.stdin.end(input);
    child.on("close", (code) => resolve({ code, bytes: Buffer.concat(out), out: Buffer.concat(out).toString("utf8"), err }));
  });
}

/** The CLI run to its end, blocking this process (spawnSync), its output kept in `seen`. `.beside` runs it without
 *  blocking, for a call that reaches a listener in this process. */
function cliOf(env, seen) {
  const beside = async (args, options) => {
    const done = await run(env, args, options);
    seen.push(done.out, done.err);
    return done;
  };
  return Object.assign((args, { input, extra = {} } = {}) => {
    // maxBuffer: `server openapi` prints the whole document, past spawnSync's 1 MiB default.
    const run = spawnSync(process.execPath, [BIN, ...args], { env: { ...env, ...extra }, input, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    // A spawn that failed (a timeout, or output past maxBuffer: the CLI killed, its stdout cut short) is the test's failure,
    // never a short answer read as the CLI's.
    assert.ifError(run.error);
    seen.push(run.stdout, run.stderr);
    return { code: run.status, out: run.stdout, err: run.stderr, json: () => JSON.parse(run.stdout) };
  }, { beside });
}

for (const [args, expected, helpArgs] of [
  [["claude", "--taks", "hi"], "agentrun claude has no flag --taks. Did you mean --task? agentrun claude --help lists its flags."],
  [["claude", "--modell", "x", "--task", "hi"], "agentrun claude has no flag --modell. agentrun claude --help lists its flags."],
  [["claude", "--task"], "agentrun claude: --task needs a value."],
  [["runs", "message", "r1", "--content", "- first point"], 'agentrun runs message: --content needs a value. One that begins with a dash is written --content="-...".'],
  [["runs", "wait", "--time=5"], "agentrun runs wait has no flag --time. Did you mean --timeout? agentrun runs wait --help lists its flags."],
  [["api", "--he"], "agentrun api has no flag --he. agentrun api --help lists its flags."],
  ...["claude", "pi", "grok", "muse"].map((name) => [
    [name, "hello"],
    `agentrun ${name} takes no arguments. For a first message, use --task "...".`,
  ]),
  [["runs", "get", "one", "two"], 'agentrun runs get RUN_ID takes 1 argument, given 2.', ["runs", "get"]],
  // An unquoted header: its value arrives as words of its own, and none of them is said again.
  [["api", "GET", "/runs", "--header", "X-Sample:", "first", "second"], "Usage: agentrun api METHOD PATH [--body JSON|@FILE|-] [--header 'NAME: VALUE']...; PATH starts with /, and a header is one quoted word"],
  [["login", "sample"], "agentrun login takes no arguments, given 1.", ["login"]],
  [["login", "--share", "https://example.test", "--", "first", "second"], "agentrun login takes no arguments, given 2.", ["login"]],
]) {
  test(`usage error before any request: ${args.join(" ")}`, async (t) => {
    const { env } = scratch();
    const { base, connections } = await dropping(t);
    const target = { ...env, AGENTRUN_BASE_URL: base };
    const help = helpArgs ? (await run(target, [...helpArgs, "--help"])).out + "\n" : "";
    const { code, out, err } = await run(target, args);
    assert.equal(connections(), 0);
    assert.equal(code, 2);
    assert.equal(out, "");
    assert.equal(err, `${help}${expected}\n`);
  });
}

test("codex forwards words and flags after -- and accepts short and negated help", async () => {
  const { runLocal } = await import("../lib/cli.mjs");
  const { LOCAL } = await import("../lib/local.mjs");
  const entry = LOCAL.find((item) => item.command[0] === "codex");
  const run = ({ args, values }) => {
    assert.deepEqual(args, ["resume", "--last"]);
    assert.equal(values.help, false);
    return 0;
  };
  assert.equal(await runLocal({ ...entry, run }, ["codex", "-h", "--no-help", "--", "resume", "--last"], {}, process), 0);
});

test("API commands identify the CLI and preserve an explicit User-Agent", async (t) => {
  const { env } = scratch(t);
  const { base, requests } = await listener(t);
  const target = { ...env, AGENTRUN_BASE_URL: base, AGENTRUN_API_KEY: randomBytes(18).toString("hex") };
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

  assert.equal((await run(target, ["agents", "list"])).code, 0);
  assert.equal((await run(target, ["api", "GET", "/agents", "--header", "User-Agent: custom-cli/1"])).code, 0);
  assert.deepEqual(requests.map((request) => request.headers["user-agent"]), [`agentrun-cli/${version}`, "custom-cli/1"]);
});

test("a list's flag given twice sends both values, in order; another flag given twice sends its last, and a comma stays in its value", async (t) => {
  const { env } = scratch(t);
  const { base, requests } = await listener(t);
  const target = { ...env, AGENTRUN_BASE_URL: base, AGENTRUN_API_KEY: randomBytes(18).toString("hex") };

  const rest = await run(target, ["runs", "rest", "--run", "run-2", "--run", "run-1"]);
  assert.equal(rest.code, 0, rest.err);
  assert.equal((await run(target, ["runs", "rest", "--run", "a,b"])).code, 0);
  assert.equal((await run(target, ["runs", "list", "--limit", "5", "--limit", "2", "--cursor", "c,d"])).code, 0);
  assert.deepEqual(requests.map((request) => request.url), ["/v2/runs/rest?run=run-2&run=run-1", "/v2/runs/rest?run=a%2Cb", "/v2/runs?limit=2&cursor=c%2Cd"]);
  assert.match((await run(target, ["runs", "rest", "--help"])).out, /--run STRING .*Give the flag once for each value: all are sent, in the order given\./);
});

test("computers start --wait is its body's wait field, sent once: never the run wait that runs start --wait adds", async (t) => {
  const { env } = scratch(t);
  const { base, requests } = await listener(t, () => [201, "application/json", JSON.stringify({ id: "computer-1", provider: "faux-desktop", kind: "desktop" })]);
  const target = { ...env, AGENTRUN_BASE_URL: base, AGENTRUN_API_KEY: randomBytes(18).toString("hex") };
  const done = await run(target, ["computers", "start", "--kind", "desktop", "--wait"]);
  assert.equal(done.code, 0, done.err);
  assert.equal(JSON.parse(done.out).id, "computer-1", done.out);
  assert.deepEqual(requests.map((one) => [one.method, one.url, JSON.parse(one.body.toString("utf8"))]), [["POST", "/v2/computers/held", { kind: "desktop", wait: true }]]);
});

test("CLI capture API commands resolve their documented noun and verb through the public bin", async (t) => {
  const { env } = scratch(t);
  const server = await listener(t, () => [200, "application/json", '{"received":true}']);
  const reference = readFileSync(new URL("../skills/agentrun-cli/references/commands.md", import.meta.url), "utf8");
  const token = "capture-command-test-token";
  const cases = [
    { verb: "enroll", method: "POST", path: "/connections", body: { runtime: "codex", project: "/fixture/project" } },
    { verb: "list", method: "GET", path: "/connections" },
    { verb: "revoke", method: "DELETE", path: "/connections/connection-1", args: ["connection-1"] },
    { verb: "start", method: "POST", path: "/connections/connection-1/runs", args: ["connection-1"],
      body: { session_id: "session-1", turn_id: "turn-1", input: "Review the report.", instructions: "Keep it brief.", policy_complete: true },
      flags: ["--idempotency-key", "source-turn-1"] },
    { verb: "get", method: "GET", path: "/runs/run-1", args: ["run-1"] },
    { verb: "events", method: "POST", path: "/runs/run-1/events", args: ["run-1"],
      body: { sequence: 1, events: [{ type: "message", role: "user", text: "Review the report." }] } },
    { verb: "complete", method: "POST", path: "/runs/run-1/complete", args: ["run-1"],
      body: { status: "completed", answer: "Report ready.", evidence_complete: true } },
  ];
  for (const example of cases) await t.test(example.verb, async () => {
    const args = ["cli-learning", example.verb, ...(example.args ?? []), ...(example.flags ?? []),
      ...(example.body ? ["--body", JSON.stringify(example.body)] : []), "--base-url", server.base];
    const before = server.requests.length;
    const result = await run(env, args, { extra: { AGENTRUN_API_KEY: token }, timeout: 10_000 });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(JSON.parse(result.out), { received: true });
    assert.equal(server.requests.length, before + 1, "one API request, with no local installer dispatch");
    const request = server.requests.at(-1);
    assert.equal(request.method, example.method);
    assert.equal(request.url, `/v2/cli-learning${example.path}`);
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.equal(request.headers["idempotency-key"], example.verb === "start" ? "source-turn-1" : undefined);
    assert.deepEqual(request.body.length ? JSON.parse(request.body.toString()) : undefined, example.body);
    assert.doesNotMatch(result.out + result.err, new RegExp(token));
    assert.ok(reference.includes(`### \`agentrun cli-learning ${example.verb}${example.args ? " " : "`"}`), "the generated reference advertises the invocation tested");
  });
});

test("demo: the CLI creates an agent, starts a capped run, reads it, lists runs and sends it a message, the token never in its output", { timeout: 120_000 }, async (t) => {
  const { dir, env } = scratch(t);
  const server = await serve(t, dir, env);
  const record = join(server.data, ".server.json");
  assert.equal(statSync(record).mode & 0o777, 0o600);
  assert.equal(statSync(server.data).mode & 0o777, 0o700);
  const written = JSON.parse(readFileSync(record, "utf8"));
  assert.deepEqual(Object.keys(written).sort(), ["base_url", "pid", "token_file"]);
  assert.equal(written.pid, server.child.pid);
  assert.equal(written.token_file, join(server.data, ".token"));
  assert.match(written.base_url, /^http:\/\/127\.0\.0\.1:\d+\/v2$/);

  const seen = [readFileSync(record, "utf8")];
  const cli = cliOf(env, seen);
  const data = ["--data", server.data];
  writeFileSync(join(dir, "agent.json"), JSON.stringify({ definition: { id: "demo", version: 1, name: "demo", instructions: "Answer.", skills: [], tools: [] } }));

  const created = cli(["--data", server.data, "agents", "create", "--body", `@${join(dir, "agent.json")}`]);
  assert.equal(created.code, 0, created.err);
  assert.equal(created.json().agent_id, "demo");
  assert.equal(created.out.trim().split("\n").length, 1, "one line when piped");

  // A home file comes back byte for byte, JSON or not.
  for (const [name, text] of [["odd.json", '{"a":   1,\n "n": 9007199254740993}\n'], ["bad.json", "{not json"]]) {
    writeFileSync(join(dir, name), text);
    const wrote = cli(["home", "write", "demo", `notes/${name}`, "--body", `@${join(dir, name)}`, ...data]);
    assert.equal(wrote.code, 0, wrote.err);
    const read = cli(["home", "read", "demo", `notes/${name}`, ...data]);
    assert.deepEqual([read.code, read.out], [0, text], read.err);
  }

  const listed = cli(["agents", "list", ...data]);
  assert.equal(listed.code, 0, listed.err);
  assert.deepEqual(listed.json().agents.map((a) => a.agent_id), ["demo"]);

  const started = cli(["runs", "start", "demo", "--max-cost-usd", "2", "--body", '{"input":{"content":"What is the answer?"},"max_cost_usd":9}', ...data]);
  assert.equal(started.code, 0, started.err);
  const run = started.json();
  assert.equal(run.cost.cap_usd, 2, "the flag wins over the body's field");

  let got;
  for (let i = 0; ; i++) {
    got = cli(["runs", "get", run.run_id, ...data]);
    assert.equal(got.code, 0, got.err);
    if (got.json().status === "completed") break;
    assert.ok(i < 100, `the run completed: ${got.out}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  assert.equal(got.json().run_id, run.run_id);

  const runs = cli(["runs", "list", "--agent", "demo", "--limit", "5", ...data]);
  assert.equal(runs.code, 0, runs.err);
  assert.deepEqual(runs.json().runs.map((r) => r.run_id), [run.run_id]);

  const message = cli(["runs", "message", run.run_id, "--content", "And again?", ...data]);
  assert.equal(message.code, 0, message.err);
  assert.equal(message.json().run_id, run.run_id);

  const raw = cli(["api", "GET", "/health", ...data]);
  assert.deepEqual([raw.code, raw.json().status], [0, "ok"]);
  // The webhook holds its signing secret, which only the owner's signed-in session writes or removes: the API token is
  // refused, exit 4, in the server's words.
  const deleted = cli(["webhook", "delete", ...data]);
  assert.deepEqual([deleted.code, deleted.out, JSON.parse(deleted.err).error.code], [4, "", "forbidden"], deleted.err);

  // 1: the server refused, its error JSON on stderr.
  const missing = cli(["runs", "get", "no-such-run", ...data]);
  assert.deepEqual([missing.code, missing.out, JSON.parse(missing.err).error.code], [1, "", "not_found"]);
  // 2: bad usage, nothing sent.
  for (const args of [["runs", "get"], ["runs", "start", "demo", "--max-cost-usd", "two"], ["runs", "bogus"], ["agents", "list", "--no-such-flag"], ["runs", "start", "demo", "--body", "{not json"]]) {
    assert.equal(cli([...args, ...data]).code, 2, args.join(" "));
  }
  // A body that carries a secret is never taken from the command line. Saving a key is the owner's, in the console: the
  // CLI has no verb for it, and a raw call refuses an inline body.
  const inline = cli(["tool-keys", "save", "exa", "--body", '{"values":{"EXA_API_KEY":"not-a-secret"}}', ...data]);
  assert.equal(inline.code, 2);
  assert.match(inline.err, /has no verb save/);
  const rawInline = cli(["api", "PUT", "/settings/tool-keys/exa", "--body", '{"values":{"EXA_API_KEY":"not-a-secret"}}', ...data]);
  assert.equal(rawInline.code, 2);
  for (const run of [inline, rawInline]) assert.ok(!`${run.out}${run.err}`.includes("not-a-secret"), "the refused value is in no output");
  // An MCP sign-in starts only in the owner's browser: no command for it. Its route may carry a pre-registered client's
  // secret, so a raw call to it never takes its body from the command line either.
  const oauthCommand = cli(["mcp-servers", "oauth-start", "docs", "--body", '{"url":"https://mcp.example.com/mcp","client_id":"app","client_secret":"not-a-secret"}', ...data]);
  assert.equal(oauthCommand.code, 2, oauthCommand.err);
  assert.match(oauthCommand.err, /has no verb oauth-start/);
  const oauthRaw = cli(["api", "POST", "/settings/mcp-servers/docs/oauth/start", "--body", '{"url":"https://mcp.example.com/mcp","client_id":"app","client_secret":"not-a-secret"}', ...data]);
  assert.equal(oauthRaw.code, 2, oauthRaw.err);
  for (const run of [oauthCommand, oauthRaw]) assert.ok(!`${run.out}${run.err}`.includes("not-a-secret"), "the refused value is in no output");
  // 3: nothing answers.
  const nobody = await dropping(t);
  const unreachable = await cli.beside(["agents", "list", "--base-url", nobody.base], { extra: { AGENTRUN_API_KEY: "fake-test-key" } });
  assert.equal(unreachable.code, 3, unreachable.err);
  assert.match(unreachable.err, /Cannot reach the server at .+ \(UND_ERR_SOCKET\)/);
  const reached = nobody.connections();
  assert.ok(reached >= 1, "the request reached the listener");
  // 4: no token for a server named by URL, and a token the server refuses.
  const noToken = cli(["agents", "list", "--base-url", written.base_url]);
  assert.equal(noToken.code, 4);
  assert.match(noToken.err, /AGENTRUN_API_KEY/);
  const wrong = cli(["agents", "list", ...data], { extra: { AGENTRUN_API_KEY: "fake-test-key" } });
  assert.notEqual(server.token, "fake-test-key");
  assert.equal(wrong.code, 4);
  // The local server's token is never sent to another address.
  const elsewhere = await cli.beside(["agents", "list", "--base-url", nobody.base, ...data]);
  assert.equal(elsewhere.code, 4, elsewhere.err);
  assert.equal(nobody.connections(), reached, "nothing was sent to the other address");

  for (const text of seen) assert.ok(!text.includes(server.token), "no output holds the token");
  server.child.kill("SIGTERM");
  assert.equal(await server.exited, 0);
  assert.equal(existsSync(record), false, "a clean exit removes DIR/.server.json");
});

test("a stale DIR/.server.json is said plainly, exit 3; a server started with its token in the environment needs AGENTRUN_API_KEY, exit 4", async (t) => {
  const { dir, env } = scratch(t);
  const cli = cliOf(env, []);
  const record = join(dir, ".server.json");
  const nobody = await dropping(t);
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(record, JSON.stringify({ base_url: nobody.base, pid: gone, token_file: join(dir, ".token") }), { mode: 0o600 });
  writeFileSync(join(dir, ".token"), "ar_local_test_token_0123456789abcdef\n", { mode: 0o600 });
  const dead = cli(["agents", "list", "--data", dir]);
  assert.equal(dead.code, 3);
  assert.equal(dead.err, `The server recorded in ${record} (pid ${gone}) is not running; start it with \`npx @parcha/agentrun\` or set AGENTRUN_BASE_URL.\n`);
  assert.equal(nobody.connections(), 0, "a dead pid is said before anything is sent");
  // A pid that is alive (another process took it) but no server answers at the address: the same.
  writeFileSync(record, JSON.stringify({ base_url: nobody.base, pid: process.pid, token_file: join(dir, ".token") }));
  const silent = await cli.beside(["agents", "list", "--data", dir]);
  assert.equal(silent.code, 3, silent.err);
  assert.match(silent.err, /is not running/);
  assert.ok(nobody.connections() >= 1, "the request reached the listener");
  writeFileSync(record, JSON.stringify({ base_url: nobody.base, pid: process.pid }));
  const envToken = cli(["agents", "list", "--data", dir]);
  assert.equal(envToken.code, 4);
  assert.match(envToken.err, /set AGENTRUN_API_KEY/);
  for (const run of [dead, silent, envToken]) assert.ok(!run.err.includes("ar_local_test_token"));
});

test("help: agentrun help lists the commands, a noun lists its verbs, a command's --help its arguments; --help alone is the launcher's", (t) => {
  const { env } = scratch(t);
  const cli = cliOf(env, []);
  const help = cli(["help"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /^ {2}runs +.*\bstart\b/m);
  assert.match(help.out, /^ {2}codex +/m);
  assert.match(help.out, /^ {2}claude +/m);
  assert.match(help.out, /^ {2}pi +/m);
  assert.doesNotMatch(help.out, /^ {2}agy +/m);
  for (const name of ["agy"]) {
    // A launcher flag first still reaches the CLI's refusal, never the launcher's help or a server start.
    for (const args of [[name, "--help"], ["--base-url", "http://127.0.0.1:9/v2", name, "--help"], ["--base-url", "http://127.0.0.1:9/v2", name]]) {
      const removed = cli(args, { extra: { PATH: "" } });
      assert.equal(removed.code, 2, `${args.join(" ")}: ${removed.out}${removed.err}`);
      assert.ok(removed.err.startsWith(`agentrun has no command ${name}.`), removed.err);
    }
  }
  assert.match(cli(["runs"]).out, /agentrun runs start AGENT_ID/);
  const start = cli(["runs", "start", "--help"]);
  assert.equal(start.code, 0);
  assert.match(start.out, /--max-cost-usd NUMBER/);
  // The two commands whose body fields differ between servers say so, and no other does.
  const fieldsNote = "\n\nA server may not take every body field above: it then refuses the request, and its error names the field.";
  assert.ok(start.out.includes(fieldsNote), start.out);
  assert.ok(cli(["runs", "message", "--help"]).out.includes(fieldsNote));
  assert.ok(!cli(["agents", "create", "--help"]).out.includes(fieldsNote.trim()));
  const guide = readFileSync(join(ROOT, "packages/agentrun/skills/agentrun-cli/references/commands.md"), "utf8");
  assert.match(guide, /\bagentrun codex\b/);
  assert.match(guide, /\bagentrun claude\b/);
  assert.match(guide, /\bagentrun pi\b/);
  assert.equal(guide.split(fieldsNote).length, 3, "the guide says it at the same two commands");
  assert.doesNotMatch(guide, /\bagentrun agy\b/);
  assert.match(cli(["--help"]).out, /^Usage: npx @parcha\/agentrun \[--port N\]/);
});

test("generate-clients --check passes on the committed table, and fails on a hand-edited table, a duplicate command, an operation gone, or one left to a hand-written command that does not call it", { timeout: 60_000 }, (t) => {
  const { dir } = scratch(t);
  const check = (...args) => spawnSync(process.execPath, [GENERATOR, "--check", ...args], { encoding: "utf8", cwd: ROOT });
  const committed = check();
  assert.equal(committed.status, 0, committed.stderr);

  const edited = join(dir, "edited.mjs");
  writeFileSync(edited, readFileSync(TABLE, "utf8").replace('"summary": "Start a run"', '"summary": "Start a run now"'));
  const stale = check("--out", edited);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /run node scripts\/generate-clients\.mjs/);

  const resources = JSON.parse(readFileSync(join(ROOT, "scripts", "clients", "resources.json"), "utf8"));
  const twice = join(dir, "twice.json");
  writeFileSync(twice, JSON.stringify({ ...resources, commands: { ...resources.commands, getRun: ["runs", "start"] } }));
  const duplicate = check("--resources", twice);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /getRun and createRun are both "runs start"|createRun and getRun are both "runs start"/);

  const omitted = join(dir, "omitted.json");
  writeFileSync(omitted, JSON.stringify({ ...resources, omit: { ...resources.omit, noSuchOperation: "gone" } }));
  const goneOmit = check("--resources", omitted);
  assert.equal(goneOmit.status, 1);
  assert.match(goneOmit.stderr, /noSuchOperation/);

  const segments = join(dir, "segments.json");
  for (const multiSegment of [{ noSuchOperation: "path" }, { readRunFile: "no_such_parameter" }]) {
    writeFileSync(segments, JSON.stringify({ ...resources, multiSegment }));
    const wrong = check("--resources", segments);
    assert.equal(wrong.status, 1, JSON.stringify(multiSegment));
    assert.match(wrong.stderr, /noSuchOperation|no_such_parameter/);
  }

  const goneOp = join(dir, "gone.json");
  writeFileSync(goneOp, JSON.stringify({ ...resources, commands: { ...resources.commands, noSuchOperation: ["runs", "nothing"] } }));
  const gone = check("--resources", goneOp);
  assert.equal(gone.status, 1);
  assert.match(gone.stderr, /noSuchOperation/);
});

test("a .server.json or .token another user could have written is refused, exit 4, and no file the record names is read or sent", async (t) => {
  const { dir, env } = scratch(t);
  const server = await listener(t);
  const data = join(dir, "data");
  mkdirSync(data, { mode: 0o755 });
  chmodSync(data, 0o755);
  const other = join(dir, "other-file");
  writeFileSync(other, "fake-other-file-contents\n");
  const record = join(data, ".server.json");
  writeFileSync(record, JSON.stringify({ base_url: server.base, pid: process.pid, token_file: other }), { mode: 0o644 });
  chmodSync(record, 0o644);
  const planted = await run(env, ["agents", "list", "--data", data]);
  assert.equal(planted.code, 4, planted.err);
  assert.match(planted.err, /\.server\.json/);
  assert.equal(server.requests.length, 0, "nothing was sent");
  assert.ok(!`${planted.out}${planted.err}`.includes("fake-other-file-contents"));

  // The record is the user's own, and names another file: only DIR/.token is read, and here it is open to others.
  chmodSync(record, 0o600);
  writeFileSync(join(data, ".token"), "fake-test-key\n", { mode: 0o644 });
  chmodSync(join(data, ".token"), 0o644);
  const open = await run(env, ["agents", "list", "--data", data]);
  assert.equal(open.code, 4, open.err);
  assert.match(open.err, /\.token/);
  assert.equal(server.requests.length, 0, "nothing was sent");

  chmodSync(join(data, ".token"), 0o600);
  const ok = await run(env, ["agents", "list", "--data", data]);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(server.requests.map((r) => r.headers.authorization), ["Bearer fake-test-key"], "DIR/.token, never the file the record names");
});

test("an API key that is not a valid header value is refused before any request, exit 4, and never printed", async (t) => {
  const { env } = scratch(t);
  const server = await listener(t);
  const key = "fake-test-key\nInjected: x";
  const bad = await run(env, ["agents", "list", "--base-url", server.base], { extra: { AGENTRUN_API_KEY: key } });
  assert.equal(bad.code, 4, bad.err);
  assert.match(bad.err, /not a valid header value/);
  assert.ok(!`${bad.out}${bad.err}`.includes("fake-test-key"), "no output holds the key");
  assert.equal(server.requests.length, 0);
});

test("an inline secret body is refused wherever the path leads once normalized, and a path argument cannot climb out of its route", async (t) => {
  const { env } = scratch(t);
  const server = await listener(t);
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  const body = '{"values":{"EXA_API_KEY":"not-a-secret"}}';
  for (const path of ["/other/../settings/tool-keys/exa", "/settings/./tool-keys/exa", "/x/%2e%2e/settings/tool-keys/exa", "/settings//tool-keys/../tool-keys/exa"]) {
    const sent = await run(env, ["api", "PUT", path, "--body", body, "--base-url", server.base], { extra });
    assert.equal(sent.code, 2, `${path}: ${sent.err}`);
  }
  const climbed = await run(env, ["home", "write", "a", "../../../settings/tool-keys/exa", "--body", body, "--base-url", server.base], { extra });
  assert.equal(climbed.code, 2, climbed.err);
  assert.equal(server.requests.length, 0, "nothing was sent");
});

test("header parameters are flags; a required one is checked; a raw body goes as given with --body-type; a JSON body without flags goes byte for byte", async (t) => {
  const { dir, env } = scratch(t);
  const server = await listener(t);
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  const at = ["--base-url", server.base];
  assert.equal((await run(env, ["triggers", "fire", "trg_1", ...at], { extra })).code, 2, "Idempotency-Key is required");
  const fired = await run(env, ["triggers", "fire", "trg_1", "--idempotency-key", "k-1", ...at], { extra });
  assert.equal(fired.code, 0, fired.err);
  assert.equal(server.requests.at(-1).headers["idempotency-key"], "k-1");
  const retired = await run(env, ["learning", "retire", "a", "workflows/find-policies/README.md", "--if-match", '"etag-1"', ...at], { extra });
  assert.equal(retired.code, 0, retired.err);
  assert.equal(server.requests.at(-1).headers["if-match"], '"etag-1"');

  writeFileSync(join(dir, "hello.txt"), "hello, not json\n");
  const plain = await run(env, ["files", "create", "--path", "hello.txt", "--body", `@${join(dir, "hello.txt")}`, "--body-type", "text/plain", ...at], { extra });
  assert.equal(plain.code, 0, plain.err);
  assert.equal(server.requests.at(-1).headers["content-type"], "text/plain");
  assert.equal(server.requests.at(-1).body.toString(), "hello, not json\n");
  assert.equal((await run(env, ["files", "upload", "f_1", "--body", "-", ...at], { extra, input: "raw bytes" })).code, 0);
  assert.equal(server.requests.at(-1).headers["content-type"], "application/octet-stream");
  assert.equal((await run(env, ["agents", "create", "--body", "{}", "--body-type", "text/plain", ...at], { extra })).code, 2, "a type the route does not take");

  // A file's write on the workspace disk takes JSON too (a browser's {content}), and --body is still the file's bytes:
  // Markdown that is not JSON goes as it is; a field flag builds the JSON body.
  writeFileSync(join(dir, "AGENTS.md"), "# Use pnpm\n");
  const wrote = await run(env, ["fs", "write", "desk/AGENTS.md", "--body", `@${join(dir, "AGENTS.md")}`, ...at], { extra });
  assert.equal(wrote.code, 0, wrote.err);
  assert.equal(server.requests.at(-1).url, "/v2/workspace/disk/files/desk/AGENTS.md");
  assert.equal(server.requests.at(-1).headers["content-type"], "application/octet-stream");
  assert.equal(server.requests.at(-1).body.toString(), "# Use pnpm\n");
  const fielded = await run(env, ["fs", "write", "desk/AGENTS.md", "--content", "Use bun.", ...at], { extra });
  assert.equal(fielded.code, 0, fielded.err);
  assert.equal(server.requests.at(-1).headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(server.requests.at(-1).body.toString()), { content: "Use bun." });
  // fs rm deletes one file, its path's slashes kept.
  const removed = await run(env, ["fs", "rm", "desk/notes/probe.sh", ...at], { extra });
  assert.equal(removed.code, 0, removed.err);
  assert.equal(server.requests.at(-1).method, "DELETE");
  assert.equal(server.requests.at(-1).url, "/v2/workspace/disk/files/desk/notes/probe.sh");

  const big = '{ "input": {"n": 9007199254740993} }';
  assert.equal((await run(env, ["runs", "start", "a", "--body", big, ...at], { extra })).code, 0);
  assert.equal(server.requests.at(-1).body.toString(), big);
});

test("a download is written as received, and a body that claims JSON but is not is written raw, never thrown on", async (t) => {
  const { env } = scratch(t);
  const files = { "/v2/runs/r1/files/a.json": '{"a":   1,\n "b":9007199254740993}', "/v2/runs/r1/files/b.json": "{not json", "/v2/agents/a": "{not json either" };
  const server = await listener(t, (r) => [200, "application/json", files[r.url]]);
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  for (const [args, url] of [[["runs", "read-file", "r1", "a.json"], "/v2/runs/r1/files/a.json"], [["runs", "read-file", "r1", "b.json"], "/v2/runs/r1/files/b.json"], [["agents", "get", "a"], "/v2/agents/a"]]) {
    const got = await run(env, [...args, "--base-url", server.base], { extra });
    assert.equal(got.code, 0, got.err);
    assert.equal(got.bytes.toString(), files[url], args.join(" "));
  }
});

test("learning approve, which takes the owner's console session and refuses every token, is no command", (t) => {
  const { env } = scratch(t);
  const cli = cliOf(env, []);
  assert.equal(cli(["learning", "approve", "--help"]).code, 2);
  assert.doesNotMatch(cli(["learning"]).out, /approve/);
});

test("the server no test reaches fails every request with the cause UND_ERR_SOCKET, many at once: never ECONNRESET, which a close before the request is read can give", async (t) => {
  const nobody = await dropping(t);
  const causes = await Promise.all(Array.from({ length: 50 }, () => fetch(`${nobody.base}/agents`, { headers: { authorization: "Bearer fake-test-key" } }).then(() => "answered", (error) => error?.cause?.code ?? error?.name)));
  assert.deepEqual([...new Set(causes)], ["UND_ERR_SOCKET"], JSON.stringify(causes));
  assert.equal(nobody.connections(), 50);
});

test("with no server answering at the address, the hint names --base-url for a server on another port", async (t) => {
  const { env } = scratch(t);
  const nobody = await dropping(t);
  const down = await run(env, ["agents", "list", "--base-url", nobody.base], { extra: { AGENTRUN_API_KEY: "fake-test-key" } });
  assert.equal(down.code, 3, down.err);
  assert.match(down.err, /--base-url/);
  assert.match(down.err, /UND_ERR_SOCKET/);
});

test("a reader that closes stdout early (| head) ends the command quietly, exit 0, no EPIPE on stderr", async (t) => {
  const { env } = scratch(t);
  const agents = Array.from({ length: 20_000 }, (_, i) => ({ agent_id: `agent-${i}`, definition: { name: `agent ${i}`, instructions: "x".repeat(200) } }));
  const server = await listener(t, () => [200, "application/json", JSON.stringify({ agents, next_cursor: null })]);
  const child = spawn(process.execPath, [BIN, "agents", "list", "--base-url", server.base], { env: { ...env, AGENTRUN_API_KEY: "fake-test-key" }, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (chunk) => (err += chunk));
  child.stdout.once("data", () => child.stdout.destroy());
  const code = await new Promise((resolve) => child.on("close", (exit) => resolve(exit)));
  assert.doesNotMatch(err, /EPIPE|Error|\n\s+at /);
  assert.equal(code, 0);
});

test("a config.json another user could have written is refused, exit 4, and nothing is sent", async (t) => {
  const { dir, env } = scratch(t);
  const server = await listener(t);
  mkdirSync(join(dir, ".config", "agentrun"), { recursive: true });
  const config = join(dir, ".config", "agentrun", "config.json");
  writeFileSync(config, JSON.stringify({ base_url: server.base, api_key: "fake-test-key" }), { mode: 0o644 });
  chmodSync(config, 0o644);
  const open = await run(env, ["agents", "list"]);
  assert.equal(open.code, 4, open.err);
  assert.match(open.err, /config\.json/);
  assert.ok(!`${open.out}${open.err}`.includes("fake-test-key"));
  assert.equal(server.requests.length, 0, "nothing was sent");
  chmodSync(config, 0o600);
  assert.equal((await run(env, ["agents", "list"])).code, 0);
  assert.equal(server.requests.length, 1);
});

test("api refuses a PATH with a dot segment, raw or encoded, or an empty one, whatever the base URL's own path", async (t) => {
  const { env } = scratch(t);
  const server = await listener(t);
  const prefixed = server.base.replace(/\/v2$/, "/x/v2");
  const body = '{"values":{"EXA_API_KEY":"not-a-secret"}}';
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  for (const [base, path] of [[prefixed, "/../../x/v2/settings/tool-keys/exa"], [prefixed, "/%2E%2E/%2e%2e/x/v2/settings/tool-keys/exa"], [server.base, "/agents//a"], [server.base, "/agents/%2e"]]) {
    const sent = await run(env, ["api", "PUT", path, "--body", body, "--base-url", base], { extra });
    assert.equal(sent.code, 2, `${base} ${path}: ${sent.err}`);
  }
  assert.equal(server.requests.length, 0, "nothing was sent");
});

test("a FIFO at .server.json, .token or config.json is refused at once, exit 4, never waited on", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch(t);
  const server = await listener(t);
  const data = join(dir, "data");
  mkdirSync(data, { mode: 0o700 });
  const config = join(dir, ".config", "agentrun", "config.json");
  mkdirSync(join(dir, ".config", "agentrun"), { recursive: true, mode: 0o700 });
  for (const fifo of [join(data, ".server.json"), join(data, ".token"), config]) {
    execFileSync("mkfifo", ["-m", "600", fifo]);
    const sent = await run(env, ["agents", "list", "--data", data], { timeout: 10_000 });
    assert.equal(sent.code, 4, `${fifo}: ${sent.err}`);
    assert.match(sent.err, /not a private file of yours/);
    rmSync(fifo);
  }
  assert.equal(server.requests.length, 0, "nothing was sent");
});

test("an inline secret body is refused whatever part of its route the base URL holds", async (t) => {
  const { env } = scratch(t);
  const server = await listener(t);
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  const body = '{"values":{"EXA_API_KEY":"not-a-secret"}}';
  for (const [base, method, path] of [[`${server.base}/settings`, "PUT", "/tool-keys/exa"], [`${server.base}/settings/tool-keys`, "PUT", "/exa"], [`${server.base}/settings`, "PUT", "/mcp-servers/docs"], [`${server.base}/settings/mcp-servers`, "POST", "/preview"]]) {
    const sent = await run(env, ["api", method, path, "--body", body, "--base-url", base], { extra });
    assert.equal(sent.code, 2, `${base} ${path}: ${sent.err}`);
  }
  assert.equal(server.requests.length, 0, "nothing was sent");
  // A route that only ends like a secret one's name is not one.
  assert.equal((await run(env, ["api", "PUT", "/agents/tool-keys/exa", "--body", body, "--base-url", server.base], { extra })).code, 0);
});

test("a .server.json whose base_url is not a string or whose pid is not a positive whole number is refused, exit 4, its contents never printed", async (t) => {
  const { dir, env } = scratch(t);
  const data = join(dir, "data");
  mkdirSync(data, { mode: 0o700 });
  writeFileSync(join(data, ".token"), "fake-test-key\n", { mode: 0o600 });
  const record = join(data, ".server.json");
  const base = "http://127.0.0.1:9/v2";
  for (const fields of [{ base_url: 42, pid: process.pid }, { base_url: { fake: "fake-record-contents" }, pid: process.pid }, { base_url: null, pid: process.pid }, { pid: process.pid }, { base_url: base, pid: "fake-record-contents" }, { base_url: base, pid: -1 }, { base_url: base, pid: 1.5 }, { base_url: base }]) {
    writeFileSync(record, JSON.stringify({ ...fields, token_file: join(data, ".token") }), { mode: 0o600 });
    const read = await run(env, ["agents", "list", "--data", data]);
    assert.equal(read.code, 4, `${JSON.stringify(fields)}: ${read.err}`);
    assert.match(read.err, new RegExp(`^${record.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `));
    assert.ok(!read.err.includes("fake-record-contents") && !read.err.includes("TypeError"), read.err);
  }
});

test("a config.json whose base_url or api_key is not a string is refused, exit 4, its contents never printed", async (t) => {
  const { dir, env } = scratch(t);
  const server = await listener(t);
  mkdirSync(join(dir, ".config", "agentrun"), { recursive: true, mode: 0o700 });
  const config = join(dir, ".config", "agentrun", "config.json");
  for (const fields of [{ base_url: 42, api_key: "fake-test-key" }, { base_url: { fake: "fake-config-contents" }, api_key: "fake-test-key" }, { base_url: null, api_key: "fake-test-key" }, { base_url: server.base, api_key: 42 }, { base_url: server.base, api_key: ["fake-config-contents"] }, { base_url: server.base, api_key: null }]) {
    writeFileSync(config, JSON.stringify(fields), { mode: 0o600 });
    const read = await run(env, ["agents", "list"]);
    assert.equal(read.code, 4, `${JSON.stringify(fields)}: ${read.err}`);
    assert.match(read.err, new RegExp(`^${config.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `));
    assert.ok(!read.err.includes("fake-config-contents") && !read.err.includes("fake-test-key") && !read.err.includes("TypeError"), read.err);
  }
  assert.equal(server.requests.length, 0, "nothing was sent");
});

test("generate-clients --check reads only what the table is made of: a response schema's description changes nothing; a route, a parameter, a body, a response type or a summary fails it", { timeout: 120_000 }, async (t) => {
  const { dir } = scratch(t);
  const { servedDocument } = await import(GENERATOR);
  const served = await servedDocument();
  const check = (doc) => {
    const file = join(dir, "doc.json");
    writeFileSync(file, JSON.stringify(doc));
    return spawnSync(process.execPath, [GENERATOR, "--check", "--document", file], { encoding: "utf8", cwd: ROOT });
  };
  const changed = (edit) => {
    const doc = structuredClone(served);
    edit(doc);
    return doc;
  };
  const same = check(served);
  assert.equal(same.status, 0, same.stderr);
  const described = check(changed((doc) => {
    doc.components.schemas.Run.description = "Another description of a run.";
    for (const property of Object.values(doc.components.schemas.Run.properties)) property.description = "Changed.";
  }));
  assert.equal(described.status, 0, described.stderr);
  const failing = {
    "a route's path": (doc) => { doc.paths["/stats/all"] = doc.paths["/stats"]; delete doc.paths["/stats"]; },
    "a route's method": (doc) => { doc.paths["/stats"].post = doc.paths["/stats"].get; delete doc.paths["/stats"].get; },
    "a parameter": (doc) => { doc.paths["/stats"].get.parameters.find((p) => p.name === "from").description = "Another start."; },
    "a request body": (doc) => { doc.paths["/agents/{agent_id}/runs"].post.requestBody.required = false; },
    "a response media type": (doc) => { doc.paths["/stats"].get.responses["200"].content["text/csv"] = { schema: { type: "string" } }; },
    "a summary": (doc) => { doc.paths["/stats"].get.summary = "Other numbers"; },
  };
  for (const [what, edit] of Object.entries(failing)) {
    const result = check(changed(edit));
    assert.equal(result.status, 1, `${what}: ${result.stderr}`);
    assert.match(result.stderr, /run node scripts\/generate-clients\.mjs/, what);
  }
});

test("a learning file whose name holds a slash is one argument, and a home file in a subfolder is a path", { timeout: 120_000 }, async (t) => {
  const { dir, env } = scratch(t);
  const server = await serve(t, dir, env);
  const cli = cliOf(env, []);
  const data = ["--data", server.data];
  writeFileSync(join(dir, "agent.json"), JSON.stringify({ definition: { id: "demo", version: 1, name: "demo", instructions: "Answer.", skills: [], tools: [], learning: true } }));
  assert.equal(cli(["agents", "create", "--body", `@${join(dir, "agent.json")}`, ...data]).code, 0);
  // This agent has no workflow yet: the answer is the learning route's own, past the route's match, where a name split
  // on its slashes gets the server's "no route".
  const read = cli(["learning", "read", "demo", "workflows/find-policies/README.md", ...data]);
  assert.equal(read.code, 1);
  assert.match(JSON.parse(read.err).error.message, /the agent's learning has no such file/);
  const current = cli(["learning", "corrections", "demo", ...data]);
  assert.equal(current.code, 0, current.err);
  writeFileSync(join(dir, "corrections.md"), "- Look in policies/.\n");
  const wrote = cli(["learning", "write-corrections", "demo", "--if-match", JSON.parse(current.out).etag, "--body-type", "text/markdown", "--body", `@${join(dir, "corrections.md")}`, ...data]);
  assert.equal(wrote.code, 0, wrote.err);
  assert.equal(JSON.parse(cli(["learning", "corrections", "demo", ...data]).out).text, "- Look in policies/.\n");
  assert.equal(cli(["learning", "read", "demo", "corrections.md", ...data]).code, 1, "corrections.md has its own route");
  writeFileSync(join(dir, "deep.txt"), "deep\n");
  assert.equal(cli(["home", "write", "demo", "a/b/deep.txt", "--body", `@${join(dir, "deep.txt")}`, ...data]).code, 0);
  assert.deepEqual([cli(["home", "read", "demo", "a/b/deep.txt", ...data]).out], ["deep\n"]);
});

test("a file path argument keeps its slashes and refuses a dot segment (plain or encoded), an encoded slash or an empty segment; any other argument is encoded whole and refuses . and ..", async (t) => {
  const { env } = scratch(t);
  const server = await listener(t);
  const at = ["--base-url", server.base];
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  for (const path of ["a/%2e%2e/b", "a/%2E%2e/b", "%2e", "a%2Fb", "a%2fb", "a/../b", "./b", "a//b", "a/"]) {
    for (const command of [["runs", "read-file", "r1"], ["home", "read", "a"]]) {
      const refused = await run(env, [...command, path, ...at], { extra });
      assert.equal(refused.code, 2, `${command.join(" ")} ${path}: ${refused.err}`);
    }
  }
  for (const value of [".", ".."]) {
    assert.equal((await run(env, ["learning", "read", "a", value, ...at], { extra })).code, 2, value);
    assert.equal((await run(env, ["runs", "get", value, ...at], { extra })).code, 2, value);
  }
  assert.equal(server.requests.length, 0, "nothing was sent");
  assert.equal((await run(env, ["learning", "read", "a", "workflows/find-policies/README.md", ...at], { extra })).code, 0);
  assert.equal((await run(env, ["home", "read", "a", "notes/a b.md", ...at], { extra })).code, 0);
  const homeFile = ["", "v2", "agents", "a", "home", "files", "notes", "a%20b.md"].join("/");
  assert.deepEqual(server.requests.map((r) => r.url), ["/v2/agents/a/learning/files/workflows%2Ffind-policies%2FREADME.md", homeFile]);
});

test("runs read-file reads a path that starts with /workspace/ as the rest of it", async (t) => {
  const { env } = scratch(t);
  const server = await listener(t);
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  for (const path of ["/workspace/a/b.txt", "/workspace/notes.md", "workspace/a.txt"]) {
    const read = await run(env, ["runs", "read-file", "r1", path, "--base-url", server.base], { extra });
    assert.equal(read.code, 0, `${path}: ${read.err}`);
  }
  assert.deepEqual(server.requests.map((r) => r.url), ["a/b.txt", "notes.md", "workspace/a.txt"].map((path) => `/v2/runs/r1/files/${path}`));
});

test("runs read-file refuses any other path that starts with a slash, and says where the path is taken from", async (t) => {
  const { env } = scratch(t);
  const server = await listener(t);
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  for (const path of ["/etc/x", "/workspace", "/workspaces/x", "//workspace/x", "/etc/../x"]) {
    const refused = await run(env, ["runs", "read-file", "r1", path, "--base-url", server.base], { extra });
    assert.equal(refused.code, 2, `${path}: ${refused.err}`);
    assert.match(refused.err, /PATH is taken from the run's work folder, as `agentrun runs files RUN_ID` lists it: for example, notes\/a\.md\./, path);
  }
  assert.equal(server.requests.length, 0, "nothing was sent");
});

test("runs read-file refuses behind /workspace/ what it refuses without it: an empty, . or .. segment (plain or encoded) and an encoded slash", async (t) => {
  const { env } = scratch(t);
  const server = await listener(t);
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  const dots = /an argument may not hold a \. or \.\. path segment\./;
  const segments = /PATH may not hold an empty, \. or \.\. segment \(plain or encoded\) or an encoded slash\./;
  for (const [rest, words] of [["", segments], ["../x", dots], ["./x", dots], ["%2e%2e/x", segments], ["%2E/x", segments], ["/x", segments], ["a//b", segments], ["a/", segments], ["a%2Fb", segments]]) {
    const path = `/workspace/${rest}`;
    const refused = await run(env, ["runs", "read-file", "r1", path, "--base-url", server.base], { extra });
    assert.equal(refused.code, 2, `${path}: ${refused.err}`);
    assert.match(refused.err, words, path);
  }
  assert.equal(server.requests.length, 0, "nothing was sent");
});

test("home read still refuses a file path that starts with /workspace/", async (t) => {
  const { env } = scratch(t);
  const server = await listener(t);
  const refused = await run(env, ["home", "read", "a", "/workspace/a/b.txt", "--base-url", server.base], { extra: { AGENTRUN_API_KEY: "fake-test-key" } });
  assert.equal(refused.code, 2, refused.err);
  assert.match(refused.err, /PATH may not hold an empty, \. or \.\. segment \(plain or encoded\) or an encoded slash\./);
  assert.equal(server.requests.length, 0, "nothing was sent");
});

test("agents create --help and runs start --help end with the document's working body as a --body to paste, and pasted it works", { timeout: 120_000 }, async (t) => {
  const { dir, env } = scratch(t);
  const server = await serve(t, dir, env);
  const cli = cliOf(env, []);
  const doc = JSON.parse(cli(["--data", server.data, "server", "openapi"]).out);
  const exampleOf = (path, method) => Object.values(doc.paths[path][method].requestBody.content["application/json"].examples)[0].value;
  /** The help's example line, as a shell would split it: the words, then the single-quoted body. */
  const pasted = (args) => {
    const help = cli([...args, "--help"]);
    assert.equal(help.code, 0, help.err);
    const [, words, quoted] = /\nExample:\n {2}agentrun ([^']+) --body '((?:[^']|'\\'')*)'\n?$/.exec(help.out) ?? assert.fail(help.out);
    return { words: words.split(" "), body: quoted.replace(/'\\''/g, "'") };
  };
  const create = pasted(["agents", "create"]);
  assert.deepEqual(create.words, ["agents", "create"]);
  assert.deepEqual(JSON.parse(create.body), exampleOf("/agents", "post"), "the document's example, whole");
  const created = cli(["--data", server.data, ...create.words, "--body", create.body]);
  assert.equal(created.code, 0, created.err);
  const start = pasted(["runs", "start"]);
  assert.deepEqual(start.words, ["runs", "start", "AGENT_ID"]);
  assert.deepEqual(JSON.parse(start.body), exampleOf("/agents/{agent_id}/runs", "post"));
  const started = cli(["--data", server.data, "runs", "start", created.json().agent_id, "--body", start.body]);
  assert.equal(started.code, 0, started.err);
  assert.equal(started.json().status, "queued");
});

test("server mcp from flags alone is a JSON-RPC request: the body's required const (jsonrpc) and the map's fill (id) are added; a --body goes as given, a notification keeps no id; and the real server lists its tools", { timeout: 120_000 }, async (t) => {
  const { dir, env } = scratch(t);
  const fake = await listener(t);
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  const at = ["--base-url", fake.base];
  const listed = await run(env, ["server", "mcp", "--method", "tools/list", ...at], { extra });
  assert.equal(listed.code, 0, listed.err);
  assert.equal(fake.requests.at(-1).url, "/v2/mcp");
  assert.deepEqual(JSON.parse(fake.requests.at(-1).body), { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const note = '{"jsonrpc":"2.0","method":"notifications/initialized"}';
  assert.equal((await run(env, ["server", "mcp", "--body", note, ...at], { extra })).code, 0);
  assert.equal(fake.requests.at(-1).body.toString(), note, "a whole --body is sent as given: a notification gets no id");
  assert.equal((await run(env, ["server", "mcp", "--body", '{"jsonrpc":"2.0","id":"a"}', "--method", "ping", ...at], { extra })).code, 0);
  assert.deepEqual(JSON.parse(fake.requests.at(-1).body), { jsonrpc: "2.0", id: "a", method: "ping" }, "a --body's own fields, with the flag's");
  const help = await run(env, ["server", "mcp", "--help"]);
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /^Built from flags alone, the body also has: jsonrpc "2\.0", id 1\.$/m);

  const server = await serve(t, dir, env);
  const tools = await run(env, ["--data", server.data, "server", "mcp", "--method", "tools/list"]);
  assert.equal(tools.code, 0, tools.err);
  const answer = JSON.parse(tools.out);
  assert.equal(answer.id, 1);
  assert.ok(answer.result.tools.some((tool) => tool.name === "whoami"), tools.out);
});

test("no CLI command, the table's or a hand-written one, reaches an operation that writes a secret: the document's marks (markedOperations) name each; the API keeps the route, the TypeScript client its method, and help says where secrets are set", { timeout: 120_000 }, async () => {
  const { servedDocument } = await import(GENERATOR);
  const { markedOperations } = await import(join(ROOT, "packages", "serve", "dist", "secret-writes.js"));
  const doc = await servedDocument();
  const marked = markedOperations(doc);
  assert.ok(marked.includes("saveToolKey") && marked.includes("deleteToolKey"), `a tool key's save and removal are secret writes: ${JSON.stringify(marked)}`);
  const routeOf = new Map(Object.entries(doc.paths).flatMap(([path, item]) => Object.entries(item).filter(([, op]) => op?.operationId).map(([method, op]) => [op.operationId, `${method.toUpperCase()} ${path}`])));
  const { COMMANDS, SECRET_ROUTES } = await import(TABLE);
  assert.deepEqual(COMMANDS.filter((entry) => marked.includes(entry.operationId)).map((entry) => entry.command.join(" ")), [], "no table command");
  const hand = [(await import(join(ROOT, "packages", "agentrun", "lib", "follow.mjs"))).WAIT, ...(await import(join(ROOT, "packages", "agentrun", "lib", "local.mjs"))).LOCAL];
  const routes = marked.map((id) => routeOf.get(id));
  assert.ok(hand.some((entry) => entry.route), "the hand-written commands that call the API name their routes");
  assert.deepEqual(hand.filter((entry) => [entry.route ?? []].flat().some((own) => routes.includes(own))).map((entry) => entry.command.join(" ")), [], "no hand-written command");
  // The raw `api` call still guards every secret route's body, a command's or not.
  assert.ok(SECRET_ROUTES.some((entry) => entry.operationId === "saveToolKey"), "a raw call to the tool key route is still guarded");
  // The API and the clients keep them: the routes answer the token in words (secret-writes.ts), and the client has the methods.
  const client = readFileSync(join(ROOT, "packages", "client", "src", "operations.generated.ts"), "utf8");
  for (const id of ["saveToolKey", "deleteToolKey"]) assert.ok(client.includes(`call("${id}"`), `the TypeScript client keeps ${id}`);
  const help = spawnSync(process.execPath, [BIN, "help"], { encoding: "utf8" });
  assert.match(help.stdout, /Keys and other secrets are set in the console, signed in/);
  assert.doesNotMatch(help.stdout, /tool-keys[^\n]*\b(?:set|save|delete)\b/, "help lists no command that writes a key");
});

test("the API base: /v2 is added to an address whose path holds no v2 segment, a path prefix kept and the trailing slashes cut; the origin never changes", async () => {
  const { apiBase } = await import("../lib/target.mjs");
  assert.equal(typeof apiBase, "function", "target.mjs exports the one rule");
  const cases = [
    ["https://agents.example.test", "https://agents.example.test/v2"],
    ["https://agents.example.test/", "https://agents.example.test/v2"],
    ["https://agents.example.test/v2", "https://agents.example.test/v2"],
    ["https://agents.example.test/v2///", "https://agents.example.test/v2"],
    ["https://agents.example.test/prefix", "https://agents.example.test/prefix/v2"],
    ["https://agents.example.test/prefix/", "https://agents.example.test/prefix/v2"],
    ["https://agents.example.test/prefix/v2/", "https://agents.example.test/prefix/v2"],
    ["http://127.0.0.1:7340", "http://127.0.0.1:7340/v2"],
    // A base inside the API stays itself, as before; a segment that only holds v2 is not one.
    ["https://agents.example.test/v2/settings", "https://agents.example.test/v2/settings"],
    ["https://agents.example.test/v2x", "https://agents.example.test/v2x/v2"],
    // Never re-serialized: the host's case and an explicit port are kept as given.
    ["HTTPS://Agents.Example.Test:443/api", "HTTPS://Agents.Example.Test:443/api/v2"],
  ];
  for (const [given, base] of cases) {
    assert.equal(apiBase(given), base, given);
    assert.equal(apiBase(base), base, `${given}: the rule is idempotent`);
    assert.equal(new URL(apiBase(given)).origin, new URL(given).origin, `${given}: same origin`);
  }
  for (const given of ["https://agents.example.test\\prefix", "https:agents.example.test", "http://[::1]:7340", "https://agents.example.test/v2/..", "https://agents.example.test/./x"]) {
    assert.equal(new URL(apiBase(given)).origin, new URL(given).origin, `${given}: same origin`);
  }
});

test("every way to name the server takes its address with or without /v2 and a trailing slash, its path prefix kept: the request goes to PREFIX/v2", async (t) => {
  const { dir, env } = scratch(t);
  const server = await listener(t, () => [200, "application/json", '{"agents":[],"next_cursor":null}']);
  // The listener answers under its own random prefix alone: a request that lost the prefix is a 404, never recorded.
  const prefix = server.base.replace(/\/v2$/, "");
  const nowhere = ["--data", join(dir, "nowhere")];
  const sent = async (args, extra, label) => {
    const before = server.requests.length;
    const answered = await run(env, ["agents", "list", ...nowhere, ...args], { extra });
    assert.equal(answered.code, 0, `${label}: ${answered.err}`);
    assert.equal(server.requests.length, before + 1, label);
    assert.equal(server.requests.at(-1).url, "/v2/agents", label);
    return server.requests.at(-1);
  };
  for (const given of [prefix, `${prefix}/`, `${prefix}//`, `${prefix}/v2`, `${prefix}/v2/`]) {
    await sent(["--base-url", given], { AGENTRUN_API_KEY: "fake-test-key" }, `--base-url ${given}`);
  }
  await sent([], { AGENTRUN_BASE_URL: prefix, AGENTRUN_API_KEY: "fake-test-key" }, "AGENTRUN_BASE_URL");
  const config = join(dir, ".config", "agentrun", "config.json");
  mkdirSync(join(dir, ".config", "agentrun"), { recursive: true, mode: 0o700 });
  writeFileSync(config, JSON.stringify({ base_url: `${prefix}/`, api_key: "not-a-secret" }), { mode: 0o600 });
  const fromConfig = await sent([], {}, "base_url in the config");
  assert.equal(fromConfig.headers.authorization, "Bearer not-a-secret");
  // A template command, as every command: POST /v2/templates/import.
  const before = server.requests.length;
  await run(env, ["template", "install", "github:example/package", "--dry-run", ...nowhere], { extra: { AGENTRUN_BASE_URL: prefix, AGENTRUN_API_KEY: "fake-test-key" } });
  assert.equal(server.requests.length, before + 1);
  assert.equal(`${server.requests.at(-1).method} ${server.requests.at(-1).url}`, "POST /v2/templates/import");
});

test("the token kept with an address is found with or without /v2, and is never sent to another origin or another path on it", async (t) => {
  const { dir, env } = scratch(t);
  const home = await listener(t, () => [200, "application/json", '{"agents":[],"next_cursor":null}']);
  const other = await listener(t, () => [200, "application/json", '{"agents":[],"next_cursor":null}']);
  const config = join(dir, ".config", "agentrun", "config.json");
  mkdirSync(join(dir, ".config", "agentrun"), { recursive: true, mode: 0o700 });
  const keep = (base_url) => writeFileSync(config, JSON.stringify({ base_url, api_key: "not-a-secret" }), { mode: 0o600 });
  const prefix = home.base.replace(/\/v2$/, "");
  const nowhere = ["--data", join(dir, "nowhere")];
  // Kept without /v2 (as login wrote a --base-url before this rule), asked with it, and the other way round.
  for (const [kept, asked] of [[prefix, `${prefix}/v2`], [`${prefix}/`, `${prefix}/v2/`], [`${prefix}/v2/`, prefix], [`${prefix}/v2`, `${prefix}/`]]) {
    keep(kept);
    const found = await run(env, ["agents", "list", "--base-url", asked, ...nowhere]);
    assert.equal(found.code, 0, `kept ${kept}, asked ${asked}: ${found.err}`);
    assert.equal(home.requests.at(-1).headers.authorization, "Bearer not-a-secret");
  }
  // Another port, another host name for the same address, another scheme, another path prefix: no token, nothing sent.
  keep(prefix);
  const { port } = new URL(home.base);
  const elsewhere = [
    other.base.replace(/\/v2$/, ""),
    `http://127.0.0.1:${new URL(other.base).port}${new URL(prefix).pathname}`,
    prefix.replace("127.0.0.1", "localhost"),
    prefix.replace("http:", "https:"),
    `http://127.0.0.1:${port}/elsewhere`,
  ];
  const seen = home.requests.length + other.requests.length;
  for (const asked of elsewhere) {
    const refused = await run(env, ["agents", "list", "--base-url", asked, ...nowhere]);
    assert.equal(refused.code, 4, `${asked}: ${refused.err}`);
    assert.match(refused.err, /No token for/);
    assert.ok(!`${refused.out}${refused.err}`.includes("not-a-secret"));
  }
  assert.equal(home.requests.length + other.requests.length, seen, "nothing was sent");
});

test("AGENTRUN_TOKEN, the name the setup page gives the server's token, is the token of the server on this machine alone: another address with no token kept for it is refused (exit 4) and sent nothing, AGENTRUN_API_KEY and a token kept for the address win, and a local server started with its token in the environment takes it", async (t) => {
  const { dir, env } = scratch(t);
  const server = await listener(t, () => [200, "application/json", '{"agents":[],"next_cursor":null}']);
  const prefix = server.base.replace(/\/v2$/, "");
  const nowhere = ["--data", join(dir, "nowhere")];
  // Every value this test plants: none is ever printed.
  const PLANTED = ["fake-test-token", "fake-test-key", "not-a-secret"];
  const quiet = (done) => PLANTED.every((value) => !`${done.out}${done.err}`.includes(value));
  const sent = async (extra, args = ["--base-url", prefix, ...nowhere]) => {
    const listed = await run(env, ["agents", "list", ...args], { extra });
    assert.equal(listed.code, 0, listed.err);
    assert.ok(quiet(listed), `${listed.out}${listed.err}`);
    return server.requests.at(-1).headers.authorization;
  };
  /** A list at `args` refused for want of a token, with nothing sent anywhere. */
  const refused = async (extra, args = ["--base-url", prefix, ...nowhere]) => {
    const seen = server.requests.length;
    const listed = await run(env, ["agents", "list", ...args], { extra });
    assert.equal(listed.code, 4, listed.err);
    assert.match(listed.err, /No token for/);
    assert.ok(quiet(listed), `${listed.out}${listed.err}`);
    assert.equal(server.requests.length, seen, "nothing was sent");
  };
  // Another address, no token kept for it: AGENTRUN_TOKEN is the local server's, so it is not sent there.
  await refused({ AGENTRUN_TOKEN: "fake-test-token" });
  await refused({ AGENTRUN_TOKEN: "" });
  assert.equal(await sent({ AGENTRUN_TOKEN: "fake-test-token", AGENTRUN_API_KEY: "fake-test-key" }), "Bearer fake-test-key");
  mkdirSync(join(dir, ".config", "agentrun"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, ".config", "agentrun", "config.json"), JSON.stringify({ base_url: prefix, api_key: "not-a-secret" }), { mode: 0o600 });
  assert.equal(await sent({ AGENTRUN_TOKEN: "fake-test-token" }), "Bearer not-a-secret", "the token kept for this address");
  rmSync(join(dir, ".config", "agentrun", "config.json"));
  // The server on this machine, started with AGENTRUN_TOKEN (no .token file): the same variable is its token here.
  const data = join(dir, "data");
  mkdirSync(data, { mode: 0o700 });
  writeFileSync(join(data, ".server.json"), JSON.stringify({ base_url: server.base, pid: process.pid }), { mode: 0o600 });
  assert.equal(await sent({ AGENTRUN_TOKEN: "fake-test-token" }, ["--data", data]), "Bearer fake-test-token");
  // With that server recorded, another address still gets no AGENTRUN_TOKEN.
  const other = await listener(t, () => [200, "application/json", '{"agents":[],"next_cursor":null}']);
  const before = other.requests.length;
  const elsewhere = await run(env, ["agents", "list", "--data", data, "--base-url", other.base], { extra: { AGENTRUN_TOKEN: "fake-test-token" } });
  assert.equal(elsewhere.code, 4, elsewhere.err);
  assert.ok(quiet(elsewhere), `${elsewhere.out}${elsewhere.err}`);
  assert.equal(other.requests.length, before, "nothing was sent to the other address");
});

test("login --base-url takes the address without /v2 too: it checks the token at PREFIX/v2 and keeps the API base, which the next command finds", async (t) => {
  const { dir, env } = scratch(t);
  const server = await listener(t, (request) => (request.headers.authorization === "Bearer fake-test-key" ? [200, "application/json", '{"agents":[],"next_cursor":null}'] : [401, "application/json", "{}"]));
  const prefix = server.base.replace(/\/v2$/, "");
  const login = await run(env, ["login", "--base-url", `${prefix}/`], { input: "fake-test-key\n" });
  assert.equal(login.code, 0, login.err);
  assert.equal(server.requests.at(-1).url, "/v2/agents?limit=1");
  const config = join(dir, ".config", "agentrun", "config.json");
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { base_url: server.base, api_key: "fake-test-key" });
  assert.equal(JSON.parse(login.out).base_url, server.base);
  const next = await run(env, ["agents", "list", "--data", join(dir, "nowhere")]);
  assert.equal(next.code, 0, next.err);
  assert.equal(server.requests.at(-1).url, "/v2/agents");
  assert.equal(server.requests.at(-1).headers.authorization, "Bearer fake-test-key");
});

test("template apply --grant names each MCP tool to grant, added to a --body's grants; --grant-all grants every tool the package lists, read from GET /templates/{template}", async (t) => {
  const { env } = scratch(t);
  const pkg = { id: "github:acme/agents/quick", mcp: [{ source: "url", toolkit: "fal", required: false, tools: [{ name: "run_model", tool: "mcp:fal/run_model" }, { name: "get_pricing", tool: "mcp:fal/get_pricing" }] }, { source: "composio", toolkit: "gmail", required: true, tools: [{ name: "GMAIL_SEND_EMAIL", tool: "mcp:gmail/GMAIL_SEND_EMAIL" }] }] };
  const server = await listener(t, (request) => (request.method === "GET" ? [200, "application/json", JSON.stringify({ template: pkg, instructions: "Do the job.", skill_files: {} })] : [200, "application/json", "{}"]));
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  const at = ["--base-url", server.base];
  const id = encodeURIComponent(pkg.id);
  const sent = () => JSON.parse(server.requests.at(-1).body.toString());

  const named = await run(env, ["template", "apply", pkg.id, "--grant", "mcp:fal/run_model", "--grant", "mcp:fal/get_pricing", "--dry-run", ...at], { extra });
  assert.equal(named.code, 0, named.err);
  assert.equal(`${server.requests.at(-1).method} ${server.requests.at(-1).url}`, `POST /v2/templates/${id}/apply`);
  assert.deepEqual(sent(), { grants: ["mcp:fal/run_model", "mcp:fal/get_pricing"], dry_run: true });

  // A --body's own grants are kept, and a name given twice is sent once.
  const merged = await run(env, ["template", "apply", pkg.id, "--body", '{"parameters":{"x":1},"grants":["mcp:gmail/GMAIL_SEND_EMAIL","mcp:fal/run_model"]}', "--grant", "mcp:fal/run_model", ...at], { extra });
  assert.equal(merged.code, 0, merged.err);
  assert.deepEqual(sent(), { parameters: { x: 1 }, grants: ["mcp:gmail/GMAIL_SEND_EMAIL", "mcp:fal/run_model"] });

  // --grant-all: the package read first, then every tool it lists granted.
  const before = server.requests.length;
  const all = await run(env, ["template", "apply", pkg.id, "--grant-all", ...at], { extra });
  assert.equal(all.code, 0, all.err);
  assert.deepEqual(server.requests.slice(before).map((one) => `${one.method} ${one.url}`), [`GET /v2/templates/${id}`, `POST /v2/templates/${id}/apply`]);
  assert.deepEqual(sent(), { grants: ["mcp:fal/run_model", "mcp:fal/get_pricing", "mcp:gmail/GMAIL_SEND_EMAIL"] });

  // A grant that is not one MCP tool's name by the server's rules (a wildcard, a nested path, an upper-case toolkit), or
  // --grant with a body that is not JSON, is a usage error; nothing is sent.
  const quiet = server.requests.length;
  for (const bad of ["bash", "mcp:fal/*", "mcp:fal/a/b", "mcp:Fal/run_model", "mcp:/run_model"]) assert.equal((await run(env, ["template", "apply", pkg.id, "--grant", bad, ...at], { extra })).code, 2, bad);
  assert.equal((await run(env, ["template", "apply", pkg.id, "--grant", "mcp:fal/run_model", "--body", "{", ...at], { extra })).code, 2);
  assert.equal(server.requests.length, quiet, "nothing was sent");

  const help = await run(env, ["template", "apply", "--help"]);
  assert.match(help.out, /--grant mcp:<toolkit>\/<tool>/);
  assert.match(help.out, /--grant-all/);
});

test("template apply that leaves the package's MCP tools ungranted ends with the line that grants them to the agent it made, on stderr; a parameter is named, never its value", async (t) => {
  const { env } = scratch(t);
  const template = "github:acme/agents/quick";
  const warned = (agent) => ({ template, version: "1.0.0", agent_id: agent, warnings: [{ field: "grants", reason: "not_granted", message: "This apply grants none of the quick template's MCP tools: mcp:fal/run_model.", fix: "..." }] });
  let answer = warned("ag_made_1");
  const server = await listener(t, (request) => (request.url.endsWith("/apply") ? [201, "application/json", JSON.stringify(answer)] : [404, "application/json", "{}"]));
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  const at = ["--base-url", server.base];

  const made = await run(env, ["template", "apply", template, "--body", "{}", ...at], { extra });
  assert.equal(made.code, 0, made.err);
  assert.equal(JSON.parse(made.out).agent_id, "ag_made_1", "the answer is printed as it was");
  assert.ok(made.err.includes(`agentrun template apply ${template} --agent-id ag_made_1 --grant-all`), made.err);
  assert.doesNotMatch(made.out, /--grant-all/, "the line is on stderr, never in the answer");

  // The line goes to the server this apply went to: the --base-url it was given is in it.
  assert.ok(made.err.includes(`--base-url ${server.base}`), made.err);

  // Given parameters and a server pick: the line says to send them again, by name; a value is never printed.
  const given = await run(env, ["template", "apply", template, "--body", '{"parameters":{"api_token":"tok-not-shown-123"},"servers":{"fal":"fal-work"}}', ...at], { extra });
  assert.equal(given.code, 0, given.err);
  assert.ok(given.err.includes("--agent-id ag_made_1 --grant-all"), given.err);
  assert.match(given.err, /parameters \(api_token\)/);
  assert.match(given.err, /\bservers\b/);
  assert.doesNotMatch(given.err, /tok-not-shown-123|fal-work/);

  // Every tool granted (no not_granted warning), or a dry run's plan: no line.
  answer = { template, version: "1.0.0", agent_id: "ag_made_2", warnings: [] };
  const granted = await run(env, ["template", "apply", template, "--body", "{}", ...at], { extra });
  assert.equal(granted.code, 0, granted.err);
  assert.doesNotMatch(granted.err, /--grant-all/);
  answer = { plan: { action: "create" }, warnings: [] };
  const planned = await run(env, ["template", "apply", template, "--body", "{}", "--dry-run", ...at], { extra });
  assert.equal(planned.code, 0, planned.err);
  assert.doesNotMatch(planned.err, /--grant-all/);
});

test("template apply says on stderr when it would make, or made, another agent from a template that already made one here, and names the apply onto it", async (t) => {
  const { env } = scratch(t);
  const template = "quick-image";
  let answer = { plan: { action: "create", agent_id: null, twins: ["ag_first", "ag_second"] }, warnings: [] };
  const server = await listener(t, (request) => (request.url.endsWith("/apply") ? [200, "application/json", JSON.stringify(answer)] : [404, "application/json", "{}"]));
  const extra = { AGENTRUN_API_KEY: "fake-test-key" };
  const at = ["--base-url", server.base];

  // A dry run whose plan makes a twin: the agents already made, and the apply that updates the first instead.
  const planned = await run(env, ["template", "apply", template, "--dry-run", "--body", '{"parameters":{"api_token":"tok-not-shown-123"}}', ...at], { extra });
  assert.equal(planned.code, 0, planned.err);
  assert.deepEqual(JSON.parse(planned.out), answer, "the answer is printed as it was");
  assert.match(planned.err, /would make another agent from the quick-image template/);
  assert.ok(planned.err.includes("ag_first, ag_second"), planned.err);
  assert.ok(planned.err.includes(`agentrun template apply quick-image --agent-id ag_first --grant-all --base-url ${server.base}`), planned.err);
  assert.match(planned.err, /parameters \(api_token\)/);
  assert.doesNotMatch(planned.err, /tok-not-shown-123/);
  assert.doesNotMatch(planned.out, /--agent-id/, "the line is on stderr, never in the answer");

  // An apply that made one anyway (its duplicate warning): which agent is the extra one, and how to archive it.
  answer = { template, version: "1.0.0", agent_id: "ag_third", warnings: [{ field: "agent_id", reason: "duplicate", message: "The agent ag_first was made from the quick-image template with these parameters, and this apply made another. To change that one instead, apply with agent_id ag_first." }] };
  const made = await run(env, ["template", "apply", template, "--body", "{}", ...at], { extra });
  assert.equal(made.code, 0, made.err);
  assert.match(made.err, /Agent ag_third is another agent from the quick-image template/);
  assert.ok(made.err.includes(`agentrun agents archive ag_third --base-url ${server.base}`), made.err);

  // No twin in the plan, or a revise: nothing said.
  answer = { plan: { action: "create", agent_id: null, twins: [] }, warnings: [] };
  const fresh = await run(env, ["template", "apply", template, "--dry-run", ...at], { extra });
  assert.equal(fresh.code, 0, fresh.err);
  assert.doesNotMatch(fresh.err, /another agent/);
  answer = { plan: { action: "revise", agent_id: "ag_first", twins: [] }, warnings: [] };
  const revise = await run(env, ["template", "apply", template, "--dry-run", "--agent-id", "ag_first", ...at], { extra });
  assert.equal(revise.code, 0, revise.err);
  assert.doesNotMatch(revise.err, /another agent/);
});

// `runs stop`: the server answers with the run as it reads when the stop is taken, and the runner applies it a few seconds
// later, so a stopped turn's answer said `working`. The CLI reads the run until it settles (10 s at most) and prints that.
const RUN = "01a25ada-d13c-7000-82d1-b1afb33ea354";
const stopAnswer = (status = "working", stopped = true) => [200, "application/json", JSON.stringify({ run_id: RUN, stopped, status, state: "idle" })];
const runRead = (status, state = "idle") => [200, "application/json", JSON.stringify({ run_id: RUN, status, state })];
const stopTarget = async (t, reads) => {
  const { env } = scratch(t);
  let read = 0;
  const server = await listener(t, (request) => (request.method === "POST" ? stopAnswer() : reads[Math.min(read++, reads.length - 1)]));
  return { server, target: { ...env, AGENTRUN_BASE_URL: server.base, AGENTRUN_API_KEY: randomBytes(18).toString("hex") } };
};

test("runs stop prints the status the run settles on, read until it leaves working: input_required for a run that takes messages", async (t) => {
  const { server, target } = await stopTarget(t, [runRead("working", "busy"), runRead("working"), runRead("input_required")]);
  const done = await run(target, ["runs", "stop", RUN]);
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(JSON.parse(done.out), { run_id: RUN, stopped: true, status: "input_required", state: "idle" });
  assert.deepEqual(server.requests.map((one) => [one.method, one.url]), [["POST", `/v2/runs/${RUN}/stop`], ...Array(3).fill(["GET", `/v2/runs/${RUN}`])]);
});

test("runs stop on a TUI pane's run prints cancelled, a failed read read again", async (t) => {
  const { target } = await stopTarget(t, [[500, "application/json", '{"error":{"code":"internal","message":"x"}}'], runRead("cancelled")]);
  const done = await run(target, ["runs", "stop", RUN]);
  assert.equal(done.code, 0, done.err);
  assert.equal(done.err, "");
  assert.deepEqual(JSON.parse(done.out), { run_id: RUN, stopped: true, status: "cancelled", state: "idle" });
});

test("runs stop with no turn stopped prints the server's answer as it came, and reads nothing more", async (t) => {
  const { env } = scratch(t);
  const server = await listener(t, () => stopAnswer("completed", false));
  const done = await run({ ...env, AGENTRUN_BASE_URL: server.base, AGENTRUN_API_KEY: randomBytes(18).toString("hex") }, ["runs", "stop", RUN]);
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(JSON.parse(done.out), { run_id: RUN, stopped: false, status: "completed", state: "idle" });
  assert.equal(server.requests.length, 1);
});

test("runs stop prints status stopping when the run is still working after 10 s", { timeout: 30_000 }, async (t) => {
  const { server, target } = await stopTarget(t, [runRead("working", "busy")]);
  const began = Date.now();
  const done = await run(target, ["runs", "stop", RUN]);
  const took = Date.now() - began;
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(JSON.parse(done.out), { run_id: RUN, stopped: true, status: "stopping", state: "idle" });
  assert.ok(took >= 10_000 && took < 15_000, `bounded at about 10 s: ${took} ms`);
  assert.ok(server.requests.length > 10, `read every 250 ms or so: ${server.requests.length}`);
});

// `fs ls`: a list the server cut (`truncated`) shows no sign of it in the files, so the CLI says so on stderr, with how to
// list one folder; a whole list prints as it came and says nothing more.
const diskList = (truncated) => [200, "application/json", JSON.stringify({ files: [{ path: "desk/AGENTS.md", size_bytes: 3 }], complete: true, truncated })];
const diskTarget = async (t, truncated) => {
  const { env } = scratch(t);
  const server = await listener(t, () => diskList(truncated));
  return { server, target: { ...env, AGENTRUN_BASE_URL: server.base, AGENTRUN_API_KEY: randomBytes(18).toString("hex") } };
};

test("fs ls on a cut list prints it and says on stderr to list one folder with --under", async (t) => {
  const { server, target } = await diskTarget(t, true);
  const done = await run(target, ["fs", "ls"]);
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(JSON.parse(done.out), JSON.parse(diskList(true)[2]));
  assert.match(done.err, /stopped at 2,000 files or 16 folders deep \(truncated\)\. List one folder with --under, such as --under desk or --under agents\/<agent>\./);
  assert.deepEqual(server.requests.map((one) => [one.method, one.url]), [["GET", "/v2/workspace/disk/files"]]);
});

test("fs ls on a whole list prints it and nothing on stderr", async (t) => {
  const { target } = await diskTarget(t, false);
  const done = await run(target, ["fs", "ls", "--under", "desk"]);
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(JSON.parse(done.out), JSON.parse(diskList(false)[2]));
  assert.equal(done.err, "");
});
