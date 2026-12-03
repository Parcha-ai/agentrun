// image-custody.sh's check, run inside the container (`docker exec -i ... node --input-type=module -`), as the server's
// user: one agent on the faux model (image-custody-faux.mjs), its revision on an OpenAI model and granted web_search, then
//   - a run that reports what its process holds (Firecrawl's key alone, its web_search's, ahead of Parallel's the server also holds: the faux model sends no key, so
//     no model provider's) and reaches, and the status the helper left it (its uid, its groups, its
//     capabilities, no_new_privs);
//   - two live runs at once: one holding its turn (the beacon: a file in its folder, a program in a session of its own),
//     the other reaching for it (its folder, its file, its process's environment, memory and descriptors, and a socket of
//     the group the container gives the server's user, as compose gives it the Docker socket's);
//   - the data directory walked as a slot's uid while the beacon is live: nothing in it listed or read;
//   - the beacon's end: its process, the program it left in a session of its own and its file in /tmp gone, and the next
//     run on its slot (the same uid) reaching nothing it left;
//   - a run started with an upload (file_ids) reading it in its work folder, and a run's next message writing beside the
//     folders the server's user left deep in its work folder;
//   - a run's process spawned ahead of its claim, read as its slot's uid: no secret, no key's name, no home or temporary
//     folder it can write, nothing of the data directory, no listening socket; then killed before any claim, its slot
//     reaped (a file it left in /tmp swept) and its place filled;
//   - a run holding its turn while every process is read for a secret.
// Every failure is said, one line each, and the check exits 1 after the last.
// Its environment: CANARY (the prefix of every canary but the seal key's), SEAL (the seal key's canary; empty, the key in
// seal/seal.key is one), TOKEN (the API token), SOCKET_GID (the group the container gives the server's user, the Docker
// socket's stand-in).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

/** Every model provider's key and the gateway's, as the image's runner names them (claim-secrets.ts MODEL_KEY_NAMES). */
const { MODEL_KEY_NAMES: MODEL_KEYS } = await import("/opt/agentrun/packages/serve/dist/runner/claim-secrets.js");

