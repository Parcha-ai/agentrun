// A computer call's answer on a held run in a process of its own (run-child-host.ts childLoops), as the CLI's start runs
// it: the call runs in the run's process, its answer rides the take the run's journal stages through its runner
// (journalTarget, stagedCut), and POST /v2/runs/{id}/computer/call reads it back (Store.answerOf). Bytes come back whole:
// a screen shot of about 150 KB, a files.read and an exec.run's stdout of 64 KiB, all base64 runs far past the 8192
// characters the whole-text rule withholds (key-refusal.ts redactedAnswer). A value the runner holds inside those bytes
// is still cut: where it stands when written as is (at each offset mod 3, so its base64 starts at each alignment, and in
// plain stderr), and the whole field withheld when the bytes hold its base64 (a form found only decoded). No key, no
// network: the faux model, the runner's claim-time computer a fake (computerForClaim).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { syncingClient } from "@parcha/agentrun-computer";
import { agent, scratch, serve, withEnv } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

/** A value the runner holds (its environment's PARALLEL_API_KEY), a test's: never a real one. */
const HELD = `not-a-secret-take-cut-${randomBytes(12).toString("hex")}`;
const HELLO = { protocol: "0.2", version: "0", os: "linux", kind: "desktop", arch: "amd64", groups: ["screen", "input.pointer", "input.keys", "files", "exec", "process"] };
const PNG = Buffer.from("89504e470d0a1a0a", "hex");
/** Offsets the held value is written at: one of each remainder mod 3. */
const AT = [1000, 2001, 3002];

const BYTES = { shot: Buffer.concat([PNG, randomBytes(150_000 - PNG.length)]), file: randomBytes(64 * 1024), stdout: randomBytes(64 * 1024) };

/** A second held value of the shortest length a redactor holds (8 characters, 12 of base64): a test's, random. */
const SHORT = `ns${randomBytes(3).toString("hex")}`;

/** `bytes` as `variant` has them: plain; the held value written at AT ("held"); its base64 written at AT[0] ("encoded");
 *  SHORT's base64 between two unprintable bytes at AT[0] ("short"). */
function as(variant, bytes) {
  if (variant === "plain") return bytes;
  const out = Buffer.from(bytes);
  if (variant === "held") for (const at of AT) Buffer.from(HELD).copy(out, at);
  else if (variant === "short") Buffer.from(`\0${Buffer.from(SHORT).toString("base64")}\0`).copy(out, AT[0]);
  else Buffer.from(Buffer.from(HELD).toString("base64")).copy(out, AT[0]);
  return out;
}

/** Each variant's ask of screen.shot (by its region), files.read (by its path) and exec.run (by its argv). */
const REGION = { plain: undefined, held: [0, 0, 1280, 800], encoded: [0, 0, 640, 400], short: [0, 0, 320, 200] };
const variantOf = (region) => Object.keys(REGION).find((name) => JSON.stringify(REGION[name]) === JSON.stringify(region));
const CALLS = (variant) => [
  ["screen.shot", REGION[variant] ? { region: REGION[variant] } : {}, "data", "shot"],
  ["files.read", { path: `/workspace/${variant}.bin` }, "data", "file"],
  ["exec.run", { argv: [variant], timeoutMs: 10_000 }, "stdout", "stdout"],
];

/** The runner's claim-time computer: a fake desktop whose screen.shot, files.read and exec.run answer BYTES as the
 *  variant asked has them, stderr holding the value as written for any but plain. */
async function computerForClaim() {
  const box = fakeComputer(await scratch());
  box.overrides["screen.shot"] = ({ region } = {}) => {
    const png = as(variantOf(region), BYTES.shot);
    return { id: "s1", size: png.length, data: png.toString("base64"), eof: true, width: 1280, height: 800, scale: 1 };
  };
  box.overrides["files.read"] = ({ path }) => {
    const bytes = as(path.slice("/workspace/".length, -".bin".length), BYTES.file);
    return { data: bytes.toString("base64"), eof: true, size: bytes.length };
  };
  box.overrides["exec.run"] = ({ argv }) => ({
    exitCode: 0,
    stdout: as(argv[0], BYTES.stdout).toString("base64"),
    stderr: Buffer.from(argv[0] === "plain" ? "ok\n" : `the key is ${HELD}\n`).toString("base64"),
    timedOut: false,
    truncated: false,
  });
  return { computer: { kind: "desktop", computer: box, hello: HELLO }, release: async () => {} };
}

/** A held run on a server whose runner runs each run in a process of its own, its computer up and waiting: its call
 *  (each answered 200 and ok) and its release. */
