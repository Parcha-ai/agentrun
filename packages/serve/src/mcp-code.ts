// The MCP endpoint's code mode over a set of tools. For the computer tools (mcp-computers.ts), computers_search answers
// the typed `computers` API a script calls, and computers_code runs a script over it in one tool call, its output alone
// coming back.
//
// The API is the computer tools themselves: `computers.<name>` is the tool computers_<name>, its argument that tool's
// arguments, its value that tool's structured answer (a refusal throws its words). Its declarations are rendered from the
// tools' input schemas, their descriptions and their docs (Tool.docs), so they never drift from what the tools take, and
// a computer tool added to mcp-computers.ts is a call of the API with nothing more here.
//
// A script runs on the run's codemode engine (runner/meta-tools.ts runScript, runner/codemode-python.ts runPython): a
// QuickJS VM in a worker, or Monty, each in the jailed child when AGENTRUN_SCRIPT_JAIL=required (script-jail.ts). It
// has no network, environment, keys, files or clock of its own: only its calls. Each call is the tool's own run, with the
// caller's context, so it is the same route call in process (with the caller's token) that the tool makes when the
// client calls it. Nothing is recorded or replayed: a JavaScript script's calls run as it makes them (concurrent), so
// `await Promise.all(...)` fans out; a Python script's run one after another.
//
// A script is held to the endpoint's answer time (CODE_SHARE of MCP_TIMING.answerMs), so it answers before a client
// cuts the tool call. A computer it started and did not let go, and a start still on its way when it ended, are named in
// its answer: each is held, and billed, until released. A call its end cut, or one it never waited on, goes on to its own
// end, and the script counts among MAX_SCRIPTS until each has: what a script leaves running is bounded with it.
import { renderDeclarations } from "@earendil-works/pi-codemode";
import type { HostTool, JsonValue, NestedCalls, NestedResult, ToolImage } from "@parcha/agentrun-kernel";
import { rankDocuments, type ScriptAnswer, type ScriptBinding, runScript, schemaWords, tokenize } from "./runner/meta-tools.js";
import { TEXT_OUTPUT } from "./mcp-computer-schemas.js";
import { ArgumentError, type Context, MCP_TIMING, ownResult, READ, text, type Tool, withKey } from "./mcp-tool.js";
import { freeScriptPlace, MAX_SCRIPTS, takeScriptPlace } from "./script-places.js";
import { isObject, type Json } from "./validate.js";

/** One API over the endpoint's tools. A call drops the tool's prefix and lives under the binding's name. */
export type CodeApi = {
  prefix: string;
  binding: ScriptBinding;
  search: string;
  code: string;
  searchTitle: string;
  codeTitle: string;
  example: string;
  pythonExample?: string;
  queryExample: string;
  /** The computers API alone names what a script left held and gives it a screen shot's pixels. */
  holds?: true;
};

export const COMPUTERS_SEARCH = "computers_search";
export const COMPUTERS_CODE = "computers_code";
/** The name a script calls the API under, as a JavaScript global and a Python module. */
export const COMPUTERS: ScriptBinding = { name: "computers", owner: "the computers API", members: "calls" };
export const COMPUTERS_API: CodeApi = {
  prefix: "computers_", binding: COMPUTERS,
  search: COMPUTERS_SEARCH, code: COMPUTERS_CODE,
  searchTitle: "Search the computers API", codeTitle: "Run a script over computers",
  example: '`await computers.start({kind: "sandbox"})`, `computers.call({id, method: "exec.run", params: {argv: ["sh", "-c", "..."]}})`, `computers.release({id})`',
  pythonExample: '`await computers.start(kind="sandbox")`',
  queryExample: '"run a command", "GPU sizes"',
  holds: true,
};
/** The languages a script may be written in, the first the default. */
export const CODE_LANGUAGES = ["js", "python"] as const;
/** The share of the endpoint's answer time a script has, the rest left for its answer. */
const CODE_SHARE = 0.9;
/** The most scripts this server runs at once, these and a backend's (remote-script.ts) in one count: each is a VM of up
 *  to 256 MB. */
