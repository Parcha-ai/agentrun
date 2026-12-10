// A desktop computer brings its kind's tools to a run on the runner. An agent names its computer (definition.computers
// [{kind: "desktop", provider}]), never the desktop's tools (definition.tools refuses them), so the run's spec binds,
// beside what the revision grants, the tools the CLAIMED computer brings as its groups offer them: computer_observe,
// computer_act, computer_screenshot, computer_op (a codemode script's other ops) and computer_request_handoff, by the
// kernel registry's own list
// (computerToolsFor), each once. They go through the run's
// one gate under the kind's settings key (`desktop`), so a deny refuses them in its words (naming desktop), the first of
// them turning the computer off for the run; a run whose desktop is set to deny starts none and is handed none of them
// (computer-all-denied.test.mjs). A run with no computer gets none of them.
// The pi spec (adapter-run-spec.ts) through specFor, the CLI spec (cli-run-spec.ts) through the runner on Codex's
// stand-in; the computer is --faux's desktop through the runner's one composer (computerDepsFrom), whose screen.shot is
// a grey screen. Loopback only: no provider, no key.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { specFor, toolNames } from "./runner-spec-support.mjs";
import { stranger } from "./fixtures/stranger.mjs";

const { computerToolsFor } = await import("../../run-adapters/dist/kernel/registry/index.js");
const { computerDepsFrom } = await import("../dist/workspace/index.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { deniedText } = await import("../dist/tool-gate.js");
const { computerOffText, computerOffWords } = await import("../dist/refusal-words.js");
const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { CODEX_STANDIN_ENV } = await import("../dist/adapters.js");
const { KIND_SKILLS } = await import("../dist/workspace/index.js");

/** The desktop's tools, as the kernel's registry lists them: imported, never retyped. */
const DESKTOP = computerToolsFor(["screen", "input.pointer", "input.keys"]);
const FAUX_DESKTOP = { kind: "desktop", provider: "faux-desktop" };
const DENY_DESKTOP = { desktop: { permission: "deny" } };
/** A model the pinned Codex runs its own code mode for, and one it does not (codexRunsCodeMode). */
const CODE_MODE_MODEL = "gpt-6-sol";
const CLASSIC_MODEL = "gpt-5.5";
const CLICK = { steps: [{ click: [10, 10] }] };

/** The runner's one composer over --faux's computers: a faux desktop for a claim whose agent names one. */
const fauxComposer = ({ store, sealKey }) => computerDepsFrom({ env: {}, store, sealKey, faux: fauxComputers() });
const callOf = (spec, name) => spec.session.tools.find((tool) => tool.name === name);
const ctx = (callId) => ({ callId, signal: new AbortController().signal, attempt: 0 });

test("pi: a run of an agent whose computer is a desktop is handed computer_screenshot, computer_act and computer_request_handoff, each once, beside what it was granted; a computer_screenshot call runs and answers a screenshot", async (t) => {
  assert.deepEqual([...DESKTOP], ["computer_observe", "computer_act", "computer_screenshot", "computer_op", "computer_request_handoff"], "the registry's tools for the faux desktop's groups");
  // computer_screenshot is granted too (the store keeps a body the API would refuse): it is bound once.
  const { spec } = await specFor(t, { body: { tools: ["read", "computer_screenshot"], computers: [FAUX_DESKTOP] }, computer: fauxComposer });
  const names = toolNames(spec);
  for (const name of DESKTOP) assert.equal(names.filter((given) => given === name).length, 1, `${name} is handed once: ${JSON.stringify(names)}`);
  assert.ok(names.includes("read"), "what the revision grants is still handed");
  assert.equal(await spec.gate({ callId: "g1", tool: "computer_screenshot", args: {} }), "allow", "desktop is allowed by default");
  const shot = await callOf(spec, "computer_screenshot").call({}, ctx("c1"));
  assert.notEqual(shot.isError, true, `the screenshot ran: ${shot.text}`);
  assert.ok(shot.images?.length === 1, `it answers the screen as an image: ${JSON.stringify({ ...shot, images: shot.images?.length })}`);
  const input = await callOf(spec, "computer_act").call(CLICK, ctx("c2"));
  assert.notEqual(input.isError, true, `the click ran: ${input.text}`);
  // A codemode script's `computer` is bound to the claimed computer's card (no ui group here: no app()), and reaches its
  // raw input through computer_op, bound for scripts alone, over the same computer.
  assert.deepEqual(spec.scriptComputer?.card.groups, ["screen", "input.pointer", "input.keys"], "the script's computer is the claimed one's card");
  assert.equal(callOf(spec, "computer_op").deferred, true, "computer_op is never listed to the model");
  const moved = await callOf(spec, "computer_op").call({ op: "input.act", args: { actions: [{ type: "move", at: [1, 1] }] } }, ctx("c3"));
  assert.notEqual(moved.isError, true, `computer_op ran: ${moved.text}`);
  assert.ok(!toolNames(spec).includes("computer_script"), "no computer_script");
});

test("pi: the agent's computer_request_handoff asks the person through the claim's hold: the call waits for their answer, never refused at once, and a stop ends the wait", async (t) => {
  const { spec } = await specFor(t, { body: { tools: ["read"], computers: [FAUX_DESKTOP] }, computer: fauxComposer });
  const stop = new AbortController();
  let settled = false;
  const call = callOf(spec, "computer_request_handoff").call({ instruction: "Sign in with your own password.", completion_condition: "The inbox shows." }, { callId: "h1", signal: stop.signal, attempt: 0 });
  void call.finally(() => (settled = true));
  // With no hold the hand-over has no port and answers at once, refused; held, it waits for the person.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(settled, false, `the hand-over waits for the person's answer: ${settled ? JSON.stringify(await call) : ""}`);
  stop.abort();
  let bound;
  const answer = await Promise.race([call, new Promise((_, reject) => (bound = setTimeout(() => reject(new Error("the hand-over's wait did not end on the stop within 5 s")), 5_000)))]);
  clearTimeout(bound);
  assert.doesNotMatch(answer.text ?? "", /not available|needs a|no host tool/i, `the stop ended the ask, not a missing port: ${answer.text}`);
});

/** The desktop's tools a spec lists to the model, and the ones it binds for a codemode script's nested calls alone. */
const listedAndScripts = (spec) => [DESKTOP.filter((name) => callOf(spec, name) && !callOf(spec, name).deferred), DESKTOP.filter((name) => callOf(spec, name)?.deferred === true)];

test("pi: an agent whose desktop's surface is tools is listed computer_observe, computer_act, computer_screenshot and the hand-over, computer_op bound for scripts alone, never computer_script", async (t) => {
  const { spec } = await specFor(t, { body: { tools: ["read"], computers: [{ ...FAUX_DESKTOP, surface: "tools" }] }, computer: fauxComposer });
  const names = toolNames(spec);
  assert.deepEqual(listedAndScripts(spec), [["computer_observe", "computer_act", "computer_screenshot", "computer_request_handoff"], ["computer_op"]], JSON.stringify(names));
  assert.ok(!names.includes("codemode") && !names.includes("computer_script"), "no code mode among the session's tools (the loop adds the host's), no computer_script");
});

test("pi: an agent whose desktop's surface is code is listed the hand-over alone, as every harness is, its per-step tools and computer_op bound for scripts alone", async (t) => {
  const { spec } = await specFor(t, { body: { tools: ["read"], computers: [{ ...FAUX_DESKTOP, surface: "code" }] }, computer: fauxComposer });
  assert.deepEqual(listedAndScripts(spec), [["computer_request_handoff"], ["computer_observe", "computer_act", "computer_screenshot", "computer_op"]], JSON.stringify(toolNames(spec)));
});

test("pi: a desktop run's codemode is the host's: pi carries no code mode of its own, and under desktop set to deny codemode is allowed while each computer tool a script would call is refused, the first in desktop's deny words with the desktop off for the run, the next short", async (t) => {
  for (const surface of [undefined, "code"]) {
    const { spec } = await specFor(t, { body: { tools: ["read"], computers: [{ ...FAUX_DESKTOP, ...(surface ? { surface } : {}) }] }, settings: DENY_DESKTOP, computer: fauxComposer });
    const own = (spec.adapter.ownTools ?? []).map((tool) => tool.name);
    assert.ok(!own.includes("codemode"), `surface ${surface}: no pi-native codemode beside the host's: ${JSON.stringify(own)}`);
    assert.equal(await spec.gate({ callId: "m1", tool: "codemode", args: { script: "return 1;" } }), "allow", `surface ${surface}: codemode is held to its own setting, not desktop's`);
    assert.deepEqual(await spec.gate({ callId: "n-op", tool: "computer_op", args: { op: "input.act", args: { actions: [] } } }), { deny: `${deniedText("desktop")} ${computerOffWords("desktop")}` }, `surface ${surface}: computer_op is refused in desktop's deny words, the desktop off for the run`);
    assert.deepEqual(await spec.gate({ callId: "n-act", tool: "computer_act", args: CLICK }), { deny: computerOffText("desktop") }, `surface ${surface}: computer_act is refused short`);
  }
});

test("pi: a run with no computer is handed none of the desktop's tools", async (t) => {
  const { spec } = await specFor(t, { body: { tools: ["read"] }, computer: fauxComposer });
  const names = toolNames(spec);
  assert.deepEqual(DESKTOP.filter((name) => names.includes(name)), [], `no desktop tool: ${JSON.stringify(names)}`);
});

test("pi: desktop set to deny on this server starts no desktop and hands none of its tools; a call of one anyway is refused at the run's gate in the deny words naming desktop's setting, the desktop then off for the run", async (t) => {
  const { spec } = await specFor(t, { body: { tools: ["read"], computers: [FAUX_DESKTOP] }, settings: DENY_DESKTOP, computer: fauxComposer });
  assert.deepEqual(DESKTOP.filter((name) => toolNames(spec).includes(name)), [], `no desktop tool is handed: ${JSON.stringify(toolNames(spec))}`);
  // The gate asks a kind's tool as its kind (tool-gate.ts askedAs), so its words name the setting the owner set: desktop.
  assert.deepEqual(await spec.gate({ callId: "d-act", tool: "computer_act", args: CLICK }), { deny: `${deniedText("desktop")} ${computerOffWords("desktop")}` }, "computer_act is refused in desktop's deny words");
  assert.deepEqual(await spec.gate({ callId: "d-shot", tool: "computer_screenshot", args: {} }), { deny: computerOffText("desktop") }, "computer_screenshot is refused short");
});

/** A loopback gateway answering OpenAI's Responses API with `text` (SSE). */
async function gateway(t, text) {
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    for await (const _chunk of req) void _chunk;
    const events = [{ type: "response.output_text.delta", delta: text }, { type: "response.completed", response: { usage: { input_tokens: 1000, output_tokens: 100 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** Every path under `dir` whose last segment is `name`. */
function findAll(dir, name, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.name === name) found.push(path);
    if (entry.isDirectory() && !entry.isSymbolicLink()) findAll(path, name, found);
  }
  return found;
}

/** The claim's spec, its release first keeping a copy of each CODEX_HOME under `dir` in `kept`: the release sweeps the
 *  CLI's scratch folder, its home with it, so the test reads the home the run had once the run has settled. */
function keepingHomes(spec, dir, kept) {
  return {
    ...spec,
    release: async () => {
      for (const home of findAll(dir, "codex-home")) cpSync(home, join(kept, String(readdirSync(kept).length), "codex-home"), { recursive: true });
      await spec.release?.();
    },
  };
}

/** A codex run on the runner path, on Codex's stand-in, its agent's computer --faux's desktop, whose model calls `tool`
 *  with `args` (its first message is the stand-in's call). `settings`: the server's tool settings; `composer`: the
 *  claim's computers (--faux's, or a stand-in). Returns the tools Codex was handed, the call's answer from Codex's
 *  session record (undefined when none came within 15 s), and the skills in its CODEX_HOME/skills, each name to its
 *  SKILL.md. `model`: the run's model; by default one Codex runs its own code mode for, so Codex is handed every tool
 *  (on a classic model the host's codemode is handed, and the tools a script reaches through it are not). */
async function codexCall(t, tool, args, settings, computer = FAUX_DESKTOP, composer = fauxComposer, model = CODE_MODE_MODEL) {
  const was = process.env.AGENTRUN_CODEX_STANDIN;
  process.env.AGENTRUN_CODEX_STANDIN = "1";
  t.after(() => (was === undefined ? delete process.env.AGENTRUN_CODEX_STANDIN : (process.env.AGENTRUN_CODEX_STANDIN = was)));
  const origin = await gateway(t, "Codex answered.");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-desktop-tools-"));
  const kept = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-desktop-tools-homes-"));
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    rmSync(kept, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Use the desktop.", harness: "codex", tools: ["read"], computers: [computer] } });
  if (settings) await server.settings.put("tool-settings", settings);
  const launch = { input: { content: `call ${tool} ${JSON.stringify(args)}` }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "openai", modelId: model } };
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  const sealKey = Buffer.alloc(32, 7);
  const env = {
    [CODEX_STANDIN_ENV]: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" } }),
    AGENT_MODEL_BASE_URL: origin,
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`,
    AGENT_MODEL_PRICE: "1,2,0.5",
  };
  const log = [];
  const { computerForClaim, computerDeps } = composer({ store, sealKey });
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey, routeOf: async () => assert.fail("a CLI run takes no pi route"), log: (line) => log.push(line), computerForClaim, computerDeps };
  runner = startRunner({
    store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000,
    createLoop: createDispatchLoop({
      launchOf: (runId) => store.runs.launch(runId),
      resolve: (name, given) => (name === "codex" ? createAdapterLoop(async (claim, run) => keepingHomes(await cliRunSpecFromLaunch(given, run, deps, claim), dir, kept)) : undefined),
    }),
  });
  const end = Date.now() + 90_000;
  let row;
  for (;;) {
    row = await server.runs.get("run-1");
    if (["ended", "parked", "failed", "stopped"].includes(row.state) && row.runner === null) break;
    if (Date.now() > end) throw new Error(`the run did not end: ${JSON.stringify(row)}; log ${JSON.stringify(log)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(["ended", "parked"].includes(row.state), `the run did its turn: ${JSON.stringify(row)}; log ${JSON.stringify(log)}`);
  // Codex's home as the claim's release found it (keepingHomes): the release follows the run's end commit, so it is waited for.
  for (const by = Date.now() + 15_000; !findAll(kept, "codex-home").length && Date.now() < by; ) await new Promise((resolve) => setTimeout(resolve, 25));
  const homes = findAll(kept, "codex-home");
  assert.equal(homes.length, 1, `one CODEX_HOME for the run: ${JSON.stringify(homes)}`);
  const rollouts = readdirSync(join(homes[0], "sessions"), { recursive: true }).map(String).filter((path) => path.endsWith(".jsonl"));
  assert.ok(rollouts.length >= 1, "Codex recorded its session");
  const record = () => readFileSync(join(homes[0], "sessions", rollouts[0]), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const outputs = () => record().filter((line) => line.payload?.type === "function_call_output").map((line) => String(line.payload.output));
  const by = Date.now() + 15_000;
  while (!outputs().length && Date.now() < by) await new Promise((resolve) => setTimeout(resolve, 50));
  const lines = record();
  const skillsDir = join(homes[0], "skills");
  const skills = existsSync(skillsDir) ? Object.fromEntries(readdirSync(skillsDir).filter((name) => existsSync(join(skillsDir, name, "SKILL.md"))).map((name) => [name, readFileSync(join(skillsDir, name, "SKILL.md"), "utf8")])) : {};
  return { handed: (lines[0].payload.dynamic_tools ?? []).map((given) => given.name), calls: lines.filter((line) => line.payload?.type === "function_call").map((line) => line.payload.name), answer: outputs()[0], skills };
}

/** A claim's computers with none to give: a phone setting's run with no phone, for what the claim lays from the setting
 *  alone. */
const noComposer = () => ({ computerForClaim: async () => ({ release: async () => {} }) });

test("codex: a desktop run's CODEX_HOME/skills holds desktop-computer, as Codex lists a revision's own skills", { timeout: 120_000 }, async (t) => {
  const { skills } = await codexCall(t, "read", { path: ".agents/skills/desktop-computer/SKILL.md" });
  assert.deepEqual(Object.keys(skills), ["desktop-computer"], "the kind skill is Codex's own");
  assert.equal(skills["desktop-computer"], KIND_SKILLS.desktop.text);
});

test("codex: a phone run's CODEX_HOME/skills holds phone-computer, and the model's read of .agents/skills/phone-computer/SKILL.md answers it", { timeout: 120_000 }, async (t) => {
  const { skills, answer } = await codexCall(t, "read", { path: ".agents/skills/phone-computer/SKILL.md" }, undefined, { kind: "phone", provider: "phone-harness" }, noComposer);
  assert.deepEqual(Object.keys(skills), ["phone-computer"], "the kind skill is Codex's own");
  assert.equal(skills["phone-computer"], KIND_SKILLS.phone.text);
  assert.ok(answer?.includes("# Using a phone"), `the read answered the skill: ${answer?.slice(0, 300)}`);
});

test("pi: phone set to deny refuses a phone run's computer_act in phone's words, the phone then off for the run, and a script's nested computer_op after it short", async (t) => {
  const { spec } = await specFor(t, { body: { tools: ["read"], computers: [{ kind: "phone", provider: "phone-harness" }] }, settings: { phone: { permission: "deny" } } });
  assert.deepEqual(await spec.gate({ callId: "p-act", tool: "computer_act", args: CLICK }), { deny: `${deniedText("phone")} ${computerOffWords("phone")}` }, "computer_act is refused in phone's deny words");
  for (const args of [{ op: "apps.open", args: { id: "com.android.settings" } }, { op: "input.act", args: { actions: [] } }]) {
    assert.deepEqual(await spec.gate({ callId: `p-${args.op}`, tool: "computer_op", args }), { deny: computerOffText("phone") }, `${args.op} is refused short`);
  }
});

test("codex: a run of an agent whose computer is a desktop is handed computer_screenshot, computer_act and computer_request_handoff, and the model's computer_screenshot call runs", { timeout: 120_000 }, async (t) => {
  const { handed, calls, answer } = await codexCall(t, "computer_screenshot", {});
  for (const name of DESKTOP) assert.ok(handed.includes(name), `${name} is among Codex's tools: ${JSON.stringify(handed)}`);
  assert.deepEqual(calls, ["computer_screenshot"], "the model's call reached Codex");
  assert.ok(answer !== undefined, "the call answered");
  assert.doesNotMatch(answer, /not available|Permission denied|error/i, `the screenshot ran: ${answer}`);
});

test("codex: an agent whose desktop's surface is code is handed every computer tool, computer_op among them (Codex's own code mode reaches only what it is handed), never computer_script, and the model's computer_op call runs", { timeout: 120_000 }, async (t) => {
  const { handed, answer } = await codexCall(t, "computer_op", { op: "input.act", args: { actions: [{ type: "move", at: [1, 1] }] } }, undefined, { ...FAUX_DESKTOP, surface: "code" });
  const computers = handed.filter((name) => DESKTOP.includes(name) || name === "computer_script");
  assert.deepEqual(computers, [...DESKTOP], `every computer tool, listed for Codex's own code mode: ${JSON.stringify(handed)}`);
  assert.ok(answer !== undefined, "the call answered");
  assert.doesNotMatch(answer, /not available|Permission denied|error|refused/i, `computer_op ran: ${answer}`);
});

test("codex: on a classic model, whose scripts Codex does not run, an agent whose desktop's surface is code is handed the host's codemode and computer_request_handoff, and the desktop tools a script reaches through codemode are not listed; its desktop skill sends it to codemode", { timeout: 120_000 }, async (t) => {
  const { handed, calls, answer, skills } = await codexCall(t, "read", { path: "AGENTS.md" }, undefined, { ...FAUX_DESKTOP, surface: "code" }, fauxComposer, CLASSIC_MODEL);
  assert.ok(handed.includes("codemode"), `the host's codemode is handed: ${JSON.stringify(handed)}`);
  // The desktop skill this Codex session lists sends it to codemode: computer_op only for a session with no codemode.
  const skill = skills["desktop-computer"] ?? "";
  assert.match(skill.replace(/\s+/g, " "), /Codex on any other model has `codemode`/, "the skill tells this session it has codemode");
  for (const part of skill.split("\n\n").filter((part) => /\bcomputer_op\b/.test(part))) assert.ok(part.startsWith("**When your tools have no `codemode`**"), `computer_op is named only for a session with no codemode: ${part.slice(0, 80)}`);
  assert.deepEqual(handed.filter((name) => DESKTOP.includes(name) || name === "computer_script"), ["computer_request_handoff"], `only the handoff is listed: ${JSON.stringify(handed)}`);
  assert.deepEqual(calls, ["read"], "the model's read reached Codex");
  assert.ok(answer !== undefined, "the read answered");
});

test("codex: desktop set to deny on this server starts no desktop and hands Codex none of its tools or its skill, and the run's read runs to the run's end", { timeout: 120_000 }, async (t) => {
  let launches = 0;
  const counting = (made) => {
    const composed = fauxComposer(made);
    return { ...composed, computerDeps: { ...composed.computerDeps, launch: (...args) => { launches += 1; return composed.computerDeps.launch(...args); } } };
  };
  const { handed, calls, answer, skills } = await codexCall(t, "read", { path: "AGENTS.md" }, DENY_DESKTOP, FAUX_DESKTOP, counting);
  assert.equal(launches, 0, "no desktop was made");
  assert.deepEqual(DESKTOP.filter((name) => handed.includes(name)), [], `no desktop tool is handed: ${JSON.stringify(handed)}`);
  assert.equal(skills["desktop-computer"], undefined, `no desktop skill in CODEX_HOME: ${JSON.stringify(Object.keys(skills))}`);
  assert.deepEqual(calls, ["read"], "the model's read reached Codex");
  assert.ok(answer !== undefined, "the read answered");
  assert.doesNotMatch(answer, /Permission denied/, `the read was not refused: ${answer}`);
});
