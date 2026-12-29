// An embedded computer runs wasm.run alone. A desktop's or a phone's tools, the same in both kinds: computer_observe (an app's window as a compact outline of its
// elements, by ref, and its image when asked), computer_act (steps on an app, each saying how it ran, an expect waited
// for, the new state), computer_screenshot (the whole screen), computer_op (one of the computer's other ops: its shell,
// its files, its apps, raw input), and the hand-over (handoff.ts). Each runs on the hands' one computer port
// (hands.computer), which @parcha/agentrun-computer's surface answers the same for a tool and an MCP client. Many steps
// in one call are a script: the host's codemode binds the surface's `computer` object over these tools, each of its
// calls a nested call of its own, gated and recorded (observe, act and screenshot as their own tools, every other op as
// computer_op, which a host lists to no model that has a codemode of the host's). Their schemas are generated from
// that surface's api.ts (computer-surface.generated.ts), so the words a model reads can't drift from what answers them.
// On a computer with no ui group, observe is a screenshot and act's steps are raw input at its pixels: the surface's
// fallback, said in its answers.
import { posix } from "node:path";
import type { JsonValue } from "../../types.js";
import type { ToolDef } from "./defs.js";
import { ACT_STEPS, COMPUTER_TOOL_SCHEMAS } from "./computer-surface.generated.js";
import { answerOf, type CapabilityKind, type Executor, needsKindWords } from "./hands.js";
import { HANDOFF_TOOL, handoffDef, handoffExecutor } from "./handoff.js";

/** The tool a script's `computer` runs every op through that no step tool runs. */
export const COMPUTER_OP_TOOL = "computer_op";
export const WASM_RUN_TOOL = "computer_wasm_run";
/** The desktop and phone tools, in the order a run lists them (the hand-over last). */
export const COMPUTER_TOOLS = ["computer_observe", "computer_act", "computer_screenshot", COMPUTER_OP_TOOL, HANDOFF_TOOL] as const;
/** The ops computer_op runs, each with the groups that offer it (one of them): the surface's ops (SURFACE_OPS) but the
 *  three the step tools run. */
export const COMPUTER_OPS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "input.act": ["input.pointer", "input.touch", "input.keys"],
  "apps.list": ["apps"],
  "apps.open": ["apps"],
  "shell.run": ["exec"],
  "processes.start": ["processes"],
  "files.read": ["files"],
  "files.write": ["files"],
  "files.list": ["files"],
  "files.stat": ["files"],
});
/** The op of each step tool, as a script's `computer` names it. */
export const STEP_TOOL_OPS: Readonly<Record<string, string>> = Object.freeze({ observe: "computer_observe", act: "computer_act", screenshot: "computer_screenshot" });

// The words are short on purpose: every request of a run with a computer carries them. The kind skill (desktop-computer,
// phone-computer) teaches how to work; a description says only what its tool does.
const OBSERVE = `An app's window as its elements, one line each (@e12 button "Save"), under a head line naming the state (s7). With no ui group: a screenshot.`;

const ACT = `Run steps on an app, each on an element's ref or at a point in the window (refused as stale once the window changed under it). The answer says how each step ran and whether the window changed. The first refused step stops the rest. steps: UiStep[]\n\`\`\`ts\n${ACT_STEPS}\n\`\`\``;

const SCREENSHOT_ALONE = "The whole screen as an image, or a region of it.";
const SCREENSHOT = `${SCREENSHOT_ALONE} With save_as, also saved as a PNG in the run's files.`;

/** save_as's words: the run's files are the run's folder, never the computer's own disk. */
const SAVE_AS = "A path relative to the run's folder, ending .png (shots/home.png): the screenshot is saved there, in the run's files the user gets. A file saved on the computer itself is not one of them.";

/** computer_screenshot's parameters in a run: the surface's, and save_as, which the run's hands answer, never the
 *  computer. */
const SCREENSHOT_PARAMETERS: object = (() => {
  const schema = COMPUTER_TOOL_SCHEMAS.computer_screenshot as { properties: Record<string, unknown> };
  return { ...schema, properties: { ...schema.properties, save_as: { type: "string", description: SAVE_AS } } };
})();

/** computer_screenshot's definition `def` for a run whose agent is not given write: the surface's words and parameters,
 *  no save_as, which the run's gate refuses there. */
