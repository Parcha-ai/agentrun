import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { pairBodyOf, pairRefusal } from "../dist/computer-attach.js";
import { computerIssues } from "../dist/computer-setting.js";
import { runScript } from "../dist/runner/meta-tools.js";
import { labelOf, outcomeOf } from "../dist/timeline/labels.js";
import { computerDenied, runGate } from "../dist/tool-gate.js";
import { settingsIssues } from "../dist/tool-plane.js";
import { pairedEntry } from "../dist/workspace/attached-computers.js";
import { specFor, toolNames } from "./runner-spec-support.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { computerDepsFrom } = await import("../dist/workspace/index.js");
const { auditWriterOf } = await import("../dist/learn/audit.js");

const computer = { kind: "embedded", provider: "cmp-abcdefghijklmnop" };
const hello = {
  protocol: "0.3", version: "0.3.0", kind: "embedded", os: "esp-idf", arch: "xtensa", groups: ["wasm"],
  device: { maker: "M5Stack", model: "StackChan K151" }, features: { "wasm.named": true, "wasm.mic_event": true },
};
const wasm = "computer_wasm_run";
const authorized = { computer, tools: [], toolSettings: { embedded: { permission: "allow" } } };

test("an embedded pairing serves only Wasm and needs the device protocol and group", () => {
  const body = { code: "K7PD-W3QX", name: "Board", hello };
  assert.deepEqual(pairBodyOf(body), body);
  assert.equal(pairRefusal("Board", hello), undefined);
  for (const wrong of [{ protocol: "0.2" }, { os: "linux" }, { groups: ["wasm", "exec"] }]) {
    assert.ok(pairRefusal("Board", { ...hello, ...wrong }));
  }
  const entry = pairedEntry({ id: computer.provider, name: body.name, hello }, KINDS);
  assert.deepEqual(entry.kinds, ["embedded"]);
  assert.deepEqual(entry.mounts, []);
  assert.deepEqual(computerIssues(computer, "computer"), []);
  for (const field of [{ persistent: true }, { exec: true }, { surface: "tools" }, { record: true }]) {
    assert.equal(computerIssues({ ...computer, ...field }, "computer")[0].reason, "not_allowed");
  }
});

test("audit runs cannot repeat an embedded action", () => {
  assert.equal(auditWriterOf({ body: { computer, tools: [] }, mcpPin: null }), wasm);
});

test("the embedded key alone gates Wasm, and a server denial wins over an agent grant", async () => {
  const allow = { embedded: { permission: "allow" } };
  const deny = { embedded: { permission: "deny" } };
  assert.deepEqual(settingsIssues(allow), []);
  assert.deepEqual(settingsIssues(deny), []);
  assert.ok(settingsIssues({ embedded: { permission: "ask" } }).length);
  for (const [agent, server] of [[allow, deny], [deny, {}], [{}, {}], [{}, allow]]) {
    const revision = { kind: "agentic", body: { computer, tools: [], toolSettings: agent } };
    const read = () => ({ settings: server, problems: [] });
    assert.equal(computerDenied(revision, "none", read()), "embedded");
    const gate = runGate({ root: "/", work: "/" }, "run", revision, read, true);
    assert.match((await gate.decide(wasm, {})).deny, /embedded/i);
    assert.equal(gate.policy("computer_act"), "allow");
  }
});

test("a denied embedded computer is never acquired and brings no tool or skill", async (t) => {
  for (const [body, permission] of [[authorized, "deny"], [{ computer, tools: [] }, "allow"]]) {
    const { spec } = await specFor(t, {
      body, settings: { embedded: { permission } },
      computer: ({ store, sealKey }) => computerDepsFrom({ env: {}, store, sealKey }),
    });
    assert.ok(!toolNames(spec).includes(wasm));
    assert.doesNotMatch(spec.session.system.join("\n"), /board-wasm/);
  }
});

const claimed = (hello, call) => () => ({
  computerForClaim: async () => ({ computer: { kind: "embedded", hello, computer: { client: { call } } }, release: async () => {} }),
});

