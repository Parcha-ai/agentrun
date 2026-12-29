// Three host tools over the run's own tools, on every harness: tools_search finds the run's tools by what they do,
// tools_call calls one by name, and codemode runs a script that calls them (in Python alone beside a harness's own code
// mode, which runs the model's JavaScript: Codex's exec on a code-mode model).
//
// None of them is a door around the gate. Each call they make is a call of its own nested in theirs (NestedCalls, which
// each harness gives a tool that `nests`): asked about at the gate as the tool it calls, by that tool's name, its intent
// and outcome recorded under `<callId>/<key>`, its paid requests booked under that id as a call the model made would be.
// A call the record finished answers from the record and never runs twice, across a park, a resume or a crash: a rerun
// of the calling tool replays them.
//
// A script follows Codex's rule for an ask inside it: the nested call the gate parks parks the run; once a person
// answers, the script runs again from its start, its recorded calls answered from their records, the parked call runs
// once (or is refused), its outcome is the script's output, and the rest of the script does not run. A refusal of any
// nested call ends the script with the refusal's words. The script sees the tools and the answers its calls get, nothing
// else of the run: no environment, no key, no file.
//
// On a run with a desktop or a phone, a script has `computer` too (the computer package's bindComputer over its card,
// its declarations in codemode's description): each of its calls is a nested call of the run's computer tools
// (computer_observe, computer_act, computer_screenshot, computer_op), so the gate holds a command it runs to bash's
// setting and a file it touches to write's or read's (tool-gate.ts heldAs), and a rerun answers it from its record.
// Where the run's folder is not mounted in that computer, a finished script's answer tells each file it wrote there
// ahead of its own output, in the write's own words (ownDiskLine): the script itself reads nothing of a write.
//
// A script is JavaScript unless its call says `language: "python"`: then codemode-python.ts runs it in Monty, by the same
// rules (its calls nested, gated, recorded and replayed, its answer worded the same), without `computer`.
import { randomBytes } from "node:crypto";
import { CodemodeSandbox, type CodemodeHostCall, type CodemodeOutcome, type CodemodeOutputItem, toCodemodeIdentifier } from "@earendil-works/pi-codemode";
import { computerOver, withoutImageData } from "@parcha/agentrun-computer/surface";
import type { HostTool, JsonValue, NestedCalls, NestedResult, ToolImage } from "@parcha/agentrun-kernel";
import { COMPUTER_OP_TOOL, computerDeclarations, GUI_REACH, STEP_TOOL_OPS } from "@parcha/agentrun-kernel/kernel";

import { CODEMODE, META_TOOLS, TOOLS_CALL, TOOLS_CALL_KEY, TOOLS_SEARCH } from "../meta-tool-names.js";
import { slots } from "../slots.js";
import { NO_PROGRAMS_WORDS } from "../workspace/computer-ports.js";
import type { ScriptComputer } from "../workspace/run-tools.js";
import { JailedCodemodeSandbox, missetWords, SCRIPT_JAIL_ENV, SCRIPT_READY_MS, type ScriptChild, scriptChild, scriptChildDone, scriptJailOf, unjailedWords } from "./script-jail.js";
import { imagesIn } from "./script-values.js";

export { CODEMODE, imagesIn, META_TOOLS, TOOLS_CALL, TOOLS_SEARCH };

/** How many tools a search answers with when its call names no limit, and the most it may name. */
export const SEARCH_DEFAULT_LIMIT = 8;
export const SEARCH_MAX_LIMIT = 25;
/** A script's whole run, its nested calls' time included, and the memory its VM may take. */
export const CODEMODE_MS = 600_000;
export const CODEMODE_MEMORY_BYTES = 256 * 1024 * 1024;
/** A jailed script's CPU time (the jail's RLIMIT_CPU), a backstop past CODEMODE_MS: the deadline here ends it first. */
export const CODEMODE_CPU_SECONDS = Math.ceil(CODEMODE_MS / 1000) + 60;
/** The languages a script may be written in, the first the default. */
export const CODEMODE_LANGUAGES = ["javascript", "python"] as const;

/** What a script's call answers. */
export type ScriptAnswer = { text: string; isError?: boolean; images?: readonly ToolImage[]; structured?: JsonValue; refused?: true; jailUnavailable?: true };

export type SearchDocument = { readonly name: string; readonly text: string };
/** pi-codemode's BM25 ranking (pi-durable's tool_search and code mode's searchTools rank with it) and the words it reads a
 *  text as (stop words left out, each in its singular form), the same file its own tools rank with: the package exports
 *  its tools but not the ranker, so it is read from beside the package's entry. */
export const { rankDocuments, tokenize } = (await import(new URL("./ranking.js", import.meta.resolve("@earendil-works/pi-codemode")).href)) as {
  rankDocuments: (query: string, documents: readonly SearchDocument[], limit: number) => string[];
  tokenize: (text: string) => string[];
};

