// The kernel registry's computer tools: a run whose computer is a desktop or a phone sees the host tools of its shell
// plus the computer's tools its groups offer (computer_observe, computer_act, computer_screenshot, computer_op for a
// codemode script's other ops, and the hand-over), under its kind's settings key, and nothing else. Each runs on the hands'
// one computer port, its value back as the answer's structured value with images' data left out, its images in the
// answer's images. A computer tool the run does not have is refused in words. A browser computer is no kind of the
// registry's: its tools are the host's browser tool's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPABILITY_KINDS, COMPUTER_OP_TOOL, COMPUTER_TOOL_SCHEMAS, computerOpsFor, computerToolDefs, computerToolsFor, createRegistry, hostToolDefs, NEEDS_A_COMPUTER } from "@parcha/agentrun-kernel/kernel";
import { fakeComputerPort, PNG, refusal } from "./registry-ports.mjs";
import { localHands } from "./registry-support.mjs";

const answer = (text) => async () => ({ text });
const script = async (args) => ({ text: `ran ${args.code}` });
const injected = { read: answer("read"), write: answer("write"), edit: answer("edit"), bash: answer("bash") };
const LOCAL = ["read", "write", "edit", "bash"];
const HANDOFF = "computer_request_handoff";
const MAC = ["ui", "screen", "input.pointer", "input.keys", "apps", "exec", "files"];
const handsWith = (ports) => ({ ...localHands().hands, ...ports });

test("the computer's tools follow the host tools, as its groups offer them: computer_op where an op past the step tools is offered; no computer_script", () => {
  assert.deepEqual(CAPABILITY_KINDS, ["desktop", "phone", "embedded"], "a browser is no kind of the registry's");
  const mac = createRegistry({ maxExecS: 600, shell: "local", kinds: ["desktop"], groups: MAC, executors: injected });
  assert.deepEqual(mac.list().map((def) => def.name), [...LOCAL, "computer_observe", "computer_act", "computer_screenshot", COMPUTER_OP_TOOL, HANDOFF]);
  // An executor the host still hands for computer_script is never listed: no computer has it.
  const stale = createRegistry({ maxExecS: 600, shell: "local", kinds: ["desktop"], groups: MAC, executors: { ...injected, computer_script: script } });
  assert.ok(!stale.list().some((def) => def.name === "computer_script"));
  // No screen: no screenshot; ui alone has no op past the step tools: no computer_op.
  assert.deepEqual(computerToolsFor(["ui"]), ["computer_observe", "computer_act", HANDOFF]);
  // A shell alone: computer_op (shell.run) and the hand-over.
  assert.deepEqual(computerToolsFor(["exec"]), [COMPUTER_OP_TOOL, HANDOFF]);
  // No kinds: today's rows, unchanged.
  assert.deepEqual(createRegistry({ maxExecS: 600, shell: "local", executors: injected }).list(), hostToolDefs({ maxExecS: 600, shell: "local" }));
});

test("each tool's definition: its kind's gate name and settings key, the generated schema (the screenshot's with save_as); a look is replay-safe, an act or an op is not", () => {
  for (const kind of ["desktop", "phone"]) {
    const defs = computerToolDefs(kind, MAC);
    assert.deepEqual(defs.map((def) => [def.name, def.gateName, def.settingsKey, def.replaySafe]), [
      ["computer_observe", `host:${kind}/computer_observe`, kind, true],
      ["computer_act", `host:${kind}/computer_act`, kind, false],
      ["computer_screenshot", `host:${kind}/computer_screenshot`, kind, true],
      [COMPUTER_OP_TOOL, `host:${kind}/${COMPUTER_OP_TOOL}`, kind, false],
      [HANDOFF, `host:${kind}/${HANDOFF}`, kind, false],
    ]);
    for (const def of defs.slice(0, 2)) assert.equal(def.parameters, COMPUTER_TOOL_SCHEMAS[def.name]);
    // The screenshot's: the generated one, and save_as, the run's own (the run's hands answer it, never the computer).
    const { save_as, ...surface } = defs[2].parameters.properties;
    assert.deepEqual({ ...defs[2].parameters, properties: surface }, COMPUTER_TOOL_SCHEMAS.computer_screenshot);
    assert.equal(save_as.type, "string");
    const ops = defs[3].parameters.properties.op.enum;
    assert.ok(ops.includes("shell.run") && ops.includes("files.write") && !ops.includes("act") && !ops.includes("observe"), `computer_op's op is a computer op no step tool runs: ${JSON.stringify(ops)}`);
  }
  assert.deepEqual(computerOpsFor(MAC), ["input.act", "apps.list", "apps.open", "shell.run", "files.read", "files.write", "files.list", "files.stat"]);
  assert.deepEqual(computerOpsFor(["ui", "screen"]), []);
});