test("Code Mode gets a non-replayable Wasm tool and inline guidance without host file tools", async (t) => {
  const sent = [];
  const { spec } = await specFor(t, {
    body: authorized,
    settings: { desktop: { permission: "deny" }, phone: { permission: "deny" } },
    computer: claimed(hello, async (method, params) => {
      sent.push({ method, params });
      const bytes = Buffer.from(params.module, "base64");
      return { ok: true, value: { tool: params.tool, moduleBytes: bytes.length, moduleSha256: createHash("sha256").update(bytes).digest("hex"),
        sequence: 1, outcome: "completed", result: 42, runtimeUs: 1234, elapsedMs: 4, effects: [], effectsApplied: false } };
    }),
  });
  assert.deepEqual(toolNames(spec).filter((name) => /^(computer_|read$|write$|bash$)/.test(name)), [wasm]);
  const tool = spec.session.tools.find((one) => one.name === wasm);
  assert.equal(tool.replay, "never");
  assert.equal(tool.deferred, true, "a harness with Code Mode must offer Wasm through the script surface");
  const prompt = spec.session.system.join("\n");
  assert.match(prompt, /<skill name="board-wasm">[\s\S]*tools\.computer_wasm_run[\s\S]*board\.emit/);
  // The virtual board accepts only reviewed binaries. A model needs the exact routine in its loaded skill.
  const routine = readFileSync(new URL("../../../examples/board/dance.wat", import.meta.url), "utf8").trim();
  assert.ok(prompt.includes(routine), "the skill must supply the reviewed dance");
  assert.match(prompt, /26 degrees/);
  const signal = new AbortController().signal;
  const script = `return await tools.computer_wasm_run({ wat: '(module (func (export "run") (result i32) i32.const 42))', tool: "count" })`;
  const answer = await runScript(script, spec.session.tools, {
    memo: async (_, value) => value,
    async call(name, args, callId) {
      assert.equal(name, wasm);
      assert.equal(await spec.gate({ callId, tool: name, args }), "allow");
      return { ...await tool.call(args, { callId, signal, attempt: 0 }), fresh: true };
    },
  }, signal);
  assert.ok(!answer.isError, answer.text);
  assert.match(answer.text, /42/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "wasm.run");
  assert.deepEqual(Object.keys(sent[0].params).sort(), ["module", "tool"]);
  assert.equal(sent[0].params.tool, "count");
  const guest = await WebAssembly.instantiate(Buffer.from(sent[0].params.module, "base64"));
  assert.equal(guest.instance.exports.run(), 42);
});

test("microphone guidance follows the attached board capability", async (t) => {
  for (const enabled of [false, true]) {
    const features = { ...hello.features, "wasm.mic_event": enabled };
    const { spec } = await specFor(t, { body: authorized, computer: claimed({ ...hello, features }, assert.fail) });
    const system = spec.session.system.join("\n");
    assert.match(system, /board-wasm/);
    assert.equal(system.includes("board.mic_peak"), enabled);
  }
});

test("only a named StackChan gets the shipped guidance and no hello supplies instructions", async (t) => {
  for (const change of [{ device: { ...hello.device, model: "Untrusted instructions" } }, { features: {} }]) {
    const { spec } = await specFor(t, { body: authorized, computer: claimed({ ...hello, ...change }, assert.fail) });
    assert.doesNotMatch(spec.session.system.join("\n"), /board-wasm|Untrusted instructions/);
  }
});

test("Timeline names the guest and distinguishes completion, rejection and missing receipts", () => {
  const receipt = (answer) => outcomeOf(wasm, { text: JSON.stringify(answer), isError: false });
  assert.equal(labelOf(wasm, { tool: "count" }), "Run count on the device");
  assert.equal(labelOf(wasm, { tool: "bad name" }), "Run WebAssembly on the device");
  assert.deepEqual(receipt({ outcome: "completed", result: 42, runtimeUs: 1234 }), { failed: false, text: "returned 42 · 1.234 ms on device" });
  assert.deepEqual(receipt({ outcome: "rejected", reason: "instruction limit", runtimeUs: 87 }), { failed: true, text: "instruction limit · 87 us on device" });
  for (const reason of ["<tag>", "a".repeat(257), "line\nbreak"]) {
    assert.deepEqual(receipt({ outcome: "rejected", reason }), { failed: true, text: "module stopped" });
  }
  assert.equal(outcomeOf(wasm, { text: "disconnected", isError: true }), undefined);
});

