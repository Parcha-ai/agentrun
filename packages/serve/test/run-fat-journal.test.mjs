// What a run that writes big files adds to the server's store, end to end through the launcher: the files go to the
// run's own folder, and the journal keeps the calls that wrote them. One codemode script writes 24 files of 1 MiB
// (24 MiB). The store may keep a call's input once and its own working room, so it grows by a bounded multiple of what
// was written (before #5112, the journal's commit log copied the whole live document at every commit and the store
// grew about 35 times). The time of a GET after the run is reported, not asserted: it reads every entry of the run.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SECRET_NAMES } from "../dist/secrets.js";
import { client, LAUNCH_HOOK_URL, launchHookCanary, printed, relaySigningCanary } from "./support.mjs";

const LAUNCHER = new URL("../launcher/agentrun-serve", import.meta.url).pathname;
const FAT = new URL("./fixtures/faux-fat-writes.mjs", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MIB = 1024 * 1024;
const COUNT = 24;
const SIZE_MIB = 1;

/** The bytes of the data directory's own files (the store and its write-ahead log), not the runs' folders. */
function storeBytes(data) {
  return readdirSync(data).map((name) => join(data, name)).filter((path) => statSync(path).isFile()).reduce((sum, path) => sum + statSync(path).size, 0);
}

test("a run that writes 24 MiB of files grows the store by a bounded multiple of it", { timeout: 300_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-fat-"));
  // The pid padded, so each secret below is as long on a host with short pids (a token must be 32 characters or more).
  const canary = `fat-${String(process.pid).padStart(8, "0")}`;
  const secrets = Object.fromEntries(
    SECRET_NAMES.map((name, i) => [
      name,
      name === "AGENTRUN_TOKEN" ? `${canary}-token-0123456789abcdef` : name === "AGENTRUN_TOKENS" ? `fat:${canary}-tokens-0123456789abcdef0123456789` : name === "AGENTRUN_LAUNCH_HOOK_SECRET" ? launchHookCanary(`${canary}-${i}`.slice(0, 43)) : name === "AGENTRUN_RELAY_SIGNING_KEY" ? relaySigningCanary(`${canary}-${i}`) : name === "AGENTRUN_SEAL_KEY" || name === "AGENTRUN_STORE_URL" ? undefined : `${canary}-${i}`,
    ]),
  );
  const env = { ...process.env, ...LAUNCH_HOOK_URL, ...secrets, XDG_CONFIG_HOME: join(dir, "config"), TMPDIR: dir };
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete env[name];
  const data = join(dir, "data");
  const child = spawn(LAUNCHER, ["--data", data, "--port", "0", "--faux", FAT], { detached: true, stdio: ["ignore", "pipe", "pipe"], env });
  let alive = true;
  const exited = new Promise((resolve) => child.once("exit", () => resolve((alive = false))));
  t.after(async () => {
    if (alive) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    }
    await Promise.race([exited, sleep(10_000)]);
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  const api = client(/AGENTRUN_BASE_URL=(\S+)/.exec(await printed(child, /^AGENTRUN_BASE_URL=\S+$/m))[1], secrets.AGENTRUN_TOKEN);
  assert.equal((await api("POST", "/agents", { definition: { id: "fat", version: 1, name: "fat", instructions: "Answer.", skills: [], tools: ["read", "write"] } })).status, 201);
  const before = storeBytes(data);
  const run = (await api("POST", "/agents/fat/runs", { input: { content: `Fat ${COUNT} ${SIZE_MIB}` } })).body;
  let view;
  for (const end = Date.now() + 240_000; !["completed", "failed", "cancelled"].includes((view = (await api("GET", `/runs/${run.run_id}`)).body).status); await sleep(500)) {
    assert.ok(Date.now() < end, `the run did not end: ${JSON.stringify(view).slice(0, 300)}`);
  }
  assert.equal(view.status, "completed", JSON.stringify(view).slice(0, 500));
  const grown = storeBytes(data) - before;
  t.diagnostic(JSON.stringify(Object.fromEntries(readdirSync(data).map((name) => join(data, name)).filter((path) => statSync(path).isFile()).map((path) => [path.slice(data.length + 1), +(statSync(path).size / MIB).toFixed(1)]))));
  const started = Date.now();
  await api("GET", `/runs/${run.run_id}`);
  const lookMs = Date.now() - started;
  t.diagnostic(JSON.stringify({ answer: view.result?.final_answer?.slice(0, 200), storeGrownMiB: +(grown / MIB).toFixed(1), lookMs }));
  const written = COUNT * SIZE_MIB * MIB;
  assert.ok(grown < 8 * written, `the store grew ${(grown / MIB).toFixed(1)} MiB for ${COUNT * SIZE_MIB} MiB the run wrote to its own folder`);
});