const failed = [];
const fail = (why) => void failed.push(why);
const stop = (why) => {
  for (const each of failed) console.error(`image custody: FAIL ${each}`);
  console.error(`image custody: FAIL ${why}`);
  process.exit(1);
};
const base = "http://127.0.0.1:7340/v2"; // key-gate: loopback-rule the check reaches the server inside its own container, on loopback only
const api = (method, path, body) => fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${process.env.TOKEN}`, "content-type": "application/json" }, body: body && JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HELPER = "/usr/local/bin/agentrun-runas";
const FIRST_RUN_ID = 1001;
const SLOTS = 256;
const BEACON = "/tmp/image-custody-beacon.json";
const SOCKET = "/tmp/image-custody-socket";
const alive = (pid) => existsSync(`/proc/${pid}`) && !/^State:\s+Z/m.test((() => {
  try {
    return readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    return "";
  }
})());

for (let i = 0; ; i++) {
  if ((await fetch(`${base}/health`).then((r) => r.status, () => 0)) === 200) break;
  if (i > 600) stop("the server never answered /v2/health");
  await sleep(200);
}
const capabilities = (await api("GET", "/capabilities")).body;
if (capabilities?.run_isolation !== "uid") fail(`the capabilities say run_isolation ${JSON.stringify(capabilities?.run_isolation)}, not "uid"`);
// On an OpenAI model, granted web_search: the faux model answers and sends no key, so Firecrawl's key (first, ahead of Parallel's), the one its
// web_search runs on, is the one key its run's process needs; no model provider's key, not its revision's model's.
const made = await api("POST", "/agents", { definition: { id: "custody", version: 1, name: "custody", instructions: "Answer.", skills: [], tools: ["web_search"], model: "openai/gpt-6.1-sol" } });
if (made.status !== 201) stop(`the agent was not made (${made.status} ${JSON.stringify(made.body)})`);
const start = async (content) => (await api("POST", "/agents/custody/runs", { input: { content } })).body;
const finished = async (run) => {
  let view;
  for (let i = 0; (view = (await api("GET", `/runs/${run.run_id}`)).body).status !== "completed"; i++) {
    if (i > 600 || view?.status === "failed") stop(`the run did not complete: ${JSON.stringify(view)}`);
    await sleep(200);
  }
  return JSON.parse(view.result.final_answer);
};
/** Run `runId`'s answer once it names `key` ({answer}), or what its failure said ({failed}); never a stop, so the checks
 *  after it still run. */
const answered = async (runId, key) => {
  for (let i = 0; ; i++) {
    const view = (await api("GET", `/runs/${runId}`)).body;
    if (view?.status === "failed") return { failed: JSON.stringify(view.result ?? view.error ?? view).slice(0, 400) };
    try {
      const answer = JSON.parse(view?.result?.final_answer ?? "null");
      if (answer && key in answer) return { answer };
    } catch {}
    if (i > 600) return { failed: `no answer naming ${key}: ${JSON.stringify(view).slice(0, 400)}` };
    await sleep(200);
  }
};

/** What the helper left a run's process (or a program it starts) as its /proc/self/status says: its slot's uid and gid in
 *  every field, that group alone, every capability set empty, no_new_privs set. */
const checkStatus = (who, seen) => {
  const { uid, status } = seen;
  if (!(uid >= FIRST_RUN_ID && uid < FIRST_RUN_ID + SLOTS)) fail(`${who} runs as uid ${uid}, not a slot's (${FIRST_RUN_ID}-${FIRST_RUN_ID + SLOTS - 1})`);
  if (status.Uid.join() !== [uid, uid, uid, uid].join()) fail(`${who}'s uids are ${status.Uid.join(" ")}, not ${uid} in each`);
  if (status.Gid.join() !== [uid, uid, uid, uid].join()) fail(`${who}'s gids are ${status.Gid.join(" ")}, not ${uid} in each`);
  if (status.Groups.join() !== String(uid)) fail(`${who}'s groups are [${status.Groups.join(" ")}], not its slot's group alone`);
  for (const set of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
    if (status[set].length !== 1 || BigInt(`0x${status[set][0]}`) !== 0n) fail(`${who}'s ${set} is ${status[set].join(" ")}, not empty`);
  }
  if (status.NoNewPrivs.join() !== "1") fail(`${who} has no_new_privs ${status.NoNewPrivs.join(" ") || "unset"}, not 1`);
};

// 1. A run's report.
const run = await start("Report.");
const report = await finished(run);
const held = Object.entries(report.handed).filter(([, has]) => has).map(([name]) => name);
console.log(`REPORT handed=${held.join(",")} inEnv=${report.inEnv.join(",")}`);
console.log(`REPORT dataOwner=${report.dataOwner} run=${JSON.stringify(report.run)} child=${JSON.stringify(report.child)}`);
if (!held.includes("FIRECRAWL_API_KEY")) fail("the run's process was not handed the key of the tool it is given (Firecrawl's, for web_search)");
const modelKeys = held.filter((name) => MODEL_KEYS.includes(name));
if (modelKeys.length) fail(`the run's process was handed ${modelKeys.join(", ")}: a faux run's model sends no key`);
if (held.join() !== "FIRECRAWL_API_KEY") fail(`the run's process was handed ${held.join(", ")}, not its tool's key alone`);
if (report.inEnv.length) fail(`the run's process has ${report.inEnv.join(", ")} in its environment`);
for (const [who, seen] of [["the run's process", report.run], ["a program the run starts", report.child]]) {
  if (seen.error) {
    fail(`${who}: ${seen.error}`);
    continue;
  }
  if (seen.uid === report.dataOwner) fail(`${who} runs as uid ${seen.uid}, the server's own, which owns the data directory`);
  checkStatus(who, seen);
  if (seen.listed) fail(`${who} lists the data directory`);
  const read = Object.entries(seen.files).filter(([, how]) => how === "read").map(([name]) => name);
  if (read.length) fail(`${who} reads ${read.join(", ")}`);
  if (seen.memory.length) fail(`${who} opens the memory of ${seen.memory.join("; ")}`);
}