test("computer_op runs an op on the computer port, its value the answer's structured value; it refuses an op a step tool runs, and one the computer has not", async () => {
  const computer = fakeComputerPort({ answers: { "shell.run": (args) => ({ value: { exitCode: 0, stdout: `ran ${args.command}` }, text: `ran ${args.command}`, images: [] }) } });
  const registry = createRegistry({ maxExecS: 600, shell: "local", kinds: ["desktop"], groups: MAC, executors: injected });
  const hands = handsWith({ computer });
  const ran = await registry.invoke(COMPUTER_OP_TOOL, { op: "shell.run", args: { command: "id" } }, { hands });
  assert.deepEqual(ran.structured, { exitCode: 0, stdout: "ran id" });
  const stepped = await registry.invoke(COMPUTER_OP_TOOL, { op: "act", args: { steps: [] } }, { hands });
  assert.match(stepped.error, /computer_op does not run act: call computer_act/);
  assert.ok((await registry.invoke(COMPUTER_OP_TOOL, { op: "launch.missiles", args: {} }, { hands })).error);
  assert.deepEqual(computer.calls, [["shell.run", { command: "id" }]], "only the op it runs reached the computer");
});

test("observe, act and screenshot run on the computer port: the surface's text, its images, its value with image data left out", async () => {
  const image = { type: "image", mimeType: "image/png", data: PNG, width: 1, height: 1 };
  const computer = fakeComputerPort({
    answers: {
      observe: () => ({ value: { id: "s1", outline: "state s1", image }, text: "state s1\n@e1 button \"Save\"", images: [image] }),
      act: (args) => ({ value: { steps: [{ route: "semantic", verified: true }], state: "s2", changed: true }, text: `1. press: semantic, verified (${args.steps.length})`, images: [] }),
    },
  });
  const registry = createRegistry({ maxExecS: 600, shell: "local", kinds: ["phone"], groups: MAC, executors: injected });
  const hands = handsWith({ computer });
  const seen = await registry.invoke("computer_observe", { image: true }, { hands });
  assert.equal(seen.text, "state s1\n@e1 button \"Save\"");
  assert.deepEqual(seen.images, [image]);
  assert.deepEqual(seen.structured, { id: "s1", outline: "state s1", image: { type: "image", mimeType: "image/png", width: 1, height: 1 } });
  const acted = await registry.invoke("computer_act", { steps: [{ press: "@e1" }] }, { hands });
  assert.equal(acted.text, "1. press: semantic, verified (1)");
  assert.equal(acted.images, undefined);
  await registry.invoke("computer_screenshot", { region: [0, 0, 10, 10] }, { hands });
  assert.deepEqual(computer.calls, [["observe", { image: true }], ["act", { steps: [{ press: "@e1" }] }], ["screenshot", { region: [0, 0, 10, 10] }]]);
});

test("the computer's refusal is the answer's error, in its words", async () => {
  const registry = createRegistry({ maxExecS: 600, shell: "local", kinds: ["desktop"], groups: MAC, executors: injected });
  const said = await registry.invoke("computer_act", { steps: [{ click: [1, 2] }] }, { hands: handsWith({ computer: fakeComputerPort({ refuse: refusal("stale", "the window changed since s1") }) }) });
  assert.equal(said.error, "the window changed since s1");
});

test("a computer tool the run does not have is refused in words, and nothing runs", async () => {
  const { hands } = localHands();
  const local = createRegistry({ maxExecS: 600, shell: "local", executors: injected });
  assert.equal((await local.invoke("computer_observe", {}, { hands })).error, "computer_observe needs a desktop computer: set this agent's computer to desktop (Settings → Computers). A phone computer has it too.");
  assert.equal((await local.invoke("nothing_here", {}, { hands })).error, "there is no host tool nothing_here in this run");
  const noScreen = createRegistry({ maxExecS: 600, shell: "local", kinds: ["phone"], groups: ["ui", "input.touch"], executors: injected });
  assert.equal((await noScreen.invoke("computer_screenshot", {}, { hands })).error, "computer_screenshot is not offered by this phone computer: it offers ui, input.touch");
  // Listed, but the hands have no port: the kind's words.
  const desktop = createRegistry({ maxExecS: 600, shell: "local", kinds: ["desktop"], groups: MAC, executors: injected });
  assert.equal((await desktop.invoke("computer_observe", {}, { hands })).error, "computer_observe needs a desktop computer: set this agent's computer to desktop (Settings → Computers).");
});