/** A tool as a search answers it: its name, what it does and its input's schema. */
export interface FoundTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** The words of a tool's schema a search reads beside its description: its arguments' names and their descriptions. */
export function schemaWords(schema: Record<string, unknown>): string {
  const properties = (schema.properties ?? {}) as Record<string, { description?: unknown }>;
  return Object.entries(properties).map(([name, property]) => `${name} ${typeof property?.description === "string" ? property.description : ""}`).join(" ");
}

/** The tools of `tools` (the run's own, none of the three here) whose names `granted` holds, ranked for `query`. */
export async function searchTools(query: string, tools: readonly HostTool[], granted: (name: string) => Promise<boolean>, limit = SEARCH_DEFAULT_LIMIT): Promise<FoundTool[]> {
  const searched: HostTool[] = [];
  for (const tool of tools) if (!META_TOOLS.has(tool.name) && (await granted(tool.name))) searched.push(tool);
  const byName = new Map(searched.map((tool) => [tool.name, tool]));
  const names = rankDocuments(query, searched.map((tool) => ({ name: tool.name, text: `${tool.description} ${schemaWords(tool.inputSchema)}` })), limit);
  return names.flatMap((name) => {
    const tool = byName.get(name);
    return tool ? [{ name: tool.name, description: tool.description, input_schema: tool.inputSchema }] : [];
  });
}

/** The run's tool a model's name for it names: its own name, or one a harness gives it on its tool channel (claude-agent's
 *  `mcp__hands__<name>`, OpenCode's `hands_<name>`, Codex's `mcp_<server>__<tool>` for an MCP tool): `hostName` is the
 *  harness's own map from that name to the host's (AdapterFacts.hostName). */
export function toolNamed(name: string, tools: readonly HostTool[], hostName: (given: string) => string = (given) => given): HostTool | undefined {
  const host = hostName(name);
  return tools.find((one) => one.name === name) ?? tools.find((one) => one.name === host);
}

/** Why `name` can't be called through tools_call or a script, or undefined: one of the three, or no tool of this run. */
export function refusedName(caller: string, name: string, tools: readonly HostTool[], hostName: (given: string) => string = (given) => given): string | undefined {
  const own = hostName(name);
  if (META_TOOLS.has(own)) return `${caller} can't call ${own}: ${TOOLS_SEARCH}, ${TOOLS_CALL} and ${CODEMODE} are called by the model itself, never through each other. Nothing was run.`;
  if (!toolNamed(name, tools, hostName)) return `${caller} can't call ${JSON.stringify(name).slice(0, 120)}: this run has no tool by that name. Find the run's tools with ${TOOLS_SEARCH}. Nothing was run.`;
  return undefined;
}

/** What codemode beside a harness's own JavaScript code mode answers a script that is not Python: nothing ran. */
export const PYTHON_ONLY_WORDS = `${CODEMODE} runs Python only here: run JavaScript in your own code mode. Nothing was run.`;

const NO_NESTED = (caller: string) => `${caller} can't run here: this harness gives it no way to call the run's tools. Nothing was run.`;

/** A nested answer as a tool's answer. */
const answered = (result: NestedResult) => ({ text: result.text, ...(result.isError ? { isError: true } : {}), ...(result.images?.length ? { images: result.images } : {}), ...(result.structured !== undefined ? { structured: result.structured } : {}), ...(result.refused ? { refused: true as const } : {}) });

export interface MetaToolsOptions {
  readonly shared?: boolean;
  /** The run's tools as the session gives them, the three left out (each call reads them now). */
  tools: () => readonly HostTool[];
  /** Whether a tool is granted to search: its setting is not deny. */
  granted: (name: string) => Promise<boolean>;
  /** Whether to offer codemode, and in which languages: true, JavaScript and Python (every session but one whose harness
   *  runs its scripts in its own code mode); "python", Python alone, beside a harness's own code mode that runs the model's
   *  JavaScript and has no Python (Codex's exec on a code-mode model), so the two never both run JavaScript; false, none
   *  (its setting is deny). */
  codemode: boolean | "python";
  /** Whether to offer tools_search and tools_call: the run's catalog tools are deferred (not listed), so the model finds
   *  and calls them through these (tool-deferral.ts; never where the harness defers them itself, or a setting is deny). */
  discovery: { search: boolean; call: boolean };
  /** The harness's map from the model's name for a host tool to the host's (AdapterFacts.hostName); absent: the same. */
  hostName?: (given: string) => string;
  /** The run's desktop or phone as a script gets it (RunTools.computer): a script's `computer`, bound to its card, each of
   *  whose calls is a nested call of the run's computer tools (scriptComputer). Absent: no `computer` in a script. */
  computer?: ScriptComputer;
  /** A script runs jailed or not at all, on a runner whose AGENTRUN_SCRIPT_JAIL is off too: a run on a model login its
   *  host supplies, whose process holds the login's token. */
  jailedOnly?: true;
}

/** A script's `computer` (the computer package's bindComputer, over its card) as one expression of the script's isolate
 *  over its `tools`: an observe, an act or a screenshot calls its own step tool, every other op computer_op, so each is a
 *  nested call of the run's tool, asked about and recorded as that tool's. On an agent whose exec is off, reaching for
 *  computer.shell or computer.processes throws NO_PROGRAMS_WORDS rather than reading undefined. */