export { MAX_SCRIPTS };

/** A tool's call in the API: computers_start is `start`. */
const callName = (tool: Tool, api: CodeApi): string => tool.name.slice(api.prefix.length);

/** The API's declarations for `tools`: one global with a member for each, its doc comment the tool's
 *  description and docs, its argument typed by the tool's input schema. */
export function declarations(tools: readonly Tool[], api: CodeApi = COMPUTERS_API): string {
  return renderDeclarations({ globals: tools.map((tool) => ({ name: `${api.binding.name}.${callName(tool, api)}`, description: [tool.description, tool.docs].filter(Boolean).join("\n\n"), inputSchema: tool.inputSchema, execute: () => undefined })) });
}

/** The calls of `tools` matching `query`, best first: each whose name is a word of the query, in the query's order; then
 *  those whose title or description has its words, a word of the title counting most; then those whose docs or
 *  arguments do. Every call's docs name others, so a call's words are read without the other calls' names: a call never
 *  matches through another's name. */
function searchCalls(query: string, tools: readonly Tool[], api: CodeApi): Tool[] {
  const byWord = new Map(tools.map((tool) => [tokenize(callName(tool, api)).join(" "), tool]));
  const own = (tool: Tool, words: string) => tokenize(words).filter((word) => byWord.get(word) === tool || !byWord.has(word)).join(" ");
  const found = [...new Set(tokenize(query).flatMap((word) => byWord.get(word) ?? []))];
  for (const words of [(tool: Tool) => tool.description, (tool: Tool) => [tool.description, tool.docs ?? "", schemaWords(tool.inputSchema)].join(" ")]) {
    // rankDocuments weighs a document's name over its text: the title, as the name, is the call's shortest account.
    const rest = new Map(tools.filter((tool) => !found.includes(tool)).map((tool) => [own(tool, `${callName(tool, api)} ${tool.title}`), tool]));
    found.push(...rankDocuments(query, [...rest].map(([name, tool]) => ({ name, text: own(tool, words(tool)) })), rest.size).map((name) => rest.get(name)!));
  }
  return found;
}

/** A tool's MCP result as a script's call reads it: its text, its images, its structured answer, and whether it failed. */
function nestedOf(result: Json): NestedResult {
  const content = Array.isArray(result.content) ? result.content.filter(isObject) : [];
  const images = content.filter((one) => one.type === "image" && typeof one.data === "string").map((one) => ({ data: String(one.data), mimeType: String(one.mimeType ?? "image/png") }) as ToolImage);
  return {
    text: content.filter((one) => one.type === "text").map((one) => String(one.text)).join("\n"),
    ...(result.isError === true ? { isError: true } : {}),
    ...(images.length ? { images } : {}),
    ...(result.structuredContent !== undefined ? { structured: result.structuredContent as JsonValue } : {}),
    fresh: true,
  };
}

/** A screen shot's result as a script reads it: computers_call answers its PNG as an image, `value.data` the words naming
 *  it; here `value` is that image (`{type: "image", mimeType, size, width, ...}`, no data), which the script's value is
 *  given the PNG of (scriptValue), so the script holds the pixels and, returning it, answers the image. */
function shotOf(result: NestedResult): NestedResult {
  const structured = isObject(result.structured as Json) ? (result.structured as Json) : undefined;
  if (!structured || !isObject(structured.value) || !result.images?.length) return result;
  const { data: _named, ...value } = structured.value;
  return { ...result, structured: { ...structured, value: { type: "image", mimeType: result.images[0]!.mimeType, ...value } } as JsonValue };
}

/** What a script left held: the computers it started and did not let go (id: provider); the starts that answered
 *  `starting` and have no outcome since (idempotency_key: the id they answered); and the starts whose call has not ended
 *  (idempotency_key: how many), which may still bring a computer up. */
type Left = { held: Map<string, string>; pending: Map<string, string>; calling: Map<string, number> };

