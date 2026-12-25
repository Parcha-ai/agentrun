// A script a backend runs here, its calls answered by the backend (POST /v2/scripts). A backend in front of this server
// (the API-only profile, api-only.ts) gives its users code mode over its own API: the script runs on this server's
// codemode engine, in the jailed child (runner/script-jail.ts), and every call it makes goes back to the backend, which
// makes it as its user's own request and posts the answer. This server answers none of the calls itself, holds nothing
// of the backend's, and calls nothing: a script can do no more than the backend's user could by making its calls one by
// one. A script runs jailed or not at all (AGENTRUN_SCRIPT_JAIL=required), whatever runs in process elsewhere here.
//
// The answer to POST /v2/scripts is a stream of lines (application/x-ndjson), open while the script runs:
//   {"t":"script","id":"scr_..."}            first: the id its answers and its stop name
//   {"t":"call","n":1,"name":"...","args":{}} each call as the script makes it; concurrent calls come one after another
//   {"t":"tick"}                              every TICK_MS, so no reader's idle cut lands while a call is out
//   {"t":"end","text":"...",...}              last: the script's answer (its output and value, or why it failed)
// POST /v2/scripts/{id}/answers takes one call's answer, by its `n`; DELETE /v2/scripts/{id} kills the script, and so
// does the stream's close: a script lives as long as its backend reads it.
//
// The scripts are held in this process, in memory: a script is one server's, and its answers must reach that one. Where
// several servers share a store behind one address (AGENTRUN_SHARED_STORE), a script's id says which server runs it, and
// another that gets its answer or its stop passes the request on to that one (script-owner.ts).
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HostTool, JsonValue, NestedCalls, NestedResult, ToolImage } from "@parcha/agentrun-kernel";
import type { SCRIPT_ROUTES } from "./api-only.js";
import { BODY_FIELDS } from "./body-fields.js";
import { SHARED_STORE_ENV } from "./env-switch.js";
import { ApiError, type InputIssue, invalid, unsupported } from "./errors.js";
import { CODEMODE_LANGUAGES, CODEMODE_MS, META_TOOLS, runScript, type ScriptAnswer, type ScriptBinding } from "./runner/meta-tools.js";
import { SCRIPT_JAIL_ENV } from "./runner/script-jail.js";
import { newScriptId, passedOn, passTo, type ScriptOwners } from "./script-owner.js";
import { freeScriptPlace, takeScriptPlace } from "./script-places.js";
import { isObject, type Json, unknownFields } from "./validate.js";
import { workspaceNow } from "./workspace-scope.js";

/** The most scripts one workspace (or the unscoped requests, together) runs at once, of MAX_SCRIPTS in all. */
export const SCRIPTS_PER_WORKSPACE = 2;
/** The most bytes a script's code is. */
export const CODE_MAX = 256 << 10;
/** The most bytes one answer's body is. */
export const ANSWER_BODY_MAX = 4 << 20;
/** The most bytes of answers one script takes in all: the codemode engine keeps every answered call's result until the
 *  script ends (its words if it stops at a call), in this process, past the jail's memory bound. MAX_SCRIPTS of them
 *  hold at most MAX_SCRIPTS times this. */
export const ANSWERS_MAX = 32 << 20;
/** The most calls a script's API has, and the most images one answer carries. */
export const MAX_CALLS = 64;
export const MAX_ANSWER_IMAGES = 16;
/** A script's time when its start names none. */
export const SCRIPT_DEFAULT_MS = 50_000;
/** How often the stream says it is alive while nothing else is said. */
export const TICK_MS = 10_000;

/** A call's name and the binding's: a JavaScript identifier, as a script calls it. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const BINDING = /^[a-z][a-z0-9_]{0,31}$/;
/** The names a script's own body takes beside its binding (meta-tools.ts scriptBody). */
const TAKEN = new Set(["console", "computer"]);
/** The words a binding can't be: JavaScript's (scriptBody makes the binding a strict async function's parameter) and
 *  Python's (it imports the binding as a module), so a binding the request passes always parses. */