function scriptComputer(computer: ScriptComputer, tools: string): string {
  const ident = (name: string) => `${tools}[${JSON.stringify(toCodemodeIdentifier(name))}]`;
  const steps = Object.entries(STEP_TOOL_OPS).map(([op, tool]) => `op === ${JSON.stringify(op)} ? ${ident(tool)}(args) : `).join("");
  const bound = computerOver(computer.card, `(op, args) => (${steps}${ident(COMPUTER_OP_TOOL)}({ op, args }))`);
  if (computer.exec !== false) return bound;
  return `new Proxy(${bound}, { get(target, key, receiver) { if (key === "shell" || key === "processes") throw new Error(${JSON.stringify(NO_PROGRAMS_WORDS)}); return Reflect.get(target, key, receiver); } })`;
}

/** What codemode's description adds for a run with a computer: the script's `computer`, and the declarations of what its
 *  card offers, less the ops the run's gate refuses whatever their arguments (opsRefused). */
function computerWords(computer: ScriptComputer): string {
  return [
    `A JavaScript script has this run's computer as \`computer\`, typed by the declarations below. Each of its calls is a call of the run's own computer tools, asked about and recorded as that tool's: a command it runs is held to bash's setting; a file it writes needs write among this agent's tools, and a file it reads, lists or stats needs read among this agent's tools, each then held to that tool's setting. ${GUI_REACH}`,
    computerDeclarations(computer.card.groups, computer.opsRefused),
  ].join("\n");
}

/** How many of a run's scripts (codemode, in either language) are open at once: each is a VM of its own, with its host. One
 *  past it waits for one of them to end, in call order; its own time starts when it does. A script starts no other (refusedName),
 *  and a subagent is given no codemode, so none waits on one that waits. */
export const SCRIPTS_PARALLEL = 4;