test("the background tools' refusal with no computer names the setting", async () => {
  assert.equal(NEEDS_A_COMPUTER, "Background programs need a computer: run this agent with a sandbox computer (Settings → Computers; place sandbox in the v2 API).");
  const { hands } = localHands();
  const registry = createRegistry({ maxExecS: 600, shell: "local", kinds: ["desktop"], groups: MAC, executors: injected });
  assert.equal((await registry.invoke("bash_background", { command: "true" }, { hands })).error, NEEDS_A_COMPUTER);
});

test("only an abort throws: a computer tool whose call has aborted rejects", async () => {
  const registry = createRegistry({ maxExecS: 600, shell: "local", kinds: ["desktop"], groups: MAC, executors: injected });
  const hands = handsWith({ computer: fakeComputerPort() });
  await assert.rejects(registry.invoke("computer_observe", {}, { hands, signal: AbortSignal.abort(Object.assign(new Error("aborted"), { name: "AbortError" })) }), (error) => error.name === "AbortError");
});

test("the generated schemas are what model APIs take: inline, closed, no draft-04 tuples", () => {
  const text = JSON.stringify(COMPUTER_TOOL_SCHEMAS);
  assert.ok(!text.includes("$ref") && !text.includes('"items":['));
  for (const schema of Object.values(COMPUTER_TOOL_SCHEMAS)) assert.deepEqual([schema.type, schema.additionalProperties], ["object", false]);
  assert.deepEqual(COMPUTER_TOOL_SCHEMAS.computer_act.required, ["steps"]);
  assert.ok(!("computer_script" in COMPUTER_TOOL_SCHEMAS), "no computer_script schema");
});

test("only an embedded device offering wasm gets the device call, gated and never replayed", async () => {
  const registry = (kind, groups) => createRegistry({ maxExecS: 600, shell: "none", kinds: [kind], groups, executors: injected });
  const embedded = registry("embedded", ["wasm"]);
  const tool = "computer_wasm_run";
  const def = embedded.get(tool);
  assert.deepEqual(embedded.list().map((entry) => entry.name), ["read", "write", "edit", tool]);
  assert.equal(def.gateName, "host:embedded/computer_wasm_run");
  assert.equal(def.settingsKey, "embedded");
  assert.equal(def.replaySafe, false);
  const receipt = { outcome: "completed", result: 1 };
  const computer = fakeComputerPort({ answers: { "wasm.run": () => ({ value: receipt, text: JSON.stringify(receipt), images: [] }) } });
  const hands = handsWith({ computer });
  const args = { tool: "count", wat: '(module (func (export "run") (result i32) i32.const 1))' };
  for (const other of [registry("desktop", ["wasm"]), registry("phone", ["wasm"]), registry("embedded", ["screen"])]) {
    assert.equal(other.get(tool), undefined);
    assert.ok((await other.invoke(tool, args, { hands })).error);
  }
  assert.deepEqual((await embedded.invoke(tool, args, { hands })).structured, receipt);
  assert.deepEqual(computer.calls, [["wasm.run", args]]);
});

test("the frame travels as a parameter of one non-replayable Wasm call", async () => {
  const registry = createRegistry({ maxExecS: 600, shell: "none", kinds: ["embedded"], groups: ["wasm"], executors: injected });
  const def = registry.get("computer_wasm_run");
  assert.equal(def.parameters.properties.frame.type, "string");
  assert.match(def.parameters.properties.frame.description, /8192/);
  assert.equal(def.replaySafe, false);
  const args = { tool: "circle", wat: '(module (func (export "run") (result i32) i32.const 1))', frame: "01".repeat(4096) };
  const computer = fakeComputerPort({ answers: { "wasm.run": () => ({ value: {}, text: "{}", images: [] }) } });
  await registry.invoke("computer_wasm_run", args, { hands: handsWith({ computer }) });
  assert.deepEqual(computer.calls, [["wasm.run", args]]);
});