const RESERVED = new Set([
  ..."arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof undefined var void while with yield".split(" "),
  ..."and as assert async def del elif except from global is lambda nonlocal not or pass raise".split(" "),
]);

/** How many entries of `value` an answer's images can fill: each `{type: "image"}` with no data, at any depth, as the
 *  script's engine fills them (meta-tools.ts withImageData). */
function imageEntries(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum: number, entry) => sum + imageEntries(entry), 0);
  if (value === null || typeof value !== "object") return 0;
  const record = value as Record<string, unknown>;
  if (record.type === "image" && record.data === undefined) return 1;
  return Object.values(record).reduce((sum: number, entry) => sum + imageEntries(entry), 0);
}

export const SCRIPT_JAIL_OFF = `This server runs a backend's script jailed or not at all, and its scripts are not jailed (${SCRIPT_JAIL_ENV} is not required): nothing was run. Its operator sets ${SCRIPT_JAIL_ENV}=required on a Linux server with agentrun-jail.`;
const STOPPED = (id: string) => `The script was stopped (DELETE /v2/scripts/${id}): nothing more of it runs, and a call it made that is still out gets no use of its answer.`;
const SCRIPT_BACKEND_ONLY = "A script is a backend's: it takes this server's own token (AGENTRUN_TOKENS), sent for no person (no AgentRun-Caller). A key made in the console and the console's session are refused.";
const SHARED_NO_SCRIPTS = `This server shares its store with others (${SHARED_STORE_ENV}=1) and has no network address they reach it at, so a script's answers could miss it: nothing was run.`;
const GONE ="No script here has this id: it ended, or it was never started here.";
const OVER_ANSWERS = `The script's answers passed ${ANSWERS_MAX} bytes in all, so it was stopped: nothing more of it runs, and the answer that passed it went to no call. A script that needs more asks for less in each call, or runs as more than one script.`;

type Script = {
  readonly id: string;
  readonly workspace: string | undefined;
  /** Each call out, by its number: what settles it with its answer. */
  readonly asked: Map<number, (result: NestedResult) => void>;
  readonly stop: AbortController;
  next: number;
  /** The bytes of the answers it took (ANSWERS_MAX). */
  answered: number;
  /** Why it was stopped, its end line's words: a DELETE, or its answers past ANSWERS_MAX. */
  stopped: string | undefined;
};

const scripts = new Map<string, Script>();
const byWorkspace = new Map<string, number>();
const placeOf = (workspace: string | undefined) => workspace ?? "";