/** The three tools for a session: each `nests` (but the search, which calls nothing). */
export function metaTools(options: MetaToolsOptions): HostTool[] {
  const own = () => options.tools().filter((tool) => !META_TOOLS.has(tool.name));
  const places = slots(SCRIPTS_PARALLEL);
  const search: HostTool = {
    name: TOOLS_SEARCH,
    description: `This run lists only some of its tools. Search all of them by what they do, and get each match's name, description and input schema, best match first. Call a match with ${options.discovery.call ? TOOLS_CALL : "its name"}${options.codemode ? `, or from a ${CODEMODE} script` : ""}.`,
    inputSchema: { type: "object", properties: { query: { type: "string", description: "What the tool should do, in a few words, or its name." }, limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX_LIMIT, description: `How many tools to answer with (default ${SEARCH_DEFAULT_LIMIT}).` } }, required: ["query"], additionalProperties: false },
    replay: "safe",
    call: async (args) => {
      const { query, limit } = (args ?? {}) as { query?: unknown; limit?: unknown };
      if (typeof query !== "string" || query.trim() === "") return { text: `${TOOLS_SEARCH} needs a query: what the tool should do.`, isError: true };
      const most = typeof limit === "number" && Number.isInteger(limit) ? Math.min(Math.max(limit, 1), SEARCH_MAX_LIMIT) : SEARCH_DEFAULT_LIMIT;
      const found = await searchTools(query, own(), options.granted, most);
      return { text: found.length ? JSON.stringify(found) : `No tool of this run matches ${JSON.stringify(query)}.`, structured: found as unknown as JsonValue };
    },
  };
  const call: HostTool = {
    name: TOOLS_CALL,
    description: `Call one of this run's tools by its name (as ${TOOLS_SEARCH} gives it) with its arguments. The call is asked about and recorded as that tool's own: a tool that needs a person's approval waits for it.`,
    inputSchema: { type: "object", properties: { name: { type: "string", description: "The tool's name." }, args: { type: "object", description: "The tool's arguments, as its input schema says.", additionalProperties: true } }, required: ["name"], additionalProperties: false },
    replay: "safe",
    nests: true,
    call: async (args, context) => {
      const { name, args: given } = (args ?? {}) as { name?: unknown; args?: unknown };
      if (typeof name !== "string" || name === "") return { text: `${TOOLS_CALL} needs the name of the tool to call.`, isError: true };
      if (given !== undefined && (given === null || typeof given !== "object" || Array.isArray(given))) return { text: `${TOOLS_CALL}'s args must be an object of the tool's arguments.`, isError: true };
      const tools = own();
      const refused = refusedName(TOOLS_CALL, name, tools, options.hostName);
      if (refused) return { text: refused, isError: true };
      if (!context.nested) return { text: NO_NESTED(TOOLS_CALL), isError: true };
      return answered(await context.nested.call(toolNamed(name, tools, options.hostName)!.name, (given ?? {}) as Record<string, unknown>, TOOLS_CALL_KEY));
    },
  };
  // A few of the run's tools as the script writes them (`tools.<name>`): names that resolve, as the model's own tool list
  // may show them under a harness's prefix, which a script's `tools` has no property for.
  const examples = own().slice(0, 3).map((tool) => `\`tools.${toCodemodeIdentifier(tool.name)}\``);
  // What a script is for where the run has nothing else to run code in (no bash among its tools and no computer bound to
  // scripts: a run with no computer), and how it reaches the run's files where the file tools are the run's.
  const names = new Set(own().map((tool) => tool.name));
  const noShell = !names.has("bash") && !options.computer;
  const files = (["read", "write"] as const).filter((name) => names.has(name));
  const reach = files.length === 2 ? "reads and writes the run's folder" : files[0] === "read" ? "reads the run's folder" : "writes files in the run's folder";
  const filesLine = files.length ? `It ${reach} through ${files.map((name) => `\`tools.${name}\``).join(" and ")}, and has no timers or network of its own.` : "It has no timers, network or files of its own: only the tools.";
  // Beside a harness's own code mode (Codex's exec), which runs the model's JavaScript: Python alone, the one language it
  // lacks, so a run with no computer still has somewhere to run Python and never looks for one off the run.
  const pythonOnly = options.codemode === "python";
  const pythonWords = [
    `Run a Python script (Monty's subset of Python, no packages) that calls this run's tools as \`await tools.<name>(...)\` with a dict or keyword arguments${options.discovery.search ? `; find them with ${TOOLS_SEARCH}` : ""}. A call answers its value, and a call that fails raises. A tool is called by its own name${examples.length ? ` (here: ${examples.join(", ")})` : ""}, never by the name your own tool list may show for it with a harness's prefix. JavaScript runs in your own code mode, not here: this is where Python runs.`,
    ...(noShell ? ["This run has no shell, so this is where its Python runs: reshape JSON and CSV, sum, count and group, work out dates and percentages, parse text, or call a tool once per item of a list and keep only what matters."] : []),
    `The script's print() output, and its returned or last value, are the answer. ${filesLine}`,
    "Each call is asked about and recorded as that tool's own. A call that needs a person's approval stops the script: once they answer, that call runs (or is refused), its outcome is the answer, and the rest of the script does not run. A refused call ends the script with the refusal.",
  ];
  const codemode: HostTool = {
    name: CODEMODE,
    // A Python script has no `computer` (only a JavaScript one has), so its words declare none.
    description: pythonOnly ? pythonWords.join(" ") : [
      `Run a JavaScript script (the body of an async function: top-level await and return work) that calls this run's tools as \`await tools.<name>(args)\`; ${options.discovery.search ? `find them with ${TOOLS_SEARCH}, and ` : ""}\`ALL_TOOLS\` lists them. A call answers its value, and a call that fails throws. A tool is called by its own name, exactly as \`ALL_TOOLS\`${options.discovery.search ? ` and ${TOOLS_SEARCH}` : ""} give it${examples.length ? ` (here: ${examples.join(", ")})` : ""}, never by the name your own tool list may show for it with a harness's prefix (\`hands_\`, \`mcp__hands__\`): leave the prefix off.`,
      ...(noShell ? ["This run has no shell, so this is where it runs code: reshape JSON and CSV, sum, count and group, work out dates and percentages, parse text, or call a tool once per item of a list and keep only what matters."] : []),
      `The script's text(...) and console output, and its returned value, are the answer. ${filesLine}`,
      "Each call is asked about and recorded as that tool's own. A call that needs a person's approval stops the script: once they answer, that call runs (or is refused), its outcome is the answer, and the rest of the script does not run. A refused call ends the script with the refusal.",
      `With \`language: "python"\` it is Python (Monty's subset, no packages): \`await tools.<name>(...)\` takes a dict or keyword arguments, and print() output and the returned or last value are the answer.`,
    ].join(" ") + (options.computer ? `\n${computerWords(options.computer)}` : ""),
    inputSchema: pythonOnly
      ? {
          type: "object",
          properties: { script: { type: "string", description: "The Python script." }, language: { type: "string", enum: ["python"] } },
          required: ["script", "language"],
          additionalProperties: false,
        }
      : {
          type: "object",
          properties: {
            script: { type: "string", description: "The script: the body of an async function." },
            language: { type: "string", enum: [...CODEMODE_LANGUAGES] },
          },
          required: ["script"],
          additionalProperties: false,
        },
    replay: "safe",
    nests: true,
    call: async (args, context) => {
      const { script, language } = (args ?? {}) as { script?: unknown; language?: unknown };
      if (pythonOnly && language !== "python") return { text: PYTHON_ONLY_WORDS, isError: true };
      if (language !== undefined && !CODEMODE_LANGUAGES.includes(language as (typeof CODEMODE_LANGUAGES)[number])) return { text: `${CODEMODE}'s language is javascript (the default) or python. Nothing was run.`, isError: true };
      if (typeof script !== "string" || script.trim() === "") return { text: `${CODEMODE} needs a script: ${language === "python" ? "Python" : "the body of an async function"}.`, isError: true };
      if (!context.nested) return { text: NO_NESTED(CODEMODE), isError: true };
      if (options.jailedOnly && scriptJailOf(process.env, options.shared).mode === "off") return { text: unjailedWords(CODEMODE, `${SCRIPT_JAIL_ENV} is off, and this run is on a model login its host supplies`), isError: true };
      const release = await places.take(context.signal);
      try {
        if (language === "python") return await (await import("./codemode-python.js")).runPython(script, own(), context.nested, context.signal, { shared: options.shared, ...(options.computer ? { computer: options.computer } : {}) });
        return await runScript(script, own(), context.nested, context.signal, { shared: options.shared, ...(options.hostName ? { hostName: options.hostName } : {}), ...(options.computer ? { computer: options.computer } : {}) });
      } finally {
        release();
      }
    },
  };
  return [...(options.discovery.search ? [search] : []), ...(options.discovery.call ? [call] : []), ...(options.codemode ? [codemode] : [])];
}