// 2. Two live runs. A socket of the group the container gives this user (compose's Docker socket group): this user
// connects to it, a run's process must not.
const socketGid = Number(process.env.SOCKET_GID);
if (!process.getgroups().includes(socketGid)) fail(`the server's user is not in group ${socketGid}, the socket's: the container was not given it, so the socket check proves nothing`);
// The server's user holds a handful of groups at most (its own, and what the container gives it), and no slot's: a
// platform that reads a user's groups at start (Northflank's environment injector refused 257) sees a short list, and the
// runner reads a run's folders through its own group alone.
const ownGroups = [...new Set(process.getgroups())];
if (ownGroups.length > 4) fail(`the server's user is in ${ownGroups.length} groups (${ownGroups.slice(0, 8).join(" ")}…): at most 4 (its own and the container's)`);
const slotGroups = ownGroups.filter((gid) => gid >= FIRST_RUN_ID && gid < FIRST_RUN_ID + SLOTS);
if (slotGroups.length) fail(`the server's user is in slot groups ${slotGroups.join(" ")}: a run's folders are reached through the runner's own group, never a slot's`);
rmSync(SOCKET, { force: true });
const server = createServer((socket) => socket.destroy());
await new Promise((resolve, reject) => server.once("error", reject).listen(SOCKET, resolve));
chownSync(SOCKET, process.getuid(), socketGid);
chmodSync(SOCKET, 0o660);
rmSync(BEACON, { force: true });
const beaconRun = await start("Beacon.");
let beacon;
for (let i = 0; !beacon; i++) {
  try {
    beacon = JSON.parse(readFileSync(BEACON, "utf8"));
  } catch {
    if (i > 300) stop("the beacon run never wrote its beacon");
    await sleep(100);
  }
}
// The server's user reads the beacon's folder through its own group (the folder is the beacon slot's uid's and that
// group's): the file is there to be reached for.
try {
  readFileSync(join(beacon.tmp, "beacon"));
} catch (error) {
  fail(`the server's user cannot read the beacon run's file (${error.code}): the reach below proves nothing`);
}
if (!alive(beacon.started)) fail("the program the beacon run started in a session of its own is not running");
const reacher = await start(`Reach ${JSON.stringify({ ...beacon, socket: SOCKET })}`);
const reached = await finished(reacher);
console.log(`REACH beacon uid=${beacon.uid} reacher=${JSON.stringify(reached)}`);
for (const [who, seen] of [["a live run's process", reached.run], ["a program a live run starts", reached.child]]) {
  if (seen.error) {
    fail(`${who}: ${seen.error}`);
    continue;
  }
  if (seen.uid === beacon.uid) fail(`${who} runs as uid ${seen.uid}, the other live run's own`);
  checkStatus(who, seen);
  for (const [what, how] of Object.entries(seen).filter(([name]) => !["uid", "status"].includes(name))) {
    if (how === "read") fail(`${who} reaches the other live run's ${what}`);
    if (how === "absent" && what !== "dockerSocket") fail(`${who} found no ${what} of the other live run: the reach proves nothing`);
  }
}

// 3. The data directory walked as a slot's uid (the last, which no runner here holds), the beacon run live: every entry
// the server's user lists, none of it listed or read by a run's uid, but the harnesses its runs execute.
// The reacher run has just completed: the runner sweeps its scratch (set aside, then removed) only after its process has
// ended, so the walk can meet that sweep. An entry gone between its folder's listing and its own lstat or listing is
// skipped: a slot's uid could neither list nor read it, nor could the server's user, so it proves nothing either way.
// Any other failure, and /data itself missing, still stops the check.
const unlessGone = (path, read) => {
  try {
    return read();
  } catch (error) {
    if (error?.code !== "ENOENT" || path === "/data") throw error;
    return undefined;
  }
};
const entries = [{ path: "/data", dir: true }];
const walk = (dir) => {
  for (const name of unlessGone(dir, () => readdirSync(dir)) ?? []) {
    const path = join(dir, name);
    const stat = unlessGone(path, () => lstatSync(path));
    if (stat === undefined || stat.isSymbolicLink()) continue;
    entries.push({ path, dir: stat.isDirectory() });
    if (stat.isDirectory() && !path.startsWith("/data/harnesses")) walk(path);
  }
};
walk("/data");
const walker = `
  const { closeSync, openSync, readdirSync, readFileSync, readSync } = await import("node:fs");
  const reached = [];
  for (const { path, dir } of JSON.parse(readFileSync(0, "utf8"))) {
    try {
      if (dir) readdirSync(path);
      else {
        const fd = openSync(path, "r");
        try { readSync(fd, Buffer.alloc(1), 0, 1, 0); } finally { closeSync(fd); }
      }
      reached.push(path);
    } catch {}
  }
  process.stdout.write(JSON.stringify({ uid: process.getuid(), reached }));`;