/** `work`, or the reason `signal` aborted with once it did first: `work` goes on, its end no longer waited on here. */
function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** The calls a script makes, each the tool's own run with the caller's context: as a client without MCP tasks (a command
 *  in the background answers its process id), and keeping what it left held. A start goes under an idempotency_key (one
 *  made when it names none), so a start the script's end cuts is named by it. A call waits on its tool's run until the
 *  script's stop (a Python script's deadline) and no longer: the run goes on, and what it left is kept as it ends. */
function nestedCalls(byName: ReadonlyMap<string, Tool>, context: Context, calls: Set<Promise<unknown>>, left?: Left): NestedCalls {
  const count = (key: string, by: number) => {
    if (!left) return;
    const now = (left.calling.get(key) ?? 0) + by;
    if (now > 0) left.calling.set(key, now);
    else left.calling.delete(key);
  };
  const run = async (name: string, args: Json): Promise<NestedResult> => {
    const tool = byName.get(name)!;
    const given = tool.keyed === undefined ? args : withKey(args);
    const key = left && name === "start" ? String(given.idempotency_key) : undefined;
    if (key !== undefined) count(key, 1);
    let result: NestedResult;
    try {
      result = nestedOf(await tool.run(given, { ...context, client: {} }));
      if (left && name === "call" && given.method === "screen.shot") result = shotOf(result);
    } catch (error) {
      if (!(error instanceof ArgumentError)) throw error;
      result = { text: `${error.field}: ${error.message}`, isError: true, fresh: true };
    } finally {
      if (key !== undefined) count(key, -1);
    }
    if (!left) return result;
    const value = isObject(result.structured) ? result.structured : {};
    // A start's outcome is known once it answers a computer up (held), or starting again (still pending); a refusal
    // (a retry under its key with other arguments) says nothing of the start that key named.
    if (key !== undefined && !result.isError && typeof value.id === "string") {
      if (value.state === "starting") left.pending.set(key, value.id);
      else {
        left.pending.delete(key);
        left.held.set(value.id, String(value.provider ?? ""));
      }
    }
    if (name === "release" && !result.isError) {
      const id = String(args.id);
      left.held.delete(id);
      for (const [key, pending] of left.pending) if (pending === id) left.pending.delete(key);
    }
    return result;
  };
  return {
    memo: async (_key, value) => (typeof value === "function" ? await value() : value),
    call(name, args, _key, signal) {
      const work = run(name, args as Json);
      calls.add(work);
      const ended = () => calls.delete(work);
      work.then(ended, ended);
      return signal ? until(work, signal) : work;
    },
  };
}

/** The line a script's answer ends with when it left a computer held, or a start on its way. */
function leftLine(left: Left): string | undefined {
  const parts = [
    ...[...left.held].map(([id, provider]) => `${id}${provider ? ` (${provider})` : ""}`),
    ...[...new Set([...left.pending.keys(), ...left.calling.keys()])].map((key) => `a start under idempotency_key "${key}" (computers_start with that key answers its id)`),
  ];
  return parts.length ? `Still held, and billed until released: ${parts.join(", ")}. Release each with computers_release, or computers.release({id}) in a script.` : undefined;
}

/** A script's answer as the tool's result: its text (and what it left held), its images. */
function codeResult(answer: ScriptAnswer, left?: Left): Json {
  const line = left && leftLine(left);
  const words = [answer.text, line].filter(Boolean).join("\n");
  return {
    structuredContent: { text: words },
    content: [{ type: "text", text: words }, ...(answer.images ?? []).map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType }))],
    ...(answer.isError ? { isError: true } : {}),
  };
}

