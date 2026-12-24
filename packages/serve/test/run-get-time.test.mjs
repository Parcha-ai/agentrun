// How long a GET of a run takes once the run has written big files, end to end through the launcher: one codemode script
// writes 48 files of 1 MiB to the run's folder, and the journal keeps each call's input. The run's view never shows an
// input whole, so it reads each long one as its two ends (store-reads/journal.ts lightJournalOf): its GET takes time that follows
// the run's calls, not the bytes they wrote. Before, each GET read and parsed all of it, about 800 ms at 48 MiB here.
// The median of five GETs after the run is printed (about 200 ms here, was 780 ms), under a loose ceiling.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SECRET_NAMES } from "../dist/secrets.js";
import { client, EMAIL_HOOK_URL, LAUNCH_HOOK_URL, launchHookCanary, printed, relaySigningCanary, WEBHOOK_URL } from "./support.mjs";
import { scriptJailPath } from "./script-jail-support.mjs";

const LAUNCHER = new URL("../launcher/agentrun-serve", import.meta.url).pathname;
const FAT = new URL("./fixtures/faux-fat-writes.mjs", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const COUNT = 48;
/** The most the median GET may take here: about twice main's 778 ms. */
const CEILING_MS = 1_600;
const SIZE_MIB = 1;

test("a GET of a run that wrote 48 MiB of files through its tools: its median time, printed, and a loose ceiling", { timeout: 300_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-get-"));
  // The pid padded, so each secret below is as long on a host with short pids (a token must be 32 characters or more).
  const canary = `fat-${String(process.pid).padStart(8, "0")}`;
  const secrets = Object.fromEntries(
    SECRET_NAMES.map((name, i) => [
      name,
      name === "AGENTRUN_TOKEN" ? `${canary}-token-0123456789abcdef` : name === "AGENTRUN_TOKENS" ? `fat:${canary}-tokens-0123456789abcdef0123456789` : name === "AGENTRUN_LAUNCH_HOOK_SECRET" || name === "AGENTRUN_EMAIL_HOOK_SECRET" || name === "AGENTRUN_WEBHOOK_SECRET" ? launchHookCanary(`${canary}-${i}`.slice(0, 43)) : name === "AGENTRUN_RELAY_SIGNING_KEY" ? relaySigningCanary(`${canary}-${i}`) : name === "AGENTRUN_SEAL_KEY" || name === "AGENTRUN_STORE_URL" ? undefined : `${canary}-${i}`,
    ]),
  );
  const env = { ...process.env, ...LAUNCH_HOOK_URL, ...EMAIL_HOOK_URL, ...WEBHOOK_URL, ...secrets, AGENTRUN_SCRIPT_JAIL_PATH: await scriptJailPath(t), XDG_CONFIG_HOME: join(dir, "config"), TMPDIR: dir };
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
  const run = (await api("POST", "/agents/fat/runs", { input: { content: `Fat ${COUNT} ${SIZE_MIB}` } })).body;
  let view;
  for (const end = Date.now() + 240_000; !["completed", "failed", "cancelled"].includes((view = (await api("GET", `/runs/${run.run_id}`)).body).status); await sleep(500)) {
    assert.ok(Date.now() < end, `the run did not end: ${JSON.stringify(view).slice(0, 300)}`);
  }
  assert.equal(view.status, "completed", JSON.stringify(view).slice(0, 500));
  assert.equal(view.result?.final_answer, `Done: ${COUNT}`);
  const looks = [];
  for (let i = 0; i < 5; i++) {
    const started = performance.now();
    const read = await api("GET", `/runs/${run.run_id}`);
    looks.push(Math.round(performance.now() - started));
    assert.deepEqual(read.body, view, "each GET answers the same");
  }
  const median = looks.toSorted((a, b) => a - b)[2];
  t.diagnostic(JSON.stringify({ getMs: looks, median }));
  // A backstop only, loose for a shared CI runner: about twice what main took here (778 ms). What the GET reads is held
  // exactly by run-get-bytes.test.mjs; the median is printed above as a diagnostic.
  assert.ok(median < CEILING_MS, `the median of five GETs took ${median} ms (${looks.join(", ")})`);
});