const spoken = { ...hello, features: { ...hello.features, "wasm.voice_ulaw8": true } };
const say = {
  tool: "announce",
  wat: '(module (import "board" "emit" (func $emit (param i32 i32))) (func (export "run") (result i32) i32.const 3 i32.const 3 call $emit i32.const 1))',
  voice_file: "cue.wav",
};

// Ten milliseconds of silence. Each zero sample must arrive as 0xff in the guest's final section.
const wave = Buffer.concat([
  Buffer.from("52494646c400000057415645666d74201000000001000100401f0000803e00000200100064617461a0000000", "hex"),
  Buffer.alloc(160),
]);

test("Code Mode can play a bounded WAV uploaded with this run without granting file tools", async (t) => {
  const sent = [];
  const { spec } = await specFor(t, {
    body: authorized,
    uploads: [
      { path: "input_files/cue.wav", text: wave, contentType: "audio/wav" },
      { path: "input_files/large.wav", text: Buffer.alloc(66_001), contentType: "audio/wav" },
      { path: "references/other.wav", text: wave, contentType: "audio/wav" },
    ],
    computer: claimed(spoken, async (method, params) => {
      sent.push({ method, params });
      const bytes = Buffer.from(params.module, "base64");
      return { ok: true, value: { tool: params.tool, moduleBytes: bytes.length, moduleSha256: createHash("sha256").update(bytes).digest("hex"),
        sequence: 1, outcome: "completed", result: 1, runtimeUs: 72, elapsedMs: 15, effects: [{ kind: "clip", value: 3 }], effectsApplied: true } };
    }),
  });
  assert.deepEqual(toolNames(spec).filter((name) => /^(computer_|read$|write$|bash$)/.test(name)), [wasm]);
  const tool = spec.session.tools.find((one) => one.name === wasm);
  assert.equal(tool.inputSchema.properties.voice_file.type, "string");
  assert.match(spec.session.system.join("\n"), /voice_file[\s\S]*clip 3/);
  const signal = new AbortController().signal;
  for (const voice_file of ["../references/other.wav", "other.wav", "large.wav", "missing.wav"]) {
    const res = await tool.call({ ...say, voice_file }, { callId: "bad", signal, attempt: 0 });
    assert.equal(res.isError, true, res.text);
  }
  assert.equal(sent.length, 0, "never substitute a built-in clip for an invalid upload");
  const answer = await runScript(`return await tools.computer_wasm_run(${JSON.stringify(say)})`, spec.session.tools, {
    memo: async (_, value) => value,
    async call(name, args, callId) {
      assert.equal(name, wasm);
      assert.equal(await spec.gate({ callId, tool: name, args }), "allow");
      return { ...await tool.call(args, { callId, signal, attempt: 0 }), fresh: true };
    },
  }, signal);
  assert.ok(!answer.isError, answer.text);
  assert.match(answer.text, /effectsApplied/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "wasm.run");
  assert.deepEqual(Object.keys(sent[0].params).sort(), ["module", "tool"]);
  const guest = new WebAssembly.Module(Buffer.from(sent[0].params.module, "base64"));
  const sections = WebAssembly.Module.customSections(guest, "board.voice.ulaw8");
  assert.deepEqual(sections.map((section) => Buffer.from(section)), [Buffer.alloc(80, 0xff)]);
});

test("no voice carries across runs, and an older device gets no voice instructions", async (t) => {
  for (const board of [hello, spoken]) {
    const { spec } = await specFor(t, { body: authorized, computer: claimed(board, assert.fail) });
    const tool = spec.session.tools.find((one) => one.name === wasm);
    const res = await tool.call(say, { callId: "absent", signal: new AbortController().signal, attempt: 0 });
    assert.equal(res.isError, true);
    assert.equal(spec.session.system.join("\n").includes("voice_file"), board === spoken);
  }
});