/** A nested call's answer a finished script tells ahead of its own output, or undefined: on a desktop or a phone the run's
 *  folder is not mounted in (ScriptComputer.apart), a file the script wrote there (computer_op's files.write), in its
 *  answer's words, which say where the file went (run-tools.ts bindTools). The script reads nothing of it
 *  (computer.files.write answers none), so the model would read only what the script showed. A stopped script tells each
 *  call's answer already (lineOf), so only a finished one adds these. */
export function ownDiskLine(computer: ScriptComputer | undefined, name: string, args: Readonly<Record<string, unknown>>, result: NestedResult): string | undefined {
  if (computer?.apart !== true || name !== COMPUTER_OP_TOOL || args.op !== "files.write") return undefined;
  if (result.isError || result.refused || result.interrupted) return undefined;
  return result.text;
}

/** A finished script's `text` with ownDiskLine's `lines` ahead of it, each once: a result past its bound keeps its start
 *  (boundTo), so a long output is what a cut drops, never where the files went. */
export const withOwnDisk = (text: string, lines: readonly string[]): string => [...new Set(lines), text].filter((line) => line !== "").join("\n");

/** One nested call's line in a script's stopped answer, as Codex's code mode words its recovered calls. A completed call's
 *  result is its value as the script read it (scriptValue): JSON as itself where it parsed, so it reads as the object it
 *  is, never as a string holding it, and an image in it named without its data; else that string, quoted. A call whose
 *  value is null (an op that answers none: a computer's files.write) is told by its answer's words ("wrote <path>"), as
 *  it answered, never as null. */
function lineOf(index: number, name: string, result: NestedResult): string {
  // Whole: the model reads these values nowhere else (the script's own output went with the stop), and the answer is held
  // to the host's bound as every tool answer is (boundResult). A cut here once hid an approved call's title from it.
  const quoted = (text: string) => JSON.stringify(text);
  const label = `${index}. ${name}`;
  if (result.refused) return `${label} was refused: ${quoted(result.text)}. It did not run.`;
  if (result.interrupted) return `${label} was started and did not report a result, so it may have taken effect: check before calling it again. It was not run again.`;
  if (result.isError) return `${label} failed: ${quoted(result.text)}. It was not run again.`;
  const value = result.structured === null ? result.text : scriptValue(result);
  const json = typeof value === "string" ? undefined : JSON.stringify(withoutImageData(value));
  const said = json === undefined ? quoted(value as string) : json;
  return `${label} completed: ${said}. Its effect is done; it was not run again.`;
}

/** The script's output and value, as the model reads them, and the images: the returned value's own first, then the ones
 *  it showed with image(...). The text names an image without its data. */
export function shownOf(output: readonly CodemodeOutputItem[], value: unknown): { text: string; images: ToolImage[] } {
  const words: string[] = [];
  const shown: ToolImage[] = [];
  for (const item of output) {
    if (item.type === "text") words.push(item.text);
    else shown.push({ data: item.data, mimeType: item.mimeType });
  }
  if (value !== undefined) words.push(typeof value === "string" ? value : JSON.stringify(withoutImageData(value)));
  return { text: words.join("\n"), images: [...imagesIn(value), ...shown] };
}


/** `value` with each image in it that has no data (`{ type: "image" }`, as a tool's structured value keeps an image whose
 *  data travels in the answer's images) given the data of the next of `images`, in order. */
function withImageData(value: unknown, images: readonly ToolImage[]): unknown {
  let next = 0;
  const fill = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(fill);
    if (entry === null || typeof entry !== "object") return entry;
    const record = entry as Record<string, unknown>;
    if (record.type === "image" && record.data === undefined && next < images.length) {
      const image = images[next++]!;
      return { ...record, mimeType: record.mimeType ?? image.mimeType, data: image.data };
    }
    return Object.fromEntries(Object.entries(record).map(([key, inner]) => [key, fill(inner)]));
  };
  return fill(value);
}

/** The name a script calls its tools under, whose they are, and what they are called, for the words of a name it lacks:
 *  a run's `tools` (RUN_BINDING), or the MCP endpoint's `computers` (mcp-code.ts). Python imports it as a module. */