async function heldRun(t, claimed = computerForClaim) {
  withEnv(t, { PARALLEL_API_KEY: HELD, TAVILY_API_KEY: SHORT });
  const server = await serve(t, { childRuns: {}, computerForClaim: claimed });
  const made = await server.api("POST", "/agents", agent("desk", { computer: { kind: "desktop", provider: "faux-desktop" } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await server.api("POST", "/agents/desk/runs", { input: { content: "Hold the desktop." }, hold: true });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  for (const deadline = Date.now() + 60_000; (await server.api("GET", `/runs/${runId}`)).body.computer?.held?.state !== "waiting";) {
    assert.ok(Date.now() < deadline, "the held computer came up waiting");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const call = async (method, params) => {
    const said = await server.api("POST", `/runs/${runId}/computer/call`, { method, params });
    assert.equal(said.status, 200, JSON.stringify(said.body).slice(0, 400));
    assert.equal(said.body.ok, true, JSON.stringify(said.body).slice(0, 400));
    return said.body.value;
  };
  const release = async () => assert.equal((await server.api("POST", `/runs/${runId}/computer/release`, {})).status, 200);
  return { server, runId, call, release };
}

/** No form of the held value in `value` (its JSON) or in its `field`'s bytes. */
function holdsNone(value, field, method) {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(HELD), `${method}: the held value is in no field as written`);
  for (const shift of [0, 1, 2]) {
    // Its base64 at each alignment, less the characters its neighbours share.
    const encoded = Buffer.concat([Buffer.alloc(shift), Buffer.from(HELD)]).toString("base64").slice(4, -4);
    assert.ok(!text.includes(encoded), `${method}: the held value's base64 at alignment ${shift} is cut`);
  }
  const bytes = Buffer.from(value[field].replaceAll("[redacted]", ""), "base64");
  for (const form of [Buffer.from(HELD), Buffer.from(Buffer.from(HELD).toString("base64"))]) assert.ok(!bytes.includes(form), `${method}: the ${field} bytes hold the value in no form`);
  if (typeof value.stderr === "string") assert.ok(!Buffer.from(value.stderr.replaceAll("[redacted]", ""), "base64").includes(Buffer.from(HELD)), `${method}: stderr holds the value cut`);
}

test("a held run in its own process answers a 150 KB screen shot and 64 KiB of files.read and exec.run stdout whole through POST /computer/call", { timeout: 180_000 }, async (t) => {
  const { call, release } = await heldRun(t);
  for (const [method, params, field, name] of CALLS("plain")) {
    const value = await call(method, params);
    const sent = BYTES[name].toString("base64");
    assert.equal(typeof value[field], "string", `${method} answers ${field}`);
    assert.equal(value[field].length, sent.length, `${method}'s ${field} comes back at its length (${sent.length} base64 characters), not withheld: ${value[field].slice(0, 40)}`);
    assert.ok(value[field] === sent, `${method}'s ${field} comes back byte for byte`);
  }
  await release();
});

test("a value the runner holds, written as is inside a computer call's bytes (at each alignment) and in its stderr, is cut where it stands; the bytes around it come back as sent", { timeout: 180_000 }, async (t) => {
  const { call, release } = await heldRun(t);
  for (const [method, params, field, name] of CALLS("held")) {
    const value = await call(method, params);
    holdsNone(value, field, method);
    assert.equal(value[field].split("[redacted]").length - 1, AT.length, `${method}: each held value cut in place, nothing else`);
    const sent = as("held", BYTES[name]).toString("base64");
    const before = Math.floor((AT[0] - 3) / 3) * 4;
    assert.equal(value[field].slice(0, before), sent.slice(0, before), `${method}: the bytes before the first held value come back as sent`);
    assert.equal(value[field].slice(-1000), sent.slice(-1000), `${method}: the bytes after the last held value come back as sent`);
  }
  await release();
});

test("a computer call's bytes that hold a held value's base64 (a form found only decoded) are withheld whole", { timeout: 180_000 }, async (t) => {
  const { call, release } = await heldRun(t);
  for (const [method, params, field] of CALLS("encoded")) {
    const value = await call(method, params);
    holdsNone(value, field, method);
    assert.equal(value[field], "[redacted]", `${method}: the ${field} is withheld whole`);
  }
  await release();
});

test("a computer call's bytes that hold the base64 of a held value of the shortest length (8 characters) between unprintable bytes are withheld whole", { timeout: 180_000 }, async (t) => {
  // MUTATION: decoded binary read only for printable runs of 16 bytes or more answers each of these whole, and the 12
  // characters of base64 in it give the value back.
  const { call, release } = await heldRun(t);
  for (const [method, params, field] of CALLS("short")) {
    const value = await call(method, params);
    assert.equal(value[field], "[redacted]", `${method}: the ${field} is withheld whole`);
  }
  await release();
});

test("a failed exec over the owner's API, its folder not saved, answers the save's words alone: no ran and no answer in the body", { timeout: 180_000 }, async (t) => {
  const saves = [];
  const unsaved = async () => {
    const box = fakeComputer(await scratch());
    box.overrides["exec.run"] = () => ({ exitCode: 0, stdout: Buffer.from("printed\n").toString("base64"), stderr: "", timedOut: false, truncated: false });
    // The run's folder is not saved after an exec.run; any other call saves.
    const client = syncingClient(box.client, async ({ why }) => {
      saves.push(why);
      return why === "exec.run" ? { ok: false, error: { code: "refused", message: "the disk is full" } } : { ok: true, value: undefined };
    });
    return { computer: { kind: "desktop", computer: { ...box, client }, hello: HELLO }, release: async () => {} };
  };
  const { server, runId, release } = await heldRun(t, unsaved);
  const said = await server.api("POST", `/runs/${runId}/computer/call`, { method: "exec.run", params: { argv: ["build"], timeoutMs: 10_000 } });
  assert.equal(said.status, 200, JSON.stringify(said.body));
  assert.deepEqual(saves.filter((why) => why === "exec.run"), ["exec.run"]);
  assert.deepEqual(said.body, { ok: false, error: { code: "refused", message: "exec.run ran, but the run's folder could not be made durable: the disk is full" } });
  await release();
});