test("direct run uploads work and two different inputs with the same name are ambiguous", async (t) => {
  const sent = [];
  const { spec } = await specFor(t, {
    body: authorized,
    uploads: ["cue.wav", "match.wav", "input_files/match.wav"].map((path) => ({ path, text: wave, contentType: "audio/wav" })),
    computer: claimed(spoken, async (method, params) => {
      sent.push(method);
      const bytes = Buffer.from(params.module, "base64");
      return { ok: true, value: { tool: params.tool, moduleBytes: bytes.length, moduleSha256: createHash("sha256").update(bytes).digest("hex"),
        sequence: 1, outcome: "completed", result: 1, runtimeUs: 32, elapsedMs: 12, effects: [{ kind: "clip", value: 3 }], effectsApplied: true } };
    }),
  });
  const tool = spec.session.tools.find((one) => one.name === wasm);
  const call = { signal: new AbortController().signal, attempt: 0 };
  const ambiguous = await tool.call({ ...say, voice_file: "match.wav" }, { ...call, callId: "ambiguous" });
  assert.equal(ambiguous.isError, true, "never guess between two uploads");
  assert.deepEqual(sent, []);
  const direct = await tool.call(say, { ...call, callId: "direct" });
  assert.ok(!direct.isError, direct.text);
  assert.deepEqual(sent, ["wasm.run"]);
});

test("the inline skill distinguishes a simulation from evidence of physical playback", async (t) => {
  for (const simulated of [false, true]) {
    const features = { ...spoken.features, "wasm.simulated": simulated };
    const { spec } = await specFor(t, { body: authorized, computer: claimed({ ...spoken, features }, assert.fail) });
    assert.equal(spec.session.system.join("\n").includes("You are connected to a simulator."), simulated);
  }
});

test("the loaded clap example runs once in Code Mode and the guest checks the event before moving", async (t) => {
  const event = "3b".repeat(16);
  const peak = 2134;
  const sent = [];
  const { spec } = await specFor(t, {
    body: { computer, tools: [], toolSettings: { embedded: { permission: "allow" } } },
    computer: claimed(hello, async (method, params) => {
      const bytes = Buffer.from(params.module, "base64");
      sent.push({ method, params });
      const effects = [];
      const guest = await WebAssembly.instantiate(bytes, { board: {
        mic_peak: () => peak,
        emit: (kind, value) => effects.push({ kind: ["display", "led", "pan", "clip"][kind], value }),
      } });
      return { ok: true, value: { tool: params.tool, moduleBytes: bytes.length, moduleSha256: createHash("sha256").update(bytes).digest("hex"),
        sequence: 1, outcome: "completed", result: guest.instance.exports.run(), elapsedMs: 4, effects, effectsApplied: false } };
    }),
  });
  const tool = spec.session.tools.find((one) => one.name === wasm);
  assert.deepEqual(tool.inputSchema.properties.preset.enum, ["dance", "mail", "clap"]);
  assert.deepEqual([tool.inputSchema.properties.peak.minimum, tool.inputSchema.properties.peak.maximum], [500,32768]);
  const prompt = spec.session.system.join("\n");
  const script = /return await tools\.computer_wasm_run\(\{ preset: "clap", event: "EVENT_ID", peak: PEAK \}\);/.exec(prompt)?.[0];
  assert.ok(script, "the loaded skill contains a copyable clap call");
  const signal = new AbortController().signal;
  const result = await runScript(script.replace("EVENT_ID",event).replace("PEAK",String(peak)), spec.session.tools, {
    memo: async (_, value) => value,
    async call(name, args, callId) {
      assert.equal(name, wasm);
      assert.equal(await spec.gate({ callId, tool: name, args }), "allow");
      return { ...await tool.call(args, { callId, signal, attempt: 0 }), fresh: true };
    },
  }, signal);
  assert.ok(!result.isError, result.text);
  assert.equal(sent.length, 1);
  const [{ method, params }] = sent;
  assert.equal(method, "wasm.run");
  assert.deepEqual([params.tool, params.event], ["clap", event]);
  for (const reading of [0, peak - 1, peak]) {
    const outputs = [];
    const guest = await WebAssembly.instantiate(Buffer.from(params.module, "base64"), {
      board: { mic_peak: () => reading, emit: (kind, value) => outputs.push([kind, value]) },
    });
    assert.equal(guest.instance.exports.run(), reading === peak ? 1 : 0);
    assert.deepEqual(outputs, reading === peak ? [[1,255],[2,-45],[2,45],[2,-45],[2,45],[2,0],[3,2]] : []);
  }
});
