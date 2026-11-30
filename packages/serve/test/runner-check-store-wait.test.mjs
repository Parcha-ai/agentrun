// `agentrun-serve runner --check --env` on a store its server has yet to set up or upgrade (what the runner's start
// treats as the server's to do: StoreAwaitsServer, and SchemaVersionUnknown with no schema found): a runner started beside
// a server of its own release, while that server migrates, checks before the store is at its schema. The check waits for
// that server, bounded (AGENTRUN_CHECK_STORE_WAIT, 90 s by default), and passes once the store opens; a store still not
// open at the bound is a gap that says it waited. Everything else fails at once, never waited on:
//   - a store URL that is unset, with no --data (missing);
//   - a store whose schema is past this runner's floor (RunnerBelowFloor);
//   - a store URL that does not connect (a wrong host fails fast).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { scratch } from "./support.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { STORE_FILE } = await import("../dist/store/sqlite/store.js");
const { SCHEMA_VERSION } = await import("../dist/store/schema.js");
const { StoreAwaitsServer } = await import("../dist/store/store.js");
const { openOnceUpgraded } = await import("../dist/runner/runner-check.js");

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const SEAL = Buffer.alloc(32, 11).toString("base64");
const WAIT_ENV = "AGENTRUN_CHECK_STORE_WAIT";

/** `node dist/cli.js ...args` on `env`: its exit (code, stdout, stderr, how long it took), and `saw(re)`, which resolves
 *  true once its stderr says `re`, false when it exits first. */
function started(args, env) {
  const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  const at = Date.now();
  let out = "";
  let err = "";
  const watchers = new Set();
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => {
    err += chunk;
    for (const watcher of watchers) watcher();
  });
  const done = new Promise((resolve) => child.on("close", (code) => resolve({ code, out, err, ms: Date.now() - at })));
  const saw = (re) =>
    new Promise((resolve) => {
      const watcher = () => {
        if (!re.test(err)) return;
        watchers.delete(watcher);
        resolve(true);
      };
      watchers.add(watcher);
      watcher();
      void done.then(() => resolve(re.test(err)));
    });
  return { done, saw };
}

const run = (args, env) => started(args, env).done;

const baseEnv = (root) => ({ PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, TMPDIR: process.env.TMPDIR ?? root, AGENTRUN_SEAL_KEY: SEAL });

const rowOf = (out, name) => out.split("\n").find((line) => new RegExp(`^\\S+\\s+${name}\\s`).test(line));
const stateOf = (out, name) => rowOf(out, name)?.split(/\s+/)[0];

/** A SQLite store this build's server set up, in a data directory of its own. */
async function serverMade(t) {
  const dir = await scratch(t);
  await (await openSqliteStore({ dataDir: dir, role: "server" })).close();
  return dir;
}

/** The store in `dir` taken back to version 17, as the release before this one left it: a runner of this build waits
 *  for its server (StoreAwaitsServer) until that server brings it to this version at its open. */
function behind(dir) {
  assert.equal(SCHEMA_VERSION, 18);
  const db = new DatabaseSync(join(dir, STORE_FILE));
  db.exec("ALTER TABLE store_meta DROP COLUMN ledger_rerecorded");
  db.exec("UPDATE store_meta SET schema_version = 17 WHERE singleton = 1");
  db.close();
}

/** The store's server, at its start: it upgrades the store in place. */
const serverUpgrades = async (dir) => (await openSqliteStore({ dataDir: dir, role: "server" })).close();

test("runner --check --env on a store its server is still upgrading: it waits for that server, says so once, and passes when the store opens", { timeout: 60_000 }, async (t) => {
  const dir = await serverMade(t);
  behind(dir);
  const check = started(["runner", "--check", "--env", "--data", dir], { ...baseEnv(dir), [WAIT_ENV]: "40s" });
  const waiting = await check.saw(/AGENTRUN_STORE_URL: the store waits for its server/);
  // The server's migration lands while the check waits.
  if (waiting) await serverUpgrades(dir);
  const { code, out, err } = await check.done;
  assert.ok(waiting, `the check says it waits for the server: ${out}${err}`);
  assert.equal(code, 0, out + err);
  assert.equal(stateOf(out, "AGENTRUN_STORE_URL"), "ok", out);
  assert.match(out, /^Runner environment: complete/m);
  assert.equal(err.match(/the store waits for its server/g)?.length, 1, `said once, not at each try: ${err}`);
});