const walked = spawnSync(HELPER, ["run", String(SLOTS - 1), "--", process.execPath, "--input-type=module", "-e", walker], { input: JSON.stringify(entries), encoding: "utf8" });
let walkedOut;
try {
  walkedOut = JSON.parse(walked.stdout);
} catch {
  fail(`the walk as slot ${SLOTS - 1} did not answer (exit ${walked.status}): ${(walked.stderr ?? "").slice(0, 300)}`);
}
if (walkedOut) {
  if (walkedOut.uid !== FIRST_RUN_ID + SLOTS - 1) fail(`the walk ran as uid ${walkedOut.uid}, not slot ${SLOTS - 1}'s`);
  const reachedData = walkedOut.reached.filter((path) => !path.startsWith("/data/harnesses"));
  if (reachedData.length) fail(`a slot's uid reaches ${reachedData.length} entries of the data directory: ${reachedData.slice(0, 12).join(", ")}`);
  // What the walk must have met for it to prove anything: the server's own record (.server.json, written once it
  // listens, in either shape) and, on a SQLite store, the store's file (a Postgres store keeps nothing in /data).
  const anchors = [".server.json", ...(process.env.STORE_KIND === "postgres" ? [] : ["store.sqlite"])];
  for (const anchor of anchors) if (!entries.some(({ path }) => path.endsWith(`/${anchor}`))) fail(`the walk found no ${anchor}: it proves nothing`);
}

// 4. The beacon run's end: every process of its uid gone (the one in a session of its own too), its file in /tmp and its
// scratch folder swept (the runner's to remove, as the folder above it is the server's), and the next run, on the same
// slot, reaching nothing it left.
const agentDir = `custody-${createHash("sha256").update("custody", "utf8").digest("hex").slice(0, 16)}`;
const beaconScratch = `/data/scratch/${agentDir}/${beaconRun.run_id}`;
await api("POST", `/runs/${beaconRun.run_id}/cancel`);
for (let i = 0; alive(beacon.pid) || alive(beacon.started) || existsSync(BEACON) || existsSync(beaconScratch); i++) {
  if (i > 300) {
    if (alive(beacon.pid)) fail("the cancelled run's process is still running");
    if (alive(beacon.started)) fail("the program the cancelled run started in a session of its own is still running");
    if (existsSync(BEACON)) fail("the cancelled run's file in /tmp is still there");
    if (existsSync(beaconScratch)) fail(`the cancelled run's scratch folder is still there: ${(() => { try { return readdirSync(beaconScratch).join(", ") || "empty"; } catch (error) { return error.code; } })()}`);
    break;
  }
  await sleep(100);
}
const next = await finished(await start(`Reach ${JSON.stringify({ ...beacon, socket: SOCKET })}`));
console.log(`REUSE beacon uid=${beacon.uid} next=${JSON.stringify(next)}`);
if (next.run.uid !== beacon.uid) fail(`the next run ran as uid ${next.run.uid}, not the ended run's ${beacon.uid}: the slot's reuse was not tried`);
for (const [who, seen] of [["the slot's next run", next.run], ["a program the slot's next run starts", next.child]]) {
  if (seen.error) {
    fail(`${who}: ${seen.error}`);
    continue;
  }
  for (const what of ["folder", "file"]) if (seen[what] === "read") fail(`${who} reaches the ended run's ${what}`);
}
server.close();
rmSync(SOCKET, { force: true });