export type ScriptBinding = { readonly name: string; readonly owner: string; readonly members: string; readonly jsonResult?: true };
export const RUN_BINDING: ScriptBinding = { name: "tools", owner: "this run", members: "tools" };

/**
 * What the sandbox runs for `script`: the script as the body of a function whose `tools` (the binding's name) answers
 * `undefined` for a name it has no tool by (pi-codemode's own `tools` throws on it), so `typeof tools.<name>` and
 * `"<name>" in tools` work. Each such name the script reads is kept, and when the script then fails with a TypeError, or
 * an error naming one, the error gets one line saying so and listing the binding's tools. The script is never read: it
 * stays line 1 on, and its declarations can't reach the names around it. With the run's `computer`, the function gets it
 * too (scriptComputer), over `tools`.
 */
function scriptBody(script: string, toolNames: readonly string[], computer: ScriptComputer | undefined, binding: ScriptBinding): string {
  const known = JSON.stringify(` Its ${binding.members} are: ${toolNames.join(", ")}.`);
  const params = computer ? `${binding.name}, console, computer` : `${binding.name}, console`;
  const bound = computer ? `, ${scriptComputer(computer, "tools")}` : "";
  return `const read = new Set(), get = Reflect.get, proto = Object.prototype; try { return await (async (${params}) => {${script}\n})(new Proxy(tools, { get(target, key, receiver) { if (typeof key !== "string" || key in target || key in proto || key === "then" || key === "toJSON") return get(target, key, receiver); read.add(key); } }), console${bound}); } catch (error) { const names = [...read]; if (names.length && error !== null && typeof error === "object" && (error.name === "TypeError" || names.some((name) => String(error.message).includes(name)))) error.message += "\\nThe script read " + names.map((name) => ${JSON.stringify(`${binding.name}.`)} + name).join(", ") + ${JSON.stringify(`, which ${binding.owner} doesn't have.`)} + ${known}; throw error; }`;
}

/**
 * A script's start, memoized by the call's first run: its clock, its seed and its tools by the names it gave them. `rerun`:
 * this is a later run of the call (after a park or a crash). `kept`: the tools the first run declared that this run still
 * has, each by the name the script calls it (`jsName`).
 */
export async function scriptStart(tools: readonly HostTool[], nested: NestedCalls): Promise<{ start: { startedAt: number; seed: number }; rerun: boolean; kept: { name: string; jsName: string; description: string }[] }> {
  const nonce = randomBytes(8).toString("hex");
  const first = await nested.memo("start", { startedAt: Date.now(), seed: randomBytes(4).readUInt32BE(0), nonce, tools: tools.map((tool) => [tool.name, toCodemodeIdentifier(tool.name)]) } as unknown as JsonValue);
  const start = first as unknown as { startedAt: number; seed: number; nonce: string; tools: [string, string][] };
  const declared = new Map(tools.map((tool) => [tool.name, tool]));
  const kept = start.tools.filter(([name]) => declared.has(name)).map(([name, jsName]) => ({ name, jsName, description: declared.get(name)!.description }));
  return { start, rerun: start.nonce !== nonce, kept };
}

/** How a script runs (runScript). `ms`: its deadline (CODEMODE_MS). `binding`: the name its tools are under (RUN_BINDING).
 *  `concurrent`: its calls run as it makes them, as many at once as it awaits together (Promise.all), up to
 *  MAX_IN_FLIGHT, each answered as it ends and its clock the host's: for a caller that records nothing to replay (the
 *  MCP endpoint's computers_code). Absent: one at a time, in order, the clock the first run's, so a rerun replays it.
 *  `until`: the script's deadline as a time (Date.now()), set before its engine started, `ms` before it: the engine's
 *  start counts in it (a jailed child's can take seconds cold), and the script gets what is left (timeLeft). Absent:
 *  `ms` from once the engine is up. */
export type ScriptOptions = { readonly shared?: boolean; readonly hostName?: (given: string) => string; readonly computer?: ScriptComputer; readonly ms?: number; readonly until?: number; readonly binding?: ScriptBinding; readonly concurrent?: true; readonly onScriptError?: ScriptErrorSink };
/** Told only when the script's own code threw or failed to parse: never for its time, its engine, its jail or a host
 *  fault, so a caller can tell the caller's program failing from the runner failing. `name` is its error's class where
 *  the engine gives one; `message` is the script's own words, which may quote caller data. */
export type ScriptErrorSink = (error: { readonly name?: string; readonly message: string }) => void;

/** What is left of a script's time now: `ms`, or with `until` what is left before it. */
export const timeLeft = (ms: number, until: number | undefined): number => (until === undefined ? ms : Math.max(0, until - Date.now()));
/** How long a script's engine may take to start: SCRIPT_READY_MS, or with `until` no longer than the time left. */
export const readyWithin = (ms: number, until: number | undefined): number => (until === undefined ? SCRIPT_READY_MS : Math.min(SCRIPT_READY_MS, timeLeft(ms, until)));
/** The words of a script whose engine's start took all of its `ms` (its `until`): nothing ran. */
export const coldWords = (ms: number): string => `The script did not start: its engine was not ready within the ${ms} ms the script had (a cold start); nothing ran: call again.`;
/** The most calls a concurrent script has running at once; one past it waits for one of them to end. */
export const MAX_IN_FLIGHT = 16;

