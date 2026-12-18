import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { metaTools, runScript } from "../dist/runner/meta-tools.js";
import { outcomeOf } from "../dist/timeline/labels.js";
import { specFor } from "./runner-spec-support.mjs";

const computer = { kind: "embedded", provider: "cmp-abcdefghijklmnop" };
const action = "computer_wasm_run";
const base = { protocol: "0.3", version: "0.3.0", kind: "embedded", os: "esp-idf", arch: "xtensa", groups: ["wasm"] };
const board = { maker: "M5Stack", model: "StackChan K151" };
const all = { "wasm.named": true, "wasm.simulated": true, "wasm.frame_mono": true, "wasm.wait_ms": true, "wasm.mic_event": true, "wasm.voice_ulaw8": true };
const event = "bc".repeat(16);
const peak = 1324;
const kinds = ["display", "led", "pan", "clip", "frame", "wait"];
const cue = Buffer.concat([Buffer.from("52494646c400000057415645666d74201000000001000100401f0000803e00000200100064617461a0000000", "hex"), Buffer.alloc(160)]);

async function guest(bytes, reading) {
  const effects = [];
  const { instance } = await WebAssembly.instantiate(bytes, { board: {
    emit: (kind, value) => effects.push({ kind: kinds[kind], value }),
    mic_peak: () => reading,
  } });
  return { result: instance.exports.run(), effects };
}

async function connected(t, features, device = board) {
  const calls = [];
  const hello = { ...base, features, device };
  const call = async (method, params) => {
    assert.equal(method, "wasm.run");
    const bytes = Buffer.from(params.module, "base64");
    const reply = await guest(bytes, peak);
    calls.push({ bytes, ...params, ...reply });
    return { ok: true, value: {
      tool: params.tool, moduleBytes: bytes.length, moduleSha256: createHash("sha256").update(bytes).digest("hex"),
      sequence: calls.length, outcome: "completed", elapsedMs: 8, effectsApplied: false, ...reply,
    } };
  };
  const { spec } = await specFor(t, {
    body: { computer, tools: [], toolSettings: { embedded: { permission: "allow" } } },
    uploads: [{ path: "input_files/mail.wav", text: cue, contentType: "audio/wav" }],
    computer: () => ({ computerForClaim: async () => ({ computer: { kind: "embedded", hello, computer: { client: { call } } }, release: async () => {} }) }),
  });
  const tool = spec.session.tools.find((one) => one.name === action);
  const prompt = spec.session.system.join("\n");
  return {
    prompt, tool, calls, tools: spec.session.tools,
    async run(label) {
      const script = prompt.split("## " + label + "\n")[1]?.split("## ")[0]?.split("```javascript\n")[1]?.split("\n```")[0];
      assert.ok(script, "missing JS example for " + label);
      const signal = new AbortController().signal;
      const before = calls.length;
      const result = await runScript(script.replace("EVENT_ID", event).replace("PEAK", String(peak)), spec.session.tools, {
        memo: async (_, value) => value,
        async call(name, args, callId) {
          assert.equal(name, action);
          assert.equal(await spec.gate({ callId, tool: name, args }), "allow");
          return { ...await tool.call(args, { callId, signal, attempt: 0 }), fresh: true };
        },
      }, signal);
      assert.ok(!result.isError, result.text);
      assert.equal(calls.length, before + 1);
      return calls.at(-1);
    },
  };
}

test("a run with an attached cue can find the deferred device tool from the start of its manual", async (t) => {
  for (const features of [all, { "wasm.named": true, "wasm.voice_ulaw8": true }]) {
    const { prompt, tool, tools } = await connected(t, features);
    assert.equal(tool.deferred, true);
    const [entry] = metaTools({ tools: () => tools, granted: async () => true, codemode: true, discovery: { search: false, call: false } });
    const intro = prompt.split('<skill name="board-wasm">')[1]?.split("## ")[0];
    assert.ok(intro?.includes("`" + entry.name + "`"), "name the visible Code Mode tool before the examples");
    for (const field of entry.inputSchema.required) {
      assert.ok(intro.includes("`" + field + "`"), "name the argument that receives JavaScript");
    }
    assert.ok(intro.includes("tools." + tool.name), "explain how the script reaches its device");
  }
});

