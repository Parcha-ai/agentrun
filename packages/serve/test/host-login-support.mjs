// What the tests of a run on its host's model login share (host-model-login.test.mjs, host-chatgpt-login.test.mjs): a host in
// a process of its own, a server apart from its runner, stand-ins for the image's helper, and the looks for a token in
// what a run left behind. Every token is made up, and nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { LEARNING_ASK_PREFIX } from "../dist/learning-judge.js";
import { SECRETS_LEN_ENV } from "../dist/secrets.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { endsWith } from "./fixtures/endings.mjs";
import { startServe, withEnv as setEnv, writableTree } from "./support.mjs";
import { PRIVATE_OK } from "./webhook-support.mjs";

const HOST = new URL("./fixtures/model-login-host.mjs", import.meta.url).pathname;

/** support.mjs withEnv, put back among the test's endings: a test here ends its runner before the server and the folder
 *  that runner works in (fixtures/endings.mjs). */
export const withEnv = (t, vars, names) => setEnv({ after: (step) => endsWith(t, step) }, vars, names);

/** Every spelling of `token` a leak could take: as written, hex, JSON- and percent-escaped, and base64 / base64url at
 *  each of the three byte alignments it could sit at inside a longer encoded text. */
export function spellings(token) {
  const bytes = Buffer.from(token, "utf8");
  const out = new Set([token, bytes.toString("hex"), JSON.stringify(token).slice(1, -1), encodeURIComponent(token)]);
  for (let pad = 0; pad < 3; pad++) {
    for (const enc of ["base64", "base64url"]) {
      const text = Buffer.concat([Buffer.alloc(pad), bytes]).toString(enc).replace(/=+$/, "");
      out.add(text.slice(pad ? 4 : 0, text.length - 4));
    }
  }
  return [...out];
}

/** Asserts no spelling of any of `tokens` is in `text`, said as `where`. */
export function absent(text, where, tokens) {
  for (const token of tokens) for (const form of spellings(token)) assert.ok(!text.includes(form), `${where} holds a token (as ${form === token ? "written" : "an encoding"})`);
}

/** Every value of every row of every table of the store at `data`. */
export function storeText(data) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 5_000 });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    return tables.map((name) => db.prepare(`SELECT * FROM "${name}"`).all().map((row) => Object.values(row).map((value) => (value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value))).join("\n")).join("\n")).join("\n");
  } finally {
    db.close();
  }
}

/** Every regular file under `dir`, read as bytes (latin1). */
export function filesText(dir) {
  const out = [];
  const walk = (at) => {
    let names;
    try {
      names = readdirSync(at);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(at, name);
      // Gone since the listing (an install's staging folder): passed over. Any other error still throws.
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory()) walk(path);
      else if (stat?.isFile() && stat.size < 64 * 1024 * 1024) {
        try {
          out.push(readFileSync(path).toString("latin1"));
        } catch {
          // A file shut to this user (a run's own chmod): the run's user wrote nothing it could not read back.
        }
      }
    }
  };
  walk(dir);
  return out.join("\n");
}

/** The tokens the host seals, made from `seed` as it makes them: each read builds its text, so a test that never reads
 *  them holds none (`bytes`, as bytes alone, for a look at this process's heap). */
export const markersOf = (seed) => ({
  seed,
  get a() { return `not-a-secret-model-login-a-${seed}`; },
  get b() { return `not-a-secret-model-login-b-${seed}`; },
  bytes: () => ["a", "b"].map((which) => Buffer.concat([Buffer.from(`not-a-secret-model-login-${which}-`), Buffer.from(seed)])),
});

/** The host, in a process of its own, on the launch hook's `secret`, sealing the tokens of `markers` (markersOf). */
export async function fakeHost(t, secret, markers) {
  const child = spawn(process.execPath, [HOST], { env: { PATH: process.env.PATH, MARKER_SEED: markers.seed, HOOK_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"] });
  const asks = [];
  const port = await new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      const one = JSON.parse(line);
      if (one.port) resolve(one.port);
      else asks.push(one);
    });
    child.once("exit", (code) => reject(new Error(`the fake host exited ${code}`)));
  });
  endsWith(t, () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", resolve);
    child.kill("SIGTERM");
  }));
  return { url: `http://127.0.0.1:${port}/agentrun/firings`, asks };
}

/** A server apart from its runner (the ask relayed through the store), with a launch hook on the fake host (none with
 *  `hook: false`), and the runner's store, data folder and seal key; the relay's rows recorded as they pass. */
export async function relayed(t, { hook = true } = {}) {
  const secret = mintSecret();
  const markers = markersOf(randomBytes(6).toString("hex"));
  const host = hook ? await fakeHost(t, secret, markers) : undefined;
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "host-model-login-"));
  const data = join(dir, "server");
  const runnerData = join(dir, "runner");
  mkdirSync(runnerData);
  const server = await startServe({ data, port: 0, runnerApart: true, drainTimeout: "5s", ...PRIVATE_OK, ...(host ? { launchHook: { url: host.url, secret } } : {}) });
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  const rows = [];
  const poll = setInterval(() => void store.settings.all({ prefix: LEARNING_ASK_PREFIX }).then((all) => rows.push(...all.map((row) => JSON.stringify(row.value))), () => {}), 5);
  endsWith(t, async () => {
    clearInterval(poll);
    await store.close().catch(() => {});
    await server.close();
    await writableTree(dir).then(() => rm(dir, { recursive: true, force: true }));
  });
  return { server, store, data, runnerData, sealKey, host, markers, rows, dir, secret };
}

/** A stand-in for the image's helper that runs each run as the same user: `run` becomes the run's process, the rest succeed. */
export function standInHelper(dir) {
  const helper = join(dir, "agentrun-runas");
  writeFileSync(helper, `#!/bin/sh\ncase "$1" in\nrun) shift 2; while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;;\nown) [ "$2" = runner ] && { shift 2; chmod -R u+rwx "$@" 2>/dev/null; }; exit 0 ;;\nesac\nexit 0\n`);
  chmodSync(helper, 0o755);
  return helper;
}

/** standInHelper, keeping what the runner wrote to each run's process on its secrets pipe before it hands that on.
 *  `handed()`: every key handed so far. */
export function keepingHelper(dir) {
  const keys = join(dir, "handed-keys");
  const helper = join(dir, "keeps-handed-keys");
  writeFileSync(helper, `#!/bin/sh\nif [ "$1" = run ]; then\n  head -c "$${SECRETS_LEN_ENV}" <&3 > ${JSON.stringify(`${keys}.one`)}\n  cat ${JSON.stringify(`${keys}.one`)} >> ${JSON.stringify(keys)}\n  exec 3< ${JSON.stringify(`${keys}.one`)}\nfi\nexec ${JSON.stringify(standInHelper(dir))} "$@"\n`, { mode: 0o755 });
  return { helper, handed: () => readFileSync(keys, "utf8") };
}