/** What POST /v2/scripts was asked: checked, or refused with every issue (422) or its size (413). */
function started(body: Json): { code: string; language: (typeof CODEMODE_LANGUAGES)[number]; ms: number; binding: ScriptBinding; tools: HostTool[] } {
  const issues: InputIssue[] = unknownFields(body, BODY_FIELDS.startScript);
  const at = (field: string, reason: string, message: string) => issues.push({ field, reason, message });
  const { code, language = "javascript", ms = SCRIPT_DEFAULT_MS, binding = "tools", calls } = body;
  if (typeof code !== "string" || code.trim() === "") at("code", "wrong_type", "code is the script's text, not empty.");
  else if (Buffer.byteLength(code) > CODE_MAX) throw new ApiError("payload_too_large", `A script's code is at most ${CODE_MAX} bytes.`);
  if (!CODEMODE_LANGUAGES.includes(language as (typeof CODEMODE_LANGUAGES)[number])) at("language", "not_an_option", `language is ${CODEMODE_LANGUAGES.join(" or ")}.`);
  if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 1 || ms > CODEMODE_MS) at("ms", "out_of_range", `ms is a whole number of milliseconds from 1 to ${CODEMODE_MS}.`);
  if (typeof binding !== "string" || !BINDING.test(binding) || TAKEN.has(binding)) at("binding", "wrong_type", `binding is the name the script calls its API under: lower case letters, digits and _, starting with a letter, at most 32, and not ${[...TAKEN].join(" or ")}.`);
  else if (RESERVED.has(binding)) at("binding", "not_allowed", `binding ${binding} is a word JavaScript or Python keeps for itself, so the script could not be given its API under it: choose another name.`);
  const tools: HostTool[] = [];
  if (!Array.isArray(calls) || calls.length === 0 || calls.length > MAX_CALLS) at("calls", "wrong_type", `calls is the script's API: 1 to ${MAX_CALLS} calls, each {name, description, input_schema}.`);
  else {
    calls.forEach((call: unknown, index) => {
      const field = `calls[${index}]`;
      if (!isObject(call)) return at(field, "wrong_type", `${field} is not an object.`);
      const extra = Object.keys(call).filter((key) => !["name", "description", "input_schema"].includes(key));
      if (extra.length) return at(`${field}.${extra[0]}`, "not_allowed", `A call keeps no field ${extra[0]}.`);
      const { name, description = "", input_schema: schema = { type: "object" } } = call;
      if (typeof name !== "string" || !NAME.test(name)) return at(`${field}.name`, "wrong_type", "A call's name is a JavaScript identifier of at most 64 characters.");
      if (META_TOOLS.has(name)) return at(`${field}.name`, "not_allowed", `${name} is a name the codemode engine keeps for its own tools (${[...META_TOOLS].join(", ")}), which a script never calls: name the call otherwise.`);
      if (tools.some((tool) => tool.name === name)) return at(`${field}.name`, "duplicate", `Two calls are named ${name}.`);
      if (typeof description !== "string" || description.length > 8192) return at(`${field}.description`, "wrong_type", "A call's description is text of at most 8192 characters.");
      if (!isObject(schema)) return at(`${field}.input_schema`, "wrong_type", "A call's input_schema is a JSON Schema object.");
      tools.push({ name, description, inputSchema: schema, replay: "never", call: async () => ({ text: "" }) });
    });
  }
  if (issues.length) throw invalid(issues);
  return { code: code as string, language: language as (typeof CODEMODE_LANGUAGES)[number], ms: ms as number, binding: { name: binding as string, owner: "the script's API", members: "calls" }, tools };
}

/** A script's calls: each written on its stream, numbered, and settled by its answer; a call out when the script is
 *  stopped (or the call's own signal is) rejects with the stop's reason. */
function remoteCalls(script: Script, write: (line: Json) => void): NestedCalls {
  return {
    memo: async (_key, value) => (typeof value === "function" ? await value() : value),
    call(name, args, _key, signal) {
      const stop = signal ? AbortSignal.any([script.stop.signal, signal]) : script.stop.signal;
      if (stop.aborted) return Promise.reject(stop.reason);
      return new Promise<NestedResult>((resolve, reject) => {
        script.next += 1;
        const n = script.next;
        const stopped = () => {
          script.asked.delete(n);
          reject(stop.reason);
        };
        stop.addEventListener("abort", stopped, { once: true });
        script.asked.set(n, (result) => {
          stop.removeEventListener("abort", stopped);
          resolve(result);
        });
        write({ t: "call", n, name, args });
      });
    },
  };
}

/** A script's answer as its end line. */
function endLine(answer: ScriptAnswer): Json {
  return {
    t: "end",
    text: answer.text,
    ...(answer.isError ? { is_error: true } : {}),
    ...(answer.images?.length ? { images: answer.images.map((image) => ({ data: image.data, mime_type: image.mimeType })) } : {}),
    ...(answer.structured !== undefined ? { structured: answer.structured } : {}),
  };
}