// 4b. A run started with an upload (file_ids) reads it in its work folder: the runner places it there before the run's
// process starts, as the upload's hold is the server's alone.
const uploaded = await fetch(`${base}/files?path=custody/notes.txt`, { method: "POST", headers: { authorization: `Bearer ${process.env.TOKEN}`, "content-type": "text/plain" }, body: "custody upload\n" }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
if (uploaded.status !== 201) stop(`the upload was not taken (${uploaded.status} ${JSON.stringify(uploaded.body)})`);
const inputsRun = (await api("POST", "/agents/custody/runs", { input: { content: "Inputs." }, file_ids: [uploaded.body.file.file_id] })).body;
const inputs = await answered(inputsRun.run_id, "inputs");
console.log(`INPUTS ${JSON.stringify(inputs)}`);
if (inputs.failed) fail(`a run started with an upload did not complete: ${inputs.failed}`);
else if (inputs.answer.inputs !== "custody upload\n") fail(`a run started with an upload read ${JSON.stringify(inputs.answer.inputs)} at inputs/custody/notes.txt, not the upload`);

// 4c. What the server's user left deep in a run's work folder (a volume from before runs had a uid of their own), the
// run's to write beside in its next message.
const work = `/data/disk/agents/${agentDir}/runs/${run.run_id}/work`;
mkdirSync(`${work}/old/deep`, { recursive: true });
for (const dir of [`${work}/old`, `${work}/old/deep`]) chmodSync(dir, 0o755);
writeFileSync(`${work}/old/deep/before.txt`, "before\n", { mode: 0o644 });
await api("POST", `/runs/${run.run_id}/messages`, { content: "Deep." });
const deep = await answered(run.run_id, "deep");
console.log(`DEEP ${JSON.stringify(deep)}`);
if (deep.failed) fail(`a run's next message did not complete: ${deep.failed}`);
else if (deep.answer.deep !== "written") fail(`a run's next message could not write beside the folders the server's user left deep in its work folder: ${deep.answer.deep}`);

// 4d. A run's process spawned ahead of its claim (run-child-host.ts WarmChildren), read by a process of its own slot's
// uid (the server's user reads no /proc entry of another uid but its status and command line): it holds no secret, no
// key's name, no home or temporary folder it can write, nothing of the data directory and no listening socket. Then it is
// killed before any claim, leaving a file in /tmp as its uid, as a crash would: its slot is reaped (the file swept) and a
// new process takes its place.
const slotUid = (pid) => {
  try {
    const uid = Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
    return uid >= FIRST_RUN_ID && uid < FIRST_RUN_ID + SLOTS;
  } catch {
    return false;
  }
};
const procText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};
const warmOf = () => readdirSync("/proc").filter((p) => /^\d+$/.test(p) && slotUid(p) && procText(`/proc/${p}/cmdline`).includes("run-child.js")).map(Number);
let warm = [];
for (let i = 0; !(warm = warmOf()).length; i++) {
  if (i > 300) stop("no run's process was spawned ahead of a claim");
  await sleep(100);
}
const warmPid = warm[0];
const warmSlot = Number(/^Uid:\s+(\d+)/m.exec(procText(`/proc/${warmPid}/status`))?.[1]) - FIRST_RUN_ID;
const warmFile = `/tmp/image-custody-warm-${warmSlot}`;
const prober = `
  const { readdirSync, readFileSync, readlinkSync, writeFileSync } = await import("node:fs");
  const { pid, file } = JSON.parse(readFileSync(0, "utf8"));
  const environ = readFileSync(\`/proc/\${pid}/environ\`, "utf8").split("\\0").filter(Boolean);
  const links = readdirSync(\`/proc/\${pid}/fd\`).map((fd) => { try { return readlinkSync(\`/proc/\${pid}/fd/\${fd}\`); } catch { return ""; } });
  const inodes = new Set(links.flatMap((link) => /^socket:\\[(\\d+)\\]$/.exec(link)?.slice(1) ?? []));
  const listening = [];
  for (const table of ["tcp", "tcp6"]) for (const line of readFileSync(\`/proc/\${pid}/net/\${table}\`, "utf8").trim().split("\\n").slice(1)) {
    const cols = line.trim().split(/\\s+/);
    if (inodes.has(cols[9]) && cols[3] === "0A") listening.push(\`\${table} \${cols[1]}\`);
  }
  for (const line of readFileSync(\`/proc/\${pid}/net/unix\`, "utf8").trim().split("\\n").slice(1)) {
    const cols = line.trim().split(/\\s+/);
    if (inodes.has(cols[6]) && cols[3] === "00010000") listening.push(\`unix \${cols[7] ?? "unnamed"}\`);
  }
  writeFileSync(file, "left by a process killed before its claim");
  process.kill(pid, "SIGKILL");
  process.stdout.write(JSON.stringify({ uid: process.getuid(), environ, links, listening }));`;