test("runner --check --env on a data directory whose server has not set up its store yet: it waits for that server, and passes once the server has", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const check = started(["runner", "--check", "--env", "--data", dir], { ...baseEnv(dir), [WAIT_ENV]: "40s" });
  const waiting = await check.saw(/AGENTRUN_STORE_URL: the store waits for its server/);
  // The server's start sets the store up while the check waits.
  if (waiting) await serverUpgrades(dir);
  const { code, out, err } = await check.done;
  assert.ok(waiting, `the check says it waits for the server: ${out}${err}`);
  assert.equal(code, 0, out + err);
  assert.equal(stateOf(out, "AGENTRUN_STORE_URL"), "ok", out);
});

test("runner --check --env on a store its server never sets up or upgrades: a gap once the wait is over, in words that say it waited, and no sooner", { timeout: 60_000 }, async (t) => {
  const upgraded = await serverMade(t);
  behind(upgraded);
  const empty = await scratch(t);
  for (const [dir, words] of [[upgraded, /is behind this runner: start the server first/], [empty, /is not set up yet: start the server on this data directory first/]]) {
    const { code, out, err, ms } = await run(["runner", "--check", "--env", "--data", dir], { ...baseEnv(dir), [WAIT_ENV]: "6s" });
    assert.equal(code, 1, out + err);
    assert.ok(ms >= 6_000, `it waited the 6 s it was given: ${ms} ms`);
    assert.ok(ms < 30_000, `and stopped there: ${ms} ms`);
    assert.match(rowOf(out, "AGENTRUN_STORE_URL") ?? "", /this check waited 6 s for its server: /, out);
    assert.match(rowOf(out, "AGENTRUN_STORE_URL") ?? "", words, out);
    assert.match(out, /^Runner environment: \d+ gaps?: .*AGENTRUN_STORE_URL/m);
  }
});

/** An open the server clears at `readyAfterMs` from its first refusal (never, when null), as the runner's open refuses
 *  (StoreAwaitsServer as the cause), counting its tries. */
function pendingOpen(readyAfterMs) {
  const opens = { tries: 0, readyAt: undefined };
  opens.open = async () => {
    opens.tries += 1;
    opens.readyAt ??= readyAfterMs === null ? Infinity : Date.now() + readyAfterMs;
    if (Date.now() < opens.readyAt) throw new Error("the runner was refused", { cause: new StoreAwaitsServer("upgrade the store") });
    return { store: { close: async () => {} }, kind: "SQLite", schema: SCHEMA_VERSION };
  };
  return opens;
}

test("a wait under the retry interval still tries again inside it: a 500 ms wait opens a store its server upgrades 200 ms after the first refusal", { timeout: 10_000 }, async () => {
  const opens = pendingOpen(200);
  const said = [];
  const opened = await openOnceUpgraded(opens.open, 500, (line) => said.push(line));
  assert.equal(opened.schema, SCHEMA_VERSION);
  assert.equal(opens.tries, 2, "the first refusal, then one try inside the wait");
  assert.equal(said.length, 1, said.join("\n"));
});

test("a 500 ms wait on a store never upgraded: tried again inside the wait, and a gap near 500 ms, not at the 2 s interval", { timeout: 10_000 }, async () => {
  const opens = pendingOpen(null);
  const at = Date.now();
  await assert.rejects(openOnceUpgraded(opens.open, 500, () => {}), /this check waited 0\.5 s for its server: the runner was refused/);
  const ms = Date.now() - at;
  assert.ok(opens.tries >= 2, `tried again inside the wait: ${opens.tries} tries`);
  assert.ok(ms >= 500, `it waited the 500 ms it was given: ${ms} ms`);
  assert.ok(ms < 1_500, `and stopped near there: ${ms} ms`);
});

