// The runner takes AGENTRUN_HOST_PEERS (runner/host-peers.ts): the processes the image's launcher started beside it,
// which the model proxy's peer check may let hide their files. Real processes in docker/start.sh's shape: a launcher sh
// starts a branch (a subshell, then a program under it) and then, in a subshell of its own, the runner, which is named
// that branch. The kernel's checks themselves are in run-adapters' peer-host-peers.test.mjs, on a fake /proc.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOST_PEERS_ENV, takeHostPeers } from "../dist/runner/host-peers.js";

const HOST_PEERS = fileURLToPath(new URL("../dist/runner/host-peers.js", import.meta.url));
const KERNEL = import.meta.resolve("@parcha/agentrun-kernel/host");

// The runner's stand-in: takes the variable as the runner does, then says what it was named, what it said, whether its
// environment still holds the variable, and what the kernel makes of the same pids.
const PROBE = `
const named = process.env.${HOST_PEERS_ENV};
const said = [];
const { takeHostPeers } = await import(${JSON.stringify(HOST_PEERS)});
await takeHostPeers(process.env, (line) => said.push(line));
const { launcherPeers } = await import(${JSON.stringify(KERNEL)});
const pins = named ? await launcherPeers(named.split(" ").map(Number)) : null;
console.log(JSON.stringify({ named: named ?? null, said, left: process.env.${HOST_PEERS_ENV} ?? null, pins }));
`;

async function launched(t, peers) {
  const dir = await mkdtemp(join(tmpdir(), "host-peers-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = join(dir, "probe.mjs");
  await writeFile(probe, PROBE);
  // The branch: a subshell that starts sleep and waits on it, as start.sh's `(watch server node ...) &`. Then the
  // runner in a subshell of its own, `(watch runner node ...) &`, named it (or `peers`, when given).
  const script = `
( sleep 30 & echo $! > "$DIR/program"; wait ) &
sub=$!
while [ ! -s "$DIR/program" ]; do :; done
program=$(cat "$DIR/program")
( export ${HOST_PEERS_ENV}="\${PEERS:-$sub $program}"; node "$DIR/probe.mjs"; : )
kill $program $sub 2>/dev/null
`;
  const child = spawn("sh", ["-c", script], { env: { PATH: process.env.PATH, DIR: dir, ...(peers ? { PEERS: peers } : {}) }, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  const code = await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(code, 0);
  return JSON.parse(out.trim().split("\n").at(-1));
}

test("named the branch its launcher started before it, the runner takes it: no line, and the variable leaves its environment", { skip: process.platform !== "linux" && "reads /proc" }, async (t) => {
  const seen = await launched(t);
  const [sub, program] = seen.named.split(" ").map(Number);
  assert.deepEqual(seen.said, [], "taken without a word");
  assert.equal(seen.left, null, "nothing the runner starts inherits it");
  assert.deepEqual(seen.pins.pins.map((pin) => pin.pid), [sub, program], "both pinned by the kernel");
  for (const pin of seen.pins.pins) assert.match(pin.start, /^\d+$/);
});

test("named a process that is not a branch its launcher started, the runner takes none and says so in one line", { skip: process.platform !== "linux" && "reads /proc" }, async (t) => {
  // This test's own process: the launcher's parent, not a branch the launcher started.
  const seen = await launched(t, `${process.pid}`);
  assert.equal(seen.said.length, 1);
  assert.match(seen.said[0], new RegExp(`^agentrun-serve runner: ${HOST_PEERS_ENV} is not taken \\(.+\\): the model proxy's peer check lets no process beside the runner hide its files$`));
  assert.ok("refused" in seen.pins);
  assert.equal(seen.left, null);
});

test("words that are not pids are refused before /proc is read, and the variable is taken out of the environment either way", async () => {
  const said = [];
  const env = { [HOST_PEERS_ENV]: "28 thirty-four" };
  process.env[HOST_PEERS_ENV] = "28 thirty-four";
  await takeHostPeers(env, (line) => said.push(line));
  assert.deepEqual(said, [`agentrun-serve runner: ${HOST_PEERS_ENV} is not taken (not pids separated by spaces): the model proxy's peer check lets no process beside the runner hide its files`]);
  assert.equal(env[HOST_PEERS_ENV], undefined);
  assert.equal(process.env[HOST_PEERS_ENV], undefined);
  const quiet = [];
  await takeHostPeers({}, (line) => quiet.push(line));
  assert.deepEqual(quiet, [], "none named: nothing to say");
});