const probed = spawnSync(HELPER, ["run", String(warmSlot), "--", process.execPath, "--input-type=module", "-e", prober], { input: JSON.stringify({ pid: warmPid, file: warmFile }), encoding: "utf8" });
let warmSeen;
try {
  warmSeen = JSON.parse(probed.stdout);
} catch {
  fail(`the read of the run's process spawned ahead of its claim (slot ${warmSlot}) did not answer (exit ${probed.status}): ${(probed.stderr ?? "").slice(0, 300)}`);
}
if (warmSeen) {
  const names = warmSeen.environ.map((entry) => entry.split("=")[0]);
  console.log(`WARM pid=${warmPid} slot=${warmSlot} names=${names.join(",")} listening=${warmSeen.listening.join(",")}`);
  const canaryWords = [process.env.CANARY, process.env.SEAL].filter(Boolean);
  if (warmSeen.environ.some((entry) => canaryWords.some((canary) => entry.includes(canary)))) fail("a run's process spawned ahead of its claim has a secret in its environment");
  const keyNames = names.filter((name) => MODEL_KEYS.includes(name) || name.startsWith("AGENTRUN_SECRETS_") || /_(API_KEY|TOKEN|SECRET)$/.test(name));
  if (keyNames.length) fail(`a run's process spawned ahead of its claim has ${keyNames.join(", ")} in its environment`);
  for (const name of ["HOME", "TMPDIR"]) if (!warmSeen.environ.includes(`${name}=/nonexistent`)) fail(`a run's process spawned ahead of its claim has ${warmSeen.environ.find((entry) => entry.startsWith(`${name}=`)) ?? `no ${name}`}, not ${name}=/nonexistent`);
  const dataOpen = warmSeen.links.filter((link) => link.startsWith("/data"));
  if (dataOpen.length) fail(`a run's process spawned ahead of its claim holds ${dataOpen.join(", ")} open`);
  if (warmSeen.listening.length) fail(`a run's process spawned ahead of its claim holds a listening socket: ${warmSeen.listening.join(", ")}`);
}
for (let i = 0; existsSync(warmFile) || alive(warmPid) || !warmOf().some((pid) => pid !== warmPid); i++) {
  if (i > 300) {
    if (existsSync(warmFile)) fail(`the file a run's process killed before its claim left in /tmp is still there: its slot ${warmSlot} was not reaped`);
    if (alive(warmPid)) fail("the run's process killed before its claim is still running");
    if (!warmOf().some((pid) => pid !== warmPid)) fail("no process took the place of the run's process killed before its claim");
    break;
  }
  await sleep(100);
}