export const unsavedScreenshot = <T extends { readonly description: string; readonly parameters: object }>(def: T): T =>
  ({ ...def, description: SCREENSHOT_ALONE, parameters: COMPUTER_TOOL_SCHEMAS.computer_screenshot });

/** `given` as a path in the run's folder a screenshot is saved to (relative, inside it, ending .png), normalized; any
 *  other is refused in words. Exported so a host's gate holds a save_as as it is saved, not by a reading of its own. */
export function savePathOf(given: unknown): string {
  if (typeof given !== "string" || given === "" || posix.isAbsolute(given) || given.includes("\\")) throw new Error(`save_as is a path relative to the run's folder (shots/home.png): not ${JSON.stringify(given)}`);
  const path = posix.normalize(given);
  if (path === ".." || path.startsWith("../")) throw new Error(`save_as must stay inside the run's folder: ${JSON.stringify(given)} leaves it`);
  if (!/\.png$/i.test(path) || path.endsWith("/.png")) throw new Error(`save_as names a .png file: not ${JSON.stringify(given)}`);
  return path;
}

/** Each op's arguments, as computer_op's words give them (none: it takes none). */
const OP_ARGS: Readonly<Record<string, string>> = Object.freeze({
  "input.act": "{actions}",
  "apps.open": "{id, url?, background?}",
  "shell.run": "{command, cwd?, env?, timeoutMs?}",
  "processes.start": "{command, cwd?, env?}",
  "files.read": "{path, encoding?}",
  "files.write": "{path, data, encoding?}",
  "files.list": "{path}",
  "files.stat": "{path}",
});

/** What every offer of a computer's ops says of its screen: leaving bash, read or write out does not keep a script from
 *  a terminal app, a file manager, or an app opened on a URL or a path; and where write is granted, an app opened on
 *  neither runs with config the agent can write (an app reads its config from the user's home). */
export const GUI_REACH = "Input ops on a computer with a terminal app or a GUI file manager, and apps.open with a URL or a path, can do what a shell or the file ops do, whatever bash's, read's or write's setting; where write is granted, apps.open can do what a shell does even with no URL or path, since an app reads its config from the user's home.";

/** computer_op's words for the ops it offers. */
const opWords = (ops: readonly string[]): string =>
  `One of the computer's ops no other tool runs, as a script's \`computer\` calls it: ${ops.map((op) => (OP_ARGS[op] ? `${op} ${OP_ARGS[op]}` : op)).join(", ")}. An op this computer does not offer is refused. ${GUI_REACH}`;

const OP = opWords(Object.keys(COMPUTER_OPS));

/** The ops computer_op runs on a computer with `groups`. */
export function computerOpsFor(groups: readonly string[]): readonly string[] {
  return Object.keys(COMPUTER_OPS).filter((op) => COMPUTER_OPS[op]!.some((group) => groups.includes(group)));
}

/** The tools a computer with `groups` offers: observe and act with the ui group, or a screen (observe) and input (act)
 *  without it; the screenshot with a screen; computer_op with any op past those (computerOpsFor). */
export function computerToolsFor(groups: readonly string[]): readonly string[] {
  const has = (group: string) => groups.includes(group);
  const input = has("input.pointer") || has("input.touch") || has("input.keys");
  const observe = has("ui") || has("screen");
  const act = has("ui") || input;
  return [...(observe ? ["computer_observe"] : []), ...(act ? ["computer_act"] : []), ...(has("screen") ? ["computer_screenshot"] : []), ...(computerOpsFor(groups).length > 0 ? [COMPUTER_OP_TOOL] : []), HANDOFF_TOOL];
}

/** computer_act's parameters on a computer with no ui group: no expect, which only the ui group checks, so neither the
 *  expect nor the wait on one (an empty act with an expect) is offered there. */
const ACT_WITHOUT_UI: object = (() => {
  const schema = COMPUTER_TOOL_SCHEMAS.computer_act as { properties: { steps: { description?: string }; expect?: unknown } };
  const { expect: _, ...properties } = schema.properties;
  return { ...schema, properties: { ...properties, steps: { ...properties.steps, description: "Run in order." } } };
})();