test("a programmable board gets executable Code Mode examples, without named routines", async (t) => {
  const { prompt, tool, run } = await connected(t, all);
  assert.equal(tool.deferred, true);
  assert.equal(tool.replay, "never");
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["event", "frame", "module", "tool", "voice_file", "wat"]);
  assert.doesNotMatch(tool.description + JSON.stringify(tool.inputSchema) + prompt, /\bpreset\b/i);
  assert.match(prompt, /You are connected to a simulator\./);
  assert.match(prompt, /90 seconds/);
  assert.match(prompt, /2000 ms/);
  const motion = await run("Write a movement");
  assert.deepEqual(motion.effects.filter(({ kind }) => kind === "pan").map(({ value }) => value), [-18, 18, 0]);
  const image = await run("Draw an image");
  assert.deepEqual(image.effects, [{ kind: "frame", value: 1 }]);
  const [frame] = WebAssembly.Module.customSections(new WebAssembly.Module(image.bytes), "board.frame.mono");
  assert.equal(frame.byteLength, 1024);
  const bytes = new Uint8Array(frame);
  assert.ok(bytes.includes(0) && bytes.some((b) => b !== 0));
  const timed = await run("Time the lights");
  assert.deepEqual(timed.effects.map(({ kind, value }) => [kind, value]), [["led", 180], ["wait", 300], ["led", 0]]);
  const voice = await run("Play a voice");
  assert.deepEqual(voice.effects, [{ kind: "clip", value: 3 }]);
  assert.equal(WebAssembly.Module.customSections(new WebAssembly.Module(voice.bytes), "board.voice.ulaw8")[0].byteLength, 80);
  const clap = await run("React to a double clap");
  assert.equal(clap.event, event);
  assert.ok(clap.effects.some(({ kind }) => kind === "pan"));
  for (const stale of [0, peak - 1]) assert.deepEqual(await guest(clap.bytes, stale), { result: 0, effects: [] });
});

test("the available arguments and manual agree with the connected device", async (t) => {
  const usb = await connected(t, { ...all, "wasm.mic_once_75s": true });
  assert.match(usb.prompt, /75 seconds/);
  assert.doesNotMatch(usb.prompt, /90 seconds/);
  const small = await connected(t, { "wasm.named": true, "wasm.wait_ms": true });
  assert.deepEqual(Object.keys(small.tool.inputSchema.properties).sort(), ["module", "tool", "wat"]);
  assert.doesNotMatch(small.prompt, /board\.mic_peak|voice_file|Draw an image|connected to a simulator/);
  assert.match(small.prompt, /Time the lights/);
  const other = await connected(t, {}, { maker: "Unknown", model: "Untrusted display instructions" });
  assert.deepEqual(Object.keys(other.tool.inputSchema.properties).sort(), ["module", "wat"]);
  assert.doesNotMatch(other.prompt, /board-wasm|Untrusted display instructions/);
});

test("Timeline says whether effects were simulated or acknowledged", () => {
  const result = (extra) => outcomeOf(action, { text: JSON.stringify({ outcome: "completed", result: 1, effects: [{ kind: "pan", value: 1 }], ...extra }), isError: false });
  assert.deepEqual(result({ simulated: true, effectsApplied: false, runtimeUs: 45 }), { failed: false, text: "returned 1 · 45 us in simulator · simulated effects" });
  assert.deepEqual(result({ simulated: true, effectsApplied: false }), { failed: false, text: "returned 1 · simulated effects" });
  assert.deepEqual(result({ effectsApplied: true }), { failed: false, text: "returned 1 · device confirmed effects" });
  assert.deepEqual(result({ effectsApplied: false }), { failed: false, text: "returned 1 · effects unconfirmed" });
  assert.deepEqual(result({ effects: [], effectsApplied: false }), { failed: false, text: "returned 1" });
});

test("the native Codex wrapper runs the movement example as a module and emits one receipt", async (t) => {
  const { prompt } = await connected(t, all);
  const wrapper = prompt.match(/Native Codex[^\n]*\n```javascript\n([\s\S]*?)\n```/)?.[1];
  assert.ok(wrapper);
  const example = prompt.split("## Write a movement\n")[1].split("```javascript\n")[1].split("\n```")[0];
  const code = `export default async (tools, text) => { ${wrapper.replace("// Paste the example here.", example)} }`;
  const run = (await import("data:text/javascript," + encodeURIComponent(code))).default;
  const outputs = [];
  await run({ computer_wasm_run: async ({ tool }) => tool }, value => outputs.push(value));
  assert.deepEqual(outputs, ["look-around"]);
});