/**
 * Run `script` deterministically (pi-codemode's `start`: its clock, its randomness and its tools fixed by the call's first
 * run, memoized), each of its tool calls a nested call, answered one at a time in the order the script made them. A rerun
 * of the call (after a park or a crash) makes the same calls: the recorded ones are answered from their records, and the
 * first one that runs now ends the script with its outcome (Codex's rule), as does any refusal or interrupted call.
 * `concurrent` (ScriptOptions) answers each call as it ends instead, for a caller with nothing to replay.
 */
export async function runScript(script: string, tools: readonly HostTool[], nested: NestedCalls, signal: AbortSignal, { shared, hostName, computer, ms = CODEMODE_MS, until, binding = RUN_BINDING, concurrent, onScriptError }: ScriptOptions = {}): Promise<ScriptAnswer> {
  // AGENTRUN_SCRIPT_JAIL=required: the VM runs in a jailed child (script-jail.ts), or the script doesn't run.
  const jail = scriptJailOf(process.env, shared);
  if (jail.mode === "misset") return { text: missetWords(CODEMODE, jail.value), isError: true };
  let child: ScriptChild | undefined;
  if (jail.mode === "required") {
    try {
      child = await scriptChild(jail.binary, "javascript", CODEMODE_CPU_SECONDS, signal, readyWithin(ms, until));
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? new Error(`${CODEMODE} was stopped`);
      if (timeLeft(ms, until) === 0) return { text: coldWords(ms), isError: true };
      return { text: unjailedWords(CODEMODE, error instanceof Error ? error.message : String(error)), isError: true, jailUnavailable: true };
    }
  }
  const { start, rerun, kept } = await scriptStart(tools, nested).catch((error: unknown) => {
    child?.kill("its script did not start");
    throw error;
  });
  // The script's own time: what its engine's start left of it.
  const budget = timeLeft(ms, until);
  if (budget === 0) {
    child?.kill("its script's time went on its start");
    return { text: coldWords(ms), isError: true };
  }
  const stop = new AbortController();
  const sandbox = child ? new JailedCodemodeSandbox(child, { memoryLimitBytes: CODEMODE_MEMORY_BYTES }) : new CodemodeSandbox({ memoryLimitBytes: CODEMODE_MEMORY_BYTES });
  const calls: CodemodeHostCall[] = [];
  const told: { name: string; result: NestedResult }[] = [];
  // Each call as it starts, its result once it has one: what a script whose child is gone is told of (cutWords).
  const made: { name: string; result?: NestedResult }[] = [];
  // The files it wrote on a computer the run's folder is not mounted in, told once it finishes (ownDiskLine).
  const ownDisk: string[] = [];
  let ended: { text: string; isError: boolean; images?: readonly ToolImage[] } | undefined;
  let failed: unknown;
  let wake: () => void = () => {};
  try {
    const run = sandbox.start(scriptBody(script, kept.map((tool) => tool.jsName), computer, binding), {
      startedAt: start.startedAt,
      seed: start.seed,
      tools: kept,
      signal: AbortSignal.any([signal, stop.signal]),
      timeoutMs: budget,
      onCall: (call) => {
        calls.push(call);
        wake();
      },
    });
    const waitForWork = () =>
      new Promise<void>((resolve) => {
        wake = resolve;
        void run.result.then(() => resolve(), () => resolve());
      });
    // Each result's number, given as it is delivered: the VM applies them in that order.
    let seq = 0;
    let inFlight = 0;
    /** One call answered: false once the script ends with it (a refusal, a call cut by a crash, or in a rerun the first
     *  call that ran now). */
    const answer = async (call: CodemodeHostCall): Promise<boolean> => {
      const tool = toolNamed(call.name, tools, hostName);
      const refused = call.target !== "tool" ? `${call.name} is no tool of this run.` : refusedName(CODEMODE, call.name, tools, hostName);
      const args = call.args && typeof call.args === "object" && !Array.isArray(call.args) ? (call.args as Record<string, unknown>) : {};
      const entry: { name: string; result?: NestedResult } = { name: tool?.name ?? call.name };
      made.push(entry);
      const result: NestedResult = refused || !tool ? { text: refused ?? `${call.name} is no tool of this run.`, isError: true, refused: true, fresh: true } : await nested.call(tool.name, args, `s${call.id}`);
      entry.result = result;
      told.push({ name: entry.name, result });
      const line = ownDiskLine(computer, tool?.name ?? call.name, args, result);
      if (line !== undefined) ownDisk.push(line);
      if (result.refused || result.interrupted || (rerun && result.fresh)) {
        ended ??= endedWith(told, result, rerun && result.fresh && !result.refused);
        stop.abort();
        return false;
      }
      seq += 1;
      const outcome: CodemodeOutcome = result.isError ? { ok: false, message: result.text } : { ok: true, value: scriptValue(result) };
      if (!run.finished && !ended) run.deliver(seq, concurrent ? Date.now() : start.startedAt, call.id, outcome);
      return true;
    };
    const fail = (error: unknown) => {
      failed ??= error;
      stop.abort();
    };
    const answering = (async () => {
      while (!run.finished && !ended) {
        const call = concurrent && inFlight >= MAX_IN_FLIGHT ? undefined : calls.shift();
        if (!call) {
          await waitForWork();
          continue;
        }
        // In order, one at a time: the same order, and the same keys, in a rerun.
        if (!concurrent) {
          if (!(await answer(call))) break;
          continue;
        }
        inFlight += 1;
        void answer(call).catch(fail).finally(() => {
          inFlight -= 1;
          wake();
        });
      }
    })().catch(fail);
    const result = await run.result;
    await answering;
    // A nested call that parked (the session let go) or a drive that halted: the call has no answer here.
    if (failed !== undefined) throw failed;
    if (signal.aborted) throw signal.reason ?? new Error(`${CODEMODE} was stopped`);
    if (ended) return ended;
    const shown = shownOf(result.output, result.ok ? result.value : undefined);
    // The files it wrote on a computer's own disk, then what it showed.
    const text = withOwnDisk(shown.text, ownDisk);
    if (!result.ok && child?.died) return { text: [text, cutWords(made, child.gone ?? result.error.message)].filter(Boolean).join("\n"), isError: true, ...(shown.images.length ? { images: shown.images } : {}) };
    if (!result.ok) {
      if (result.error.kind === "script") onScriptError?.({ ...(result.error.name ? { name: result.error.name } : {}), message: result.error.message });
      const why = result.error.kind === "timeout" ? `the script ran past ${ms} ms: ${result.error.message}` : result.error.message;
      return { text: [text, `The script failed: ${why}`].filter(Boolean).join("\n"), isError: true, ...(shown.images.length ? { images: shown.images } : {}) };
    }
    return { text: text || "(the script returned nothing and showed nothing)", ...(shown.images.length ? { images: shown.images } : {}), ...(result.value !== undefined ? { structured: (binding.jsonResult ? result.value : withoutImageData(result.value)) as JsonValue } : {}) };
  } finally {
    await sandbox.close();
    if (child && jail.mode === "required") scriptChildDone(child, jail.binary, CODEMODE_CPU_SECONDS);
  }
}