const def = (kind: CapabilityKind, name: (typeof COMPUTER_TOOLS)[number] | typeof WASM_RUN_TOOL, description: string, replaySafe: boolean, parameters: object = COMPUTER_TOOL_SCHEMAS[name as keyof typeof COMPUTER_TOOL_SCHEMAS]): ToolDef => ({
  name,
  source: "host",
  gateName: `host:${kind}/${name}`,
  settingsKey: kind,
  description,
  parameters,
  replaySafe,
});

/** computer_op's parameters over `ops`: the op, and its arguments as a script's `computer` gives them. */
const opParameters = (ops: readonly string[]): object => ({
  type: "object",
  properties: {
    op: { type: "string", enum: [...ops] },
    args: { type: "object", description: "The op's arguments." },
  },
  required: ["op"],
  additionalProperties: false,
});
const OP_PARAMETERS = opParameters(Object.keys(COMPUTER_OPS));

/** computer_op's definition `def` for a run whose gate refuses the ops `without` (its agent is not given their tool):
 *  its words and its op list name only the others. */
export const withoutOps = <T extends { readonly description: string; readonly parameters: object }>(def: T, without: readonly string[]): T => {
  const ops = Object.keys(COMPUTER_OPS).filter((op) => !without.includes(op));
  return { ...def, description: opWords(ops), parameters: opParameters(ops) };
};

/** Optional arguments the host can offer for the attached driver. The driver and surface
 *  still validate every call. No offer means a caller is reading the full catalogue. */
export type WasmOffer = Readonly<{ named: boolean; presets: boolean; mic: boolean; voice: boolean; frame: boolean }>;

function wasmTool(wasm: WasmOffer = { named: true, presets: true, mic: true, voice: true, frame: true }): ToolDef {
  const properties: Record<string, object> = {
    wat: { type: "string", description: "WebAssembly text for this task, up to 16 KiB. Prefer this for new programs. Leave it out or empty when supplying module." },
    module: { type: "string", description: "Standard base64 of a WebAssembly 1.0 binary up to 16 KiB. Leave it out or empty when supplying wat." },
  };
  if (wasm.named) properties.tool = { type: "string", description: "Display label for this call. Use 1–40 letters, digits, dots, dashes or underscores, starting with a letter or digit." };
  if (wasm.frame) properties.frame = { type: "string", description: "Only with wat. Generate exactly 8192 binary digits in JavaScript for a 128 by 64 image, row order, 1 lit. Emit frame once. The image and optional sound share the 16 KiB module budget." };
  if (wasm.voice) properties.voice_file = { type: "string", description: "Optional WAV basename in inputs/ or inputs/input_files/ of this run. Use with wat that plays clip 3. Mono PCM16 at 8 or 16 kHz, up to two seconds." };
  if (wasm.mic) properties.event = { type: "string", description: "Event ID for the on-device sensor snapshot. Omit it for a manual call." };
  if (wasm.presets) {
    properties.preset = { type: "string", enum: wasm.mic ? ["dance", "mail", "clap"] : ["dance", "mail"], description: "Run the matching routine from the device manual. Omit wat, module and tool." };
    if (wasm.mic) properties.peak = { type: "integer", minimum: 500, maximum: 32768, description: "Only for preset clap. Copy the exact peak integer from the double-clap payload." };
  }
  const description = "Write and run one WebAssembly program on the paired device. Supply wat (WebAssembly text) or a compiled module (standard base64). Export run() -> i32. Check the receipt before reporting effects."
    + (wasm.presets ? " A preset from the device manual replaces both sources." : "");
  return def("embedded", WASM_RUN_TOOL, description, false, { type: "object", properties, additionalProperties: false });
}

/** The computer's tools in `kind`, under its settings key, for a computer with `groups`. An act or an op changes the
 *  computer: never replayed. */
export function computerToolDefs(kind: CapabilityKind, groups: readonly string[], wasm?: WasmOffer): readonly ToolDef[] {
  if (kind === "embedded") return [wasmTool(wasm)];
  return Object.freeze([
    // With apps and no ui group, an observe that names an app opens it first: it changes the screen, so it never runs again.
    def(kind, "computer_observe", OBSERVE, groups.includes("ui") || !groups.includes("apps")),
    def(kind, "computer_act", ACT, false, groups.includes("ui") ? undefined : ACT_WITHOUT_UI),
    // A replay takes the screen again and saves it over the same file of the run's: nothing outside the run changes.
    def(kind, "computer_screenshot", SCREENSHOT, true, SCREENSHOT_PARAMETERS),
    def(kind, COMPUTER_OP_TOOL, OP, false, OP_PARAMETERS),
    handoffDef(kind),
  ]);
}