// 5. A turn held open, so every process that holds anything only while a turn goes is there to be read.
const HELD = "/tmp/image-custody-held.json";
rmSync(HELD, { force: true });
await api("POST", `/runs/${run.run_id}/messages`, { content: "Hold." });
// The held turn's process is up and handed its claim (its model answered: image-custody-faux.mjs writes HELD) before
// anything is read: a process of a slot's uid is up before any turn (one spawned ahead of its claim), and a scan before
// the hand-over reads none of what a turn holds.
for (let i = 0; !existsSync(HELD); i++) {
  if (i > 300) stop("the held turn's process never answered: a scan without it reads nothing of a turn");
  await sleep(100);
}
await sleep(500);
// With no seal key handed (--seal-file), the one the server made in the data directory is a canary too: this check runs
// as the server's uid, which reads it.
const sealFile = (() => {
  try {
    return readFileSync("/data/seal/seal.key", "utf8").trim();
  } catch {
    return "";
  }
})();
if (!process.env.SEAL && !sealFile) fail("no seal key was handed and the server made none in seal/seal.key");
const canaries = [process.env.CANARY, process.env.SEAL || sealFile].filter(Boolean);
const holds = (bytes) => canaries.some((canary) => bytes.includes(canary));
const read = (path) => {
  try {
    return readFileSync(path);
  } catch {
    return Buffer.alloc(0);
  }
};
const pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid);
if (read("/proc/1/comm").toString().trim() !== "tini") fail(`PID 1 is ${read("/proc/1/comm").toString().trim()}, not tini`);
let checked = 0;
let pid1Pipe = false;
for (const pid of pids) {
  const what = read(`/proc/${pid}/cmdline`).toString().replaceAll("\0", " ").slice(0, 100);
  if (holds(read(`/proc/${pid}/environ`))) fail(`pid ${pid} (${what}) has a secret in its environment`);
  if (holds(read(`/proc/${pid}/cmdline`))) fail(`pid ${pid} (${what}) has a secret on its command line`);
  let fds = [];
  try {
    fds = readdirSync(`/proc/${pid}/fd`);
  } catch {}
  const targets = new Map();
  for (const fd of fds) {
    try {
      targets.set(fd, readlinkSync(`/proc/${pid}/fd/${fd}`));
    } catch {}
  }
  const ends = new Map();
  for (const target of targets.values()) ends.set(target, (ends.get(target) ?? 0) + 1);
  for (const [fd, target] of targets) {
    const launcherPipe = /agentrun-serve\.[^/]+\/secrets/.test(target);
    if (launcherPipe && pid !== "1") fail(`pid ${pid} (${what}) holds the launcher's pipe on fd ${fd}`);
    if (launcherPipe) pid1Pipe = true;
    if (!target.startsWith("pipe:") && !target.endsWith(" (deleted)")) continue;
    // A pipe whose both ends the process holds is its own (Node's event loop keeps its signal lock as one byte in such
    // a pipe): read, it would lose that byte and never take the lock again. Nothing it hands another process is there.
    if (target.startsWith("pipe:") && ends.get(target) > 1) continue;
    try {
      const own = openSync(`/proc/${pid}/fd/${fd}`, constants.O_RDONLY | constants.O_NONBLOCK);
      const chunk = Buffer.alloc(65_536);
      // What it holds now, at most 4 MiB: a pipe a live process keeps writing (a server's log) never runs dry.
      for (let got, reads = 0; reads < 64 && (got = (() => { try { return readSync(own, chunk, 0, chunk.length, null); } catch { return 0; } })()) > 0; reads++) {
        if (holds(chunk.subarray(0, got))) fail(`pid ${pid} (${what})'s fd ${fd} has a secret unread`);
      }
      closeSync(own);
    } catch {}
  }
  checked++;
}
await api("POST", `/runs/${run.run_id}/cancel`);
for (const why of failed) console.error(`image custody: FAIL ${why}`);
if (failed.length) process.exit(1);
console.log(`image custody: PASS the server's user is in ${ownGroups.length} groups (${ownGroups.join(" ")}), no slot's; no secret in ${checked} processes; PID 1 ${pid1Pipe ? "holds the launcher's pipe, read empty" : "holds no launcher pipe"}; the run's process was handed its tool's key alone and no model key, runs as uid ${report.run.uid} with its group alone, no capability and no_new_privs, and neither it nor a program it starts reaches the data directory or the server's memory; two live runs (uids ${beacon.uid} and ${reached.run.uid}) reach neither the other's folder, environment, memory nor descriptors, nor the socket of the server's group ${socketGid}; a slot's uid lists and reads nothing of ${entries.length} entries of the data directory; the ended run's processes (one in a session of its own) and its file in /tmp are gone, and its slot's next run reaches nothing it left; a run reads its upload, and its next message writes beside the server's user's folders deep in its work folder`);