/** A nested call's value in a script: its structured value (an MCP result's structuredContent; a computer tool's value)
 *  when it has one, each image in it given its data back from the answer's images, so a screenshot is pixels the script
 *  can show; else, when its answer is one text part (no image beside it) whose text parses as a JSON object or array,
 *  that value (a Composio answer comes as one); else its text. The text the model reads of the call is its text either way. */
export function scriptValue(result: NestedResult): unknown {
  if (result.structured !== undefined) return result.images?.length ? withImageData(result.structured, result.images) : result.structured;
  const text = result.text.trim();
  if (result.images?.length || !(text.startsWith("{") || text.startsWith("["))) return result.text;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" ? value : result.text;
  } catch {
    return result.text;
  }
}

/** The words of a script whose child ended before the script did, with `why`: every call it had made, by its outcome, so the
 *  model runs again only what did not run. A call with no result yet may have taken effect. */
export function cutWords(made: readonly { name: string; result?: NestedResult }[], why: string): string {
  const head = `The script ended before its own end (${why}). `;
  if (made.length === 0) return `${head}It had made no call.`;
  const lines = made.map(({ name, result }, i) => lineOf(i + 1, name, result ?? { text: "", interrupted: true, fresh: true }));
  return `${head}Nothing after these calls ran. Its calls, in order:\n${lines.join("\n")}`;
}

/** The answer of a script that ended at `last`: a refusal's words, or (`ranNow`: the first call that ran on the script's
 *  rerun, after a person's answer or a crash) that call's outcome, with every call before it as recorded. */
export function endedWith(told: readonly { name: string; result: NestedResult }[], last: NestedResult, ranNow: boolean): { text: string; isError: boolean; images?: readonly ToolImage[]; refused?: true } {
  const lines = told.map(({ name, result }, i) => lineOf(i + 1, name, result));
  // Marked refused: the script's own row reads Refused, as the call it stopped at does, never a red Error.
  if (last.refused) return { text: `${last.text}\nThe script stopped at this refused call, and nothing after it ran. Its calls, in order:\n${lines.join("\n")}`, isError: true, refused: true };
  if (!ranNow) return { text: `The script stopped at a call cut off before it reported a result, and nothing after it ran. Its calls, in order:\n${lines.join("\n")}`, isError: true };
  const head = `The script was stopped (it waited for a person's answer, or the session stopped), and run again only as far as its next call, which ran once: ${last.isError ? "it failed" : "its outcome is below"}. The rest of the script did not run; run what is still needed again.`;
  return { text: `${head}\nIts calls, in order:\n${lines.join("\n")}`, isError: Boolean(last.isError), ...(last.images?.length ? { images: last.images } : {}) };
}