test("runner --check --env with no store URL and no --data: missing at once, with the gap's words, never waited on", { timeout: 30_000 }, async (t) => {
  const root = await scratch(t);
  const { code, out, err, ms } = await run(["runner", "--check", "--env"], { ...baseEnv(root), [WAIT_ENV]: "60s" });
  assert.equal(code, 1, out + err);
  assert.ok(ms < 10_000, `at once: ${ms} ms`);
  assert.equal(stateOf(out, "AGENTRUN_STORE_URL"), "missing", out);
  assert.match(out, /^Runner environment: \d+ gaps?: .*AGENTRUN_STORE_URL/m);
  assert.doesNotMatch(err, /waits for its server/);
});

test("runner --check --env on a store past this runner's floor: bad at once, never waited on", { timeout: 30_000 }, async (t) => {
  const dir = await serverMade(t);
  const db = new DatabaseSync(join(dir, STORE_FILE));
  db.exec(`UPDATE store_meta SET schema_version = ${SCHEMA_VERSION + 1} WHERE singleton = 1`);
  db.close();
  const { code, out, err, ms } = await run(["runner", "--check", "--env", "--data", dir], { ...baseEnv(dir), [WAIT_ENV]: "60s" });
  assert.equal(code, 1, out + err);
  assert.ok(ms < 10_000, `at once: ${ms} ms`);
  assert.match(rowOf(out, "AGENTRUN_STORE_URL") ?? "", /^missing\s+AGENTRUN_STORE_URL\s.*run a runner of the server's release/, out);
  assert.doesNotMatch(err, /waits for its server/);
});

test("runner --check --env with a store URL that does not connect: bad at once (a wrong host fails fast), its password never said", { timeout: 30_000 }, async (t) => {
  const root = await scratch(t);
  // A port nothing listens on: taken, then let go.
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  // The password is made here, never written out whole, so no scan reads it as a credential.
  const password = ["planted", "store", "word"].join("-");
  const url = new URL(`postgres://127.0.0.1:${port}/agentrun`);
  url.username = "agentrun";
  url.password = password;
  const { code, out, err, ms } = await run(["runner", "--check", "--env"], { ...baseEnv(root), AGENTRUN_STORE_URL: url.href, [WAIT_ENV]: "60s" });
  assert.equal(code, 1, out + err);
  assert.ok(ms < 15_000, `at once: ${ms} ms`);
  assert.match(rowOf(out, "AGENTRUN_STORE_URL") ?? "", /^bad\s+AGENTRUN_STORE_URL\s+the store does not open: /, out);
  assert.ok(!(out + err).includes(password), "the password is never printed");
  assert.doesNotMatch(err, /waits for its server/);
});

test("runner --check --env with a wait that is not a duration: bad, by name, and it exits 1", { timeout: 30_000 }, async (t) => {
  const dir = await serverMade(t);
  const { code, out, err } = await run(["runner", "--check", "--env", "--data", dir], { ...baseEnv(dir), [WAIT_ENV]: "soon" });
  assert.equal(code, 1, out + err);
  assert.match(rowOf(out, WAIT_ENV) ?? "", new RegExp(`^bad\\s+${WAIT_ENV}\\s+not a duration`), out);
});

test("runner --check --name (a readiness check, run again on its own) on a store its server has yet to upgrade: a gap at once, never waited on", { timeout: 30_000 }, async (t) => {
  const dir = await serverMade(t);
  behind(dir);
  const { code, out, err, ms } = await run(["runner", "--check", "--data", dir, "--name", "runner-1"], { ...baseEnv(dir), [WAIT_ENV]: "60s" });
  assert.equal(code, 1, out + err);
  assert.ok(ms < 10_000, `at once: ${ms} ms`);
  assert.match(rowOf(out, "AGENTRUN_STORE_URL") ?? "", /is behind this runner: start the server first/, out);
  assert.doesNotMatch(err, /waits for its server/);
});
