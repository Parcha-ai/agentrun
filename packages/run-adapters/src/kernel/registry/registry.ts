// The kernel's one registry of host tools: the model-visible definitions (defs.ts), each with its executor. read,
// write and edit, and bash's own run, are the host's (pi's tools over the run's hands, until their semantics move
// here); the kernel runs grep over the hands, bounds bash and runs the five background tools itself. A desktop or a phone adds the computer's
// tools after them (computer.ts), as its groups offer them, under its kind's settings key: observe, act, screenshot,
// computer_op (a codemode script's every other op) and the hand-over run on the kernel's own executors over the hands'
// computer port. A registry missing an executor for a
// tool the model sees is refused when it is built,
// so a run never offers a tool it cannot run. A computer's tool the run does not have is refused in words that name
// the setting.
import { BACKGROUND_EXECUTORS, NEEDS_A_COMPUTER, NO_SHELL } from "./background.js";
import { boundedBash } from "./bash.js";
import { COMPUTER_TOOLS, computerExecutors, computerToolDefs, computerToolsFor, type WasmOffer, WASM_RUN_TOOL } from "./computer.js";
import { CAPABILITY_KINDS, hostToolSet, type RunFolders, type ShellPlace, type ToolDef } from "./defs.js";
import { answerOf, type CapabilityKind, type Executor, type HostExecutors, needsKindWords, type ToolAnswer, type ToolCall } from "./hands.js";
import { BACKGROUND_TOOLS } from "./limits.js";

export type Registry = {
  /** The tools the model sees, in order. */
  list(): readonly ToolDef[];
  get(name: string): ToolDef | undefined;
  invoke(name: string, args: unknown, call: ToolCall): Promise<ToolAnswer>;
};

const grep: Executor = (args, call) => answerOf(call, async () => {
  call.signal?.throwIfAborted();
  const { pattern, path = ".", glob, maxMatches, ...extra } = (args ?? {}) as Record<string, unknown>;
  if (typeof pattern !== "string") throw new Error("grep needs a regex in pattern");
  if (typeof path !== "string") throw new Error("grep's path is a string");
  if (glob !== undefined && typeof glob !== "string") throw new Error("grep's glob is a string");
  if (maxMatches !== undefined && (typeof maxMatches !== "number" || !Number.isSafeInteger(maxMatches) || maxMatches < 1)) throw new Error("grep's maxMatches is a whole number, 1 or more");
  if (Object.keys(extra).length) throw new Error("grep takes only pattern, path, glob and maxMatches");
  const text = await call.hands.grep(pattern, path, {
    ...(glob === undefined ? {} : { glob }),
    ...(maxMatches === undefined ? {} : { maxMatches }),
  });
  call.signal?.throwIfAborted();
  return { text };
});

/** The registry of a run's host tools, by where its shell is, and its computer's kind (`kinds`: none, or a desktop,
 *  a phone or an embedded device) with its groups (`groups`, its hello's: which of the computer's tools it offers), with the host's
 *  executors. `folders`: hostToolDefs'. `granted` tailors bash's guidance to the session's tools. */
export function createRegistry(options: { maxExecS: number; shell: ShellPlace; grep?: boolean; folders?: RunFolders; kinds?: readonly CapabilityKind[]; groups?: readonly string[]; wasm?: WasmOffer; executors: HostExecutors }, granted?: readonly string[]): Registry {
  const { shell, executors } = options;
  const kind = CAPABILITY_KINDS.find((each) => options.kinds?.includes(each));
  const { defs: own, background } = hostToolSet(options, granted);
  const runs = new Map<string, Executor>();
  for (const def of own) {
    if (def.name === "grep") {
      runs.set(def.name, grep);
      continue;
    }
    const run = def.name === "bash"
      ? executors.bash && boundedBash(executors.bash, background)
      : BACKGROUND_EXECUTORS[def.name] ?? executors[def.name as "read" | "write" | "edit"];
    if (!run) throw new Error(`the registry has no executor for ${def.name}, a tool the model sees: the host gives read, write, edit and bash's own run`);
    runs.set(def.name, run);
  }
  const defs = [...own];
  if (kind) {
    const groups = options.groups ?? [];
    const offered = kind === "embedded" ? (groups.includes("wasm") ? [WASM_RUN_TOOL] : []) : computerToolsFor(groups);
    const kernel = computerExecutors(kind);
    for (const def of computerToolDefs(kind, groups, options.wasm)) {
      if (!offered.includes(def.name)) continue;
      runs.set(def.name, kernel[def.name]!);
      defs.push(def);
    }
  }
  const byName = new Map(defs.map((def) => [def.name, def]));
  return {
    list: () => defs,
    get: (name) => byName.get(name) ?? defs.find((def) => def.gateName === name),
    invoke(name, args, call) {
      const run = runs.get(name);
      if (run) return run(args, call);
      return answerOf(call, async () => {
        if (shell !== "computer" && (BACKGROUND_TOOLS as readonly string[]).includes(name)) {
          throw new Error(NEEDS_A_COMPUTER);
        }
        // No shell at all: bash is not listed, and a call of it anyway says how to get one.
        if (shell === "none" && name === "bash") throw new Error(NO_SHELL);
        if (name === WASM_RUN_TOOL) throw new Error(needsKindWords(name, "embedded"));
        if ((COMPUTER_TOOLS as readonly string[]).includes(name)) {
          if (kind) throw new Error(`${name} is not offered by this ${kind} computer: it offers ${(options.groups ?? []).join(", ") || "no groups"}`);
          throw new Error(`${needsKindWords(name, "desktop")} A phone computer has it too.`);
        }
        throw new Error(`there is no host tool ${name} in this run`);
      });
    },
  };
}