/** A value with its images' data left out: they travel in the answer's images. */
const withoutImageData = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutImageData);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(record).filter(([key]) => !(key === "data" && record.type === "image")).map(([key, entry]) => [key, withoutImageData(entry)]));
};

/** A tool's run on the hands' computer port: the surface's op, answered as its text, its images and its value. */
const surfaceExecutor = (kind: CapabilityKind, tool: string, op: string): Executor => (args, call) =>
  answerOf(call, async () => {
    const port = call.hands.computer;
    if (!port) throw new Error(needsKindWords(tool, kind));
    const answer = await port.call(op, args ?? {}, call.signal);
    return { text: answer.text, ...(answer.images.length > 0 ? { images: answer.images } : {}), structured: (withoutImageData(answer.value) ?? null) as JsonValue };
  });

/** computer_screenshot's run: the surface's screenshot, and with save_as its PNG written into the run's files through
 *  the run's hands (whatever disk the computer has), the answer saying where. A bad save_as is refused before the
 *  computer is asked. */
const screenshotExecutor = (kind: CapabilityKind): Executor => (args, call) => {
  const { save_as: given, ...rest } = (args ?? {}) as Record<string, unknown>;
  if (given === undefined) return surfaceExecutor(kind, "computer_screenshot", "screenshot")(rest, call);
  return answerOf(call, async () => {
    const path = savePathOf(given);
    const port = call.hands.computer;
    if (!port) throw new Error(needsKindWords("computer_screenshot", kind));
    const answer = await port.call("screenshot", rest, call.signal);
    const image = answer.images.find((one) => one.mimeType === "image/png");
    if (!image) throw new Error("the computer's screenshot is no PNG, so it was not saved");
    await call.hands.write(path, Buffer.from(image.data, "base64"));
    const value = withoutImageData(answer.value);
    return { text: `${answer.text}\nsaved as ${path} in the run's files`, images: answer.images, structured: { ...(value !== null && typeof value === "object" && !Array.isArray(value) ? value : {}), saved: path } as JsonValue };
  });
};

/** computer_op's run: `op` with `args` on the hands' computer port. An op a step tool runs is sent to that tool, so each
 *  is held and recorded as that tool's call; any other the port refuses where the computer does not offer it. */
const opExecutor = (kind: CapabilityKind): Executor => (args, call) => {
  const { op, args: given } = (args ?? {}) as { op?: unknown; args?: unknown };
  const tool = typeof op === "string" ? STEP_TOOL_OPS[op] : undefined;
  if (tool) return answerOf(call, async () => { throw new Error(`${COMPUTER_OP_TOOL} does not run ${op}: call ${tool}, which does`); });
  if (typeof op !== "string" || !Object.hasOwn(COMPUTER_OPS, op)) return answerOf(call, async () => { throw new Error(`${COMPUTER_OP_TOOL} runs one of ${Object.keys(COMPUTER_OPS).join(", ")}: not ${JSON.stringify(op)}`); });
  return surfaceExecutor(kind, COMPUTER_OP_TOOL, op)(given !== null && typeof given === "object" && !Array.isArray(given) ? given : {}, call);
};

/** The kernel's own executors of the computer's tools in `kind`. */
export const computerExecutors = (kind: CapabilityKind): Readonly<Record<string, Executor>> => kind === "embedded" ? {
  [WASM_RUN_TOOL]: surfaceExecutor(kind, WASM_RUN_TOOL, "wasm.run"),
} : ({
  computer_observe: surfaceExecutor(kind, "computer_observe", "observe"),
  computer_act: surfaceExecutor(kind, "computer_act", "act"),
  computer_screenshot: screenshotExecutor(kind),
  [COMPUTER_OP_TOOL]: opExecutor(kind),
  [HANDOFF_TOOL]: handoffExecutor(kind),
});
