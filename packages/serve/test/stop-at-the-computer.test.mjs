// The person at a paired computer presses Stop there (spec/computer/attach.md, close code 4410): the server stops the run
// that holds it as a Stop on the run's page does, with no further model call, whether its runner is beside the server or in
// a process of its own, and whether the line was up or cut when they pressed it. A driver that closes with 1001, as one with
// no such word does, leaves its run going.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { agent, client, follow, printed, scratch } from "./support.mjs";
import { attachDriver, pairDriver } from "./fixtures/attach-driver.mjs";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const FAUX = fileURLToPath(new URL("./fixtures/faux-attach-stop.mjs", import.meta.url));
const TOKEN = `ar_test_${"d".repeat(40)}`;
/** How long a Stop may take from the press to the run's end, on a slow machine too. */
const STOP_WITHIN_MS = 10_000;

async function until(read, done, what, ms = 60_000) {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() >= end) assert.fail(`${what}: last ${JSON.stringify(value)}`);
  }
}

function cli(t, args, env) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, AGENTRUN_TELEMETRY: "0", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const said = { out: "", err: "" };
  child.stdout.on("data", (chunk) => void (said.out += chunk));
  child.stderr.on("data", (chunk) => void (said.err += chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(10_000).then(() => child.kill("SIGKILL"))]);
  });
  return { child, said };
}

/** A server with its runner beside it, or `apart` in a process of its own; a paired computer attached to it; and a run on it
 *  whose typing is under way and never answered: `typing` settles then. */
async function runOnComputer(t, { apart }) {
  const folder = await scratch(t);
  const data = join(folder, "agents");
  const counted = join(folder, "asked");
  writeFileSync(counted, "");
  const env = { AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: TOKEN, AGENTRUN_PUBLIC_URL: "", AGENTRUN_TEST_ASKED: counted };
  const server = cli(t, ["--data", data, "--port", "0", "--faux", FAUX, ...(apart ? ["--no-runner"] : [])], env);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(await printed(server.child, /^Open /m))[1]);
  const address = `http://127.0.0.1:${port}`;
  const api = client(`${address}/v2`, TOKEN);
  const listed = () => api("GET", "/computers");
  if (apart) {
    cli(t, ["runner", "--data", data, "--faux", FAUX], { ...env, AGENTRUN_PUBLIC_URL: address });
    await until(listed, (res) => res.body.kinds.flatMap((kind) => kind.providers).find((one) => one.id === "faux-dial")?.runs_refused === null, "a runner apart relays");
  }
  const pairing = await api("POST", "/computers/pairings", {});
  const paired = await pairDriver({ address, code: pairing.body.code, name: "desk-1" });
  assert.equal(paired.status, 201, JSON.stringify(paired.body));
  let began;
  const typing = new Promise((resolve) => (began = resolve));
  const driver = attachDriver({ address, token: paired.body.token, scale: 0.05, onActions: () => (began(), new Promise(() => undefined)) });
  t.after(() => driver.stop());
  driver.start();
  const row = async () => (await listed()).body.paired.find((one) => one.id === paired.body.computer);
  await until(row, (one) => one?.online === true, "the computer is attached");
  assert.equal((await api("POST", "/agents", agent("typist", { computer: { kind: "desktop", provider: paired.body.computer } }))).status, 201);
  const run = await api("POST", "/agents/typist/runs", { input: { content: "Type." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await Promise.race([typing, sleep(60_000).then(() => assert.fail(`the run never typed: ${server.said.err.slice(-2_000)}`))]);
  return { api, driver, run: run.body.run_id, row, server, asked: () => readFileSync(counted, "utf8").split("\n").length - 1 };
}

/** The run ended as a Stop on its page ends one, soon after `pressed`, with no model call since. */
async function stoppedByPerson({ api, run, row, server, asked }, before, pressed) {
  await until(async () => (await api("GET", `/runs/${run}`)).body, (one) => one.state === "idle" && one.pending?.kind === "stopped", `the run is stopped, as from its page: ${server.said.err.slice(-1_000)}`);
  const took = Date.now() - pressed;
  assert.ok(took < STOP_WITHIN_MS, `the run ended ${took} ms after the press`);
  await until(row, (one) => one.held_by_run === null, "the run let the computer go");
  assert.equal(asked(), before, "no model call after the press");
  assert.match(`${server.said.out}${server.said.err}`, new RegExp(`computer_stopped_by_person .*run=${run}`));
}

for (const apart of [false, true]) {
  const where = apart ? "its runner in a process of its own" : "its runner beside the server";
  test(`Stop pressed at the computer while the run types, ${where}: the run is stopped by a person, with no further model call`, { timeout: 180_000 }, async (t) => {
    const on = await runOnComputer(t, { apart });
    const before = on.asked();
    const pressed = Date.now();
    on.driver.pressStop();
    await stoppedByPerson(on, before, pressed);
  });
}

test("Stop pressed with the line cut, its runner in a process of its own: told at the next contact, before anything else, the run is stopped by a person", { timeout: 180_000 }, async (t) => {
  const on = await runOnComputer(t, { apart: true });
  // The Stop is told by a second dial while the server still holds the first socket, as when no close came over the line.
  const before = on.asked();
  const pressed = Date.now();
  assert.equal(await on.driver.tellStop(), 4410);
  await stoppedByPerson(on, before, pressed);
});

test("a driver that closes with 1001, as one with no Stop does, leaves its run going", { timeout: 180_000 }, async (t) => {
  const on = await runOnComputer(t, { apart: false });
  on.driver.stop();
  const { last } = await follow(on.api, on.run, ["completed", "failed", "cancelled"], { deadlineMs: 120_000 });
  const read = await on.api("GET", `/runs/${on.run}`);
  assert.equal(last.status, "completed", JSON.stringify(read.body).slice(0, 1_500));
  assert.equal(read.body.pending, null);
  assert.doesNotMatch(on.server.said.err, /computer_stopped_by_person/);
});
