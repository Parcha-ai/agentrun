// EXPERIMENTAL (codex-attach.ts): a held Codex TUI's sandbox is started by its runner as soon as the claim's inputs are
// placed (run-child-host.ts heldFor), not when the run's process gets round to asking for it: that process's spawn and
// imports take seconds, and the TUI's thread waits on the box. The ask then takes the computer already being made, with
// every phase it said so far replayed to it in order and each later one forwarded. Only on a run's first claim (no earlier
// claim can have made it a computer or turned one off), only with the runner's experiment switch on, only for a held,
// unrefused Codex TUI on a sandbox. A box its process never asks for is let go at the claim's release. No network: the
// computer is a stand-in.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const host = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { CODEX_CLI, CODEX_TUI_FLAG } = await import("../dist/attach-clis.js");

const KEY = randomBytes(32);
const HELD = { minutes: 30, tui: CODEX_CLI };
const SANDBOX = { mode: "sandbox", box: "default" };

/** heldFor over a stand-in computerForClaim: each call's given deps kept, its computer released into `released`. */
async function side(t, { epoch = 1, env = { [CODEX_TUI_FLAG]: "1" }, hold = HELD, place = SANDBOX } = {}) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-own", name: "agent-own" }, { id: "rev-own", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-own", agentId: "agent-own", revisionId: "rev-own" });
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "held-early-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const calls = [], released = [];
  let finish;
  const made = new Promise((resolve) => (finish = resolve));
  const computer = { release: async (why) => void released.push(why ?? "released") };
  const deps = { store, sealKey: KEY, env, data, computerForClaim: async (_launch, _store, given) => {
    calls.push(given);
    given.onStarting?.("starting the box");
    given.recordings?.say?.("a recording note");
    await made;
    return computer;
  } };
  const reads = { claim: { runId: "run-own", epoch }, run: { agentId: "agent-own", revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Hello." }, place, ...(hold ? { hold } : {}) }, revision: { kind: "agentic", body: {} }, claimed: {} };
  const held = host.heldFor(deps, reads, heldRedactor((text) => text), () => {});
  return { held, calls, released, computer, finish: () => finish() };
}
/** An ask as the run's process makes it, its phases kept in `said`. */
const askOf = (said, extra = {}) => ({
  hadComputer: async () => false,
  onStarting: (words) => void said.push(["starting", words]),
  onConnected: (words) => void said.push(["connected", words]),
  say: (words) => void said.push(["say", words]),
  ...extra,
});
const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Until `calls` holds one, or 5 s. */
async function asked(calls) {
  for (const end = Date.now() + 5_000; calls.length === 0 && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 5));
}

test("early computer: a first claim of a held Codex TUI on a sandbox starts its computer once its inputs are placed; the process's ask takes that one, its phases replayed then forwarded", async (t) => {
  const s = await side(t);
  await s.held.inputs();
  await asked(s.calls);
  assert.equal(s.calls.length, 1, "the computer was asked for at the inputs, before the process asked");
  assert.equal(await s.calls[0].hadComputer(), false, "a first claim had no computer before");
  assert.equal(s.calls[0].turnedOff, undefined, "and none turned off");
  const said = [];
  const handed = s.held.held.computer(askOf(said));
  await tick();
  assert.deepEqual(said, [["starting", "starting the box"], ["say", "a recording note"]], "what the making said before the ask, replayed in order");
  s.calls[0].onConnected("the box is up");
  assert.deepEqual(said.at(-1), ["connected", "the box is up"], "a phase after the ask goes straight to it");
  s.finish();
  assert.equal(await handed, s.computer, "the ask is handed the computer made early");
  assert.equal(s.calls.length, 1, "no second computer was made");
  await s.held.release();
  assert.deepEqual(s.released, ["ended"], "let go once at the claim's release");
});

test("early computer: a computer the process never asks for is let go at the claim's release", async (t) => {
  const s = await side(t);
  await s.held.inputs();
  await asked(s.calls);
  s.finish();
  await s.held.release();
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.released, ["ended"]);
});

test("early computer: a stop the process's ask carries reaches the computer still being made", async (t) => {
  const s = await side(t);
  await s.held.inputs();
  await asked(s.calls);
  const stop = new AbortController();
  const handed = s.held.held.computer(askOf([], { signal: stop.signal }));
  await tick();
  assert.equal(s.calls[0].signal.aborted, false);
  stop.abort(new Error("a person stopped the run"));
  assert.equal(s.calls[0].signal.aborted, true, "the making's signal follows the ask's");
  s.finish();
  await handed;
  await s.held.release();
});

test("early computer: none is started at the inputs off a first claim, off the switch, for a refused hold, a run that holds no Codex TUI or one on the runner", async (t) => {
  const cases = [
    ["a later claim", { epoch: 2 }],
    ["the switch off", { env: {} }],
    ["a refused hold", { hold: { ...HELD, refused: { message: "no key", fields: [], details: {} } } }],
    ["a hold without a TUI", { hold: { minutes: 30 } }],
    ["no hold", { hold: null }],
    ["a runner place", { place: { mode: "runner" } }],
  ];
  for (const [what, options] of cases) {
    const s = await side(t, options);
    await s.held.inputs();
    s.finish();
    const ask = askOf([]);
    assert.equal(await s.held.held.computer(ask), s.computer, `${what}: the ask is handed a computer`);
    assert.equal(s.calls.length, 1, `${what}: one computer made`);
    // Made with the ask's own callbacks: none of the runner's, which an early making would have had.
    assert.equal(s.calls[0].onStarting, ask.onStarting, `${what}: made at the ask, not at the inputs`);
    await s.held.release();
  }
});