/** The search and code tools over the same calls of an API. */
export function codeTools(tools: readonly Tool[], api: CodeApi = COMPUTERS_API): Tool[] {
  const { binding, prefix, search, code, example, pythonExample } = api;
  const byName = new Map(tools.map((tool) => [callName(tool, api), tool]));
  const hosts: HostTool[] = tools.map((tool) => ({ name: callName(tool, api), description: [tool.description, tool.docs].filter(Boolean).join(" "), inputSchema: tool.inputSchema, replay: "never", call: async () => ({ text: "" }) }));
  const names = hosts.map((tool) => tool.name).join(", ");
  const held = api.holds ? "; a computer it started and did not release is named in the answer, held and billed until released" : "";
  return [
    {
      name: search, title: api.searchTitle, annotations: READ,
      description: `The typed \`${binding.name}\` API a ${code} script calls (${names}): TypeScript declarations of the calls matching query, best first, each with its docs; without query, all of them. Each call is the ${prefix} tool of its name, with its arguments.`,
      outputSchema: TEXT_OUTPUT,
      inputSchema: { type: "object", properties: { query: { type: "string", description: `Optional: what the call should do, in a few words (${api.queryExample}).` } } },
      run: async (args) => {
        const query = args.query === undefined ? "" : text(args, "query");
        const matched = query ? searchCalls(query, tools, api) : tools;
        if (matched.length === 0) return ownResult({ error: { code: "not_found", message: `no call of the ${binding.name} API matches ${JSON.stringify(query)}; its calls are ${names}: ${search} with no query answers them all` } }, true);
        const words = declarations(matched, api);
        return { content: [{ type: "text", text: words }], structuredContent: { text: words } };
      },
    },
    {
      name: code, title: api.codeTitle, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description: `Runs a script that calls the \`${binding.name}\` API, in one tool call: ${example} (${search} has the typed API: ${names}). Each call is the ${prefix} tool of its name, with your token; one that fails throws its words. JavaScript (default; the body of an async function) runs its calls as it makes them, so \`await Promise.all(...)\` fans them out; Python (${pythonExample ? `${pythonExample}, ` : ""}Monty's subset) runs them one after another. The script has no network, environment, keys or files: its console output (print) and its returned value are the answer. It has ${Math.round((MCP_TIMING.answerMs * CODE_SHARE) / 1000)} s in all${held}.`,
      outputSchema: TEXT_OUTPUT,
      inputSchema: {
        type: "object", required: ["code"],
        properties: {
          code: { type: "string", description: "The script: in JavaScript the body of an async function (top-level await and return work)." },
          language: { type: "string", enum: [...CODE_LANGUAGES], description: "js (default) or python." },
        },
      },
      run: async (args, context) => {
        const code = text(args, "code");
        const language = args.language ?? CODE_LANGUAGES[0];
        if (!CODE_LANGUAGES.includes(language as (typeof CODE_LANGUAGES)[number])) throw new ArgumentError("language", "not_an_option", `language is ${CODE_LANGUAGES.join(" or ")}`);
        if (!takeScriptPlace()) return ownResult({ error: { code: "too_many_scripts", message: `this server runs ${MAX_SCRIPTS} scripts at once (a script counts until every call it made has ended), and that many are running: call again in a few seconds`, retryable: true, request_id: context.requestId } }, true);
        const calls = new Set<Promise<unknown>>();
        const left: Left | undefined = api.holds ? { held: new Map(), pending: new Map(), calling: new Map() } : undefined;
        try {
          const nested = nestedCalls(byName, context, calls, left);
          // The script's time counts from here, its engine's start in it (a jailed child's can take seconds cold), so its
          // answer, and what it left held, comes before the endpoint's.
          const ms = Math.floor((context.timing ?? MCP_TIMING).answerMs * CODE_SHARE);
          const options = { shared: await context.shared?.(), ms, until: Date.now() + ms, binding };
          const signal = context.signal ?? new AbortController().signal;
          const answer = language === "python" ? await (await import("./runner/codemode-python.js")).runPython(code, hosts, nested, signal, options) : await runScript(code, hosts, nested, signal, { ...options, concurrent: true });
          return codeResult(answer, left);
        } finally {
          // Its answer goes now; its place, once the calls it did not wait on (or its deadline cut) have ended.
          void Promise.allSettled(calls).then(freeScriptPlace);
        }
      },
    },
  ];
}