/**
 * POST /v2/scripts: runs `body`'s script, jailed, in `workspace` (the request's: undefined for an unscoped one), its
 * stream on `res`, until it ends, is stopped, or its stream closes. Refused before the stream starts: 503 script_jail_off
 * where scripts are not jailed, 429 too_many_scripts past MAX_SCRIPTS or SCRIPTS_PER_WORKSPACE, 413 past CODE_MAX, 422
 * for any other field.
 */
async function startScript(body: Json, res: ServerResponse, workspace: string | undefined, owners: ScriptOwners | undefined): Promise<void> {
  const asked = started(body);
  // Requiring isolation for a shared run does not opt the server into this endpoint.
  if (process.env[SCRIPT_JAIL_ENV]?.trim() !== "required") throw new ApiError("script_jail_off", SCRIPT_JAIL_OFF);
  const id = owners === undefined ? newScriptId() : owners.signed(newScriptId(), asked.ms);
  if (id === undefined) throw unsupported("scripts", SHARED_NO_SCRIPTS);
  const place = placeOf(workspace);
  if ((byWorkspace.get(place) ?? 0) >= SCRIPTS_PER_WORKSPACE) throw new ApiError("too_many_scripts", `A workspace runs ${SCRIPTS_PER_WORKSPACE} scripts at once here, and this one's are running: start it again once one ends.`);
  if (!takeScriptPlace()) throw new ApiError("too_many_scripts", "This server runs as many scripts as it takes at once: start it again in a few seconds.");
  byWorkspace.set(place, (byWorkspace.get(place) ?? 0) + 1);
  const script: Script = { id, workspace, asked: new Map(), stop: new AbortController(), next: 0, answered: 0, stopped: undefined };
  scripts.set(script.id, script);
  let ended = false;
  const write = (line: Json) => {
    if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(line)}\n`);
  };
  res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  write({ t: "script", id: script.id });
  const tick = setInterval(() => write({ t: "tick" }), TICK_MS);
  tick.unref();
  // A stream closed before its end line: no one reads the script any more, so it is killed.
  res.once("close", () => {
    if (!ended) script.stop.abort(new Error("its stream closed"));
  });
  try {
    const nested = remoteCalls(script, write);
    const options = { ms: asked.ms, until: Date.now() + asked.ms, binding: asked.binding };
    const answer = asked.language === "python"
      ? await (await import("./runner/codemode-python.js")).runPython(asked.code, asked.tools, nested, script.stop.signal, options)
      : await runScript(asked.code, asked.tools, nested, script.stop.signal, { ...options, concurrent: true });
    write(endLine(answer));
  } catch (error) {
    if (script.stopped !== undefined) write(endLine({ text: script.stopped, isError: true }));
    else if (!script.stop.signal.aborted) write(endLine({ text: `The script failed: ${error instanceof Error ? error.message : String(error)}`, isError: true }));
  } finally {
    ended = true;
    clearInterval(tick);
    script.stop.abort(new Error("its script ended"));
    scripts.delete(script.id);
    const left = (byWorkspace.get(place) ?? 1) - 1;
    if (left > 0) byWorkspace.set(place, left);
    else byWorkspace.delete(place);
    freeScriptPlace();
    if (!res.writableEnded) res.end();
  }
}

/** The script `id` names in `workspace`: another workspace's reads as none, as one that ended does. */
function scriptOf(id: string, workspace: string | undefined): Script {
  const script = scripts.get(id);
  if (!script || script.workspace !== workspace) throw new ApiError("not_found", GONE);
  return script;
}

/** POST /v2/scripts/{id}/answers: one call's answer, `{n, ok, value}` or `{n, ok: false, message}`, with any `images`
 *  ({data, mime_type}, base64) beside a value. 409 script_call_unasked for a call the script has not made or that was
 *  answered. */
function answerScript(id: string, body: Json, workspace: string | undefined): void {
  const script = scriptOf(id, workspace);
  const issues: InputIssue[] = unknownFields(body, BODY_FIELDS.answerScript);
  const at = (field: string, reason: string, message: string) => issues.push({ field, reason, message });
  const { n, ok, value, message, images = [] } = body;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) at("n", "wrong_type", "n is the number of the call answered, as its call line said.");
  if (typeof ok !== "boolean") at("ok", "wrong_type", "ok is true for the call's value, false for its failure.");
  else if (!ok && (typeof message !== "string" || message === "")) at("message", "wrong_type", "A failed call's answer says why in message.");
  if (!Array.isArray(images) || images.length > MAX_ANSWER_IMAGES || !images.every((image) => isObject(image) && typeof image.data === "string" && typeof image.mime_type === "string" && /^image\/[a-z0-9.+-]{1,64}$/.test(image.mime_type))) {
    at("images", "wrong_type", `images is at most ${MAX_ANSWER_IMAGES} images, each {data, mime_type}: base64 and an image/ type.`);
  } else if (images.length > (ok === true ? imageEntries(value) : 0)) {
    at("images", "not_allowed", `Each image fills one {"type": "image"} entry of value that has no data, in order, and that is how the script holds it; this answer has ${images.length} images and ${ok === true ? imageEntries(value) : 0} such entries, so an image would be lost. Put an entry in value for each.`);
  }
  if (issues.length) throw invalid(issues);
  const settle = script.asked.get(n as number);
  if (!settle) throw new ApiError("script_call_unasked", `The script has no call ${n} waiting for its answer: it made no such call, or that call was answered.`);
  const bytes = Buffer.byteLength(JSON.stringify(body));
  if (script.answered + bytes > ANSWERS_MAX) {
    script.stopped = OVER_ANSWERS;
    script.stop.abort(new Error(OVER_ANSWERS));
    throw new ApiError("payload_too_large", OVER_ANSWERS);
  }
  script.answered += bytes;
  script.asked.delete(n as number);
  const shown: ToolImage[] = (images as Json[]).map((image) => ({ data: String(image.data), mimeType: String(image.mime_type) }));
  settle(ok
    ? { text: typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value), ...(value !== undefined ? { structured: value as JsonValue } : {}), ...(shown.length ? { images: shown } : {}), fresh: true }
    : { text: String(message), isError: true, fresh: true });
}

/** DELETE /v2/scripts/{id}: kills the script; its stream ends with its end line, saying so. */
function stopScript(id: string, workspace: string | undefined): void {
  const script = scriptOf(id, workspace);
  script.stopped = STOPPED(id);
  script.stop.abort(new Error(script.stopped));
}

interface ScriptRouteDeps {
  byHost(req: IncomingMessage): boolean;
  bodyOf(req: IncomingMessage, max?: number): Promise<Json>;
  /** Where other servers serve this one's store beside it (shared-store.ts): whose script an id names. */
  readonly owners?: ScriptOwners | undefined;
}

/** A backend's alone: its own token, sent for no person, in its user's workspace or in none. */
export async function scriptRoute(
  req: IncomingMessage,
  res: ServerResponse,
  name: (typeof SCRIPT_ROUTES)[number],
  id: string,
  { byHost, bodyOf, owners }: ScriptRouteDeps,
): Promise<void> {
  if (!byHost(req)) throw new ApiError("forbidden", SCRIPT_BACKEND_ONLY);
  if (name === "startScript") return await startScript(await bodyOf(req), res, workspaceNow(), owners);
  const elsewhere = scripts.has(id) || passedOn(req) ? undefined : owners?.ownerOf(id);
  if (elsewhere !== undefined) return await passTo(elsewhere, req, res);
  if (name === "answerScript") {
    answerScript(id, await bodyOf(req, ANSWER_BODY_MAX), workspaceNow());
  } else {
    stopScript(id, workspaceNow());
  }
  return void res.writeHead(204, { "cache-control": "no-store" }).end();
}
