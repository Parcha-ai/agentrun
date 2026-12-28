// codemode's Python (`language: "python"`): the script runs in Monty (@pydantic/monty), a Python subset interpreter written
// in Rust, in a worker subprocess of its own, by the JavaScript script's rules (meta-tools.ts runScript). The run's tools
// are the module `tools` (the MCP endpoint's computers_code: `computers`), imported by a feed ahead of the script's, so
// `tools.<name>` works without an import, each a host
// function: a call pauses the script, becomes a nested call (asked about at the gate as that tool, its intent and outcome
// recorded under `<callId>/s<n>`), and its outcome resumes the script as the awaited value, or raises. A refusal, a call cut
// by a crash, or (in a rerun after a park or a crash) the first call that runs now ends the script with the JavaScript
// path's words (endedWith). The clock, the random seed and the tools are the call's first run's (scriptStart), so a rerun
// makes the same calls and the recorded ones answer from their records.
//
// Monty is an optional dependency, loaded on the first Python script: an install without it runs JavaScript scripts as
// ever, and a Python one answers that the package is missing. The script sees its tools and nothing else of the run: no
// environment, files, network or packages; time.sleep returns at once and the clock reads the first run's start.
//
// Limits, as the JavaScript script's: 256 MB of memory and 600 s for the whole script, its calls' time included (Monty's
// own limits bound its memory and its execution time; the host's deadline kills the worker past the whole, and cuts the
// tool call the script waits on). Beyond the JavaScript path's: at most CODEMODE_PY_CALLS tool calls, printed output of
// at most HOST_RESULT_MAX_CHARS characters, and a recursion depth of Monty's 1,000.
import { type CodemodeOutputItem, MAX_OUTPUT_ITEMS } from "@earendil-works/pi-codemode";
import { HOST_RESULT_MAX_CHARS, type HostTool, type JsonValue, type NestedCalls, type NestedResult } from "@parcha/agentrun-kernel";
import { withoutImageData } from "@parcha/agentrun-computer/surface";
import type { FutureResolution, MontySession, Snapshot } from "@pydantic/monty";

import { CODEMODE } from "../meta-tool-names.js";
import type { ScriptComputer } from "../workspace/run-tools.js";
import { CODEMODE_CPU_SECONDS, CODEMODE_MEMORY_BYTES, CODEMODE_MS, coldWords, cutWords, endedWith, ownDiskLine, readyWithin, RUN_BINDING, type ScriptAnswer, type ScriptBinding, type ScriptErrorSink, scriptStart, scriptValue, shownOf, timeLeft, withOwnDisk } from "./meta-tools.js";
import { EngineMissing, type Line, missetWords, type ScriptChild, scriptChild, scriptChildDone, scriptJailOf, unjailedWords } from "./script-jail.js";
import { argumentsOf, imagesIn, plain, pythonName } from "./script-values.js";

/** The package that runs a Python script, and its version: an optional peer of the server, which npm installs only when
 *  asked (Python is opt-in). The version is the server's pinned one (package.json's peerDependencies). */
export const MONTY_PACKAGE = "@pydantic/monty";
const MONTY_VERSION = "1.6.0";
/** The most tool calls one Python script may make. */
export const CODEMODE_PY_CALLS = 1_000;
const TOO_MANY_CALLS = `it called a tool more than ${CODEMODE_PY_CALLS} times, the most one script may: the calls before ran, and nothing after them.`;
/** Monty's own bound on the times a script pauses for its host (each call, each wait for one, each import): a backstop
 *  past the call bound, for a script that loops over imports or image(). */
const MONTY_SUSPENSIONS = 10 * CODEMODE_PY_CALLS;

type Monty = typeof import("@pydantic/monty");
let loading: Promise<Monty> | undefined;

/** Monty, loaded once; rejected (and the reason kept) where it is not installed. */
function monty(): Promise<Monty> {
  loading ??= import(MONTY_PACKAGE) as Promise<Monty>;
  return loading;
}

/** Why a script failed, as Monty words it: a Python exception with its traceback, else its summary. */
function failureOf(lib: Monty, error: unknown): string | undefined {
  if (error instanceof lib.MontyRuntimeError || error instanceof lib.MontySyntaxError) return error.display("traceback").trim();
  if (error instanceof lib.MontyError) return error.display("type-msg");
  return undefined;
}

/** Whether loading Monty failed because a package is not installed: Monty itself, or its binary for this platform (none
 *  for musl at 1.6.0), whose loader throws with each failed require's MODULE_NOT_FOUND chained as its cause. */
function notInstalled(error: unknown): boolean {
  if ((error as { code?: unknown } | null)?.code === "ERR_MODULE_NOT_FOUND") return true;
  let cause = (error as { cause?: unknown } | null)?.cause;
  if (cause === undefined) return false;
  for (; cause !== undefined; cause = (cause as { cause?: unknown }).cause) {
    if ((cause as { code?: unknown } | null)?.code !== "MODULE_NOT_FOUND") return false;
  }
  return true;
}

/** The words of a Python script this install can't run, Monty being absent: nothing ran. */
const optInWords = (why: string) => `${CODEMODE} can't run Python here: ${why}. Write the script in JavaScript instead. Nothing was run.`;
const MISSING = `Python is opt-in, and this install lacks ${MONTY_PACKAGE} or its build for this platform (there are builds for glibc Linux and macOS, x64 or arm64, and Windows x64): \`npm i ${MONTY_PACKAGE}@${MONTY_VERSION}\` beside the server adds it`;

/** A Python script's output as both paths keep it: print()'s text and image()'s images in order, print() capped at
 *  HOST_RESULT_MAX_CHARS (past which `kill` ends the script), and the failure answers that show it. */
function pythonOutput(ms: number, kill: () => void, jsonResult = false) {
  const output: CodemodeOutputItem[] = [];
  const told: { name: string; result: NestedResult }[] = [];
  // The files it wrote on a computer the run's folder is not mounted in, told once it ends (ownDiskLine).
  const ownDisk: string[] = [];
  let printed = "";
  // print() output kept so far, across flushes: at most HOST_RESULT_MAX_CHARS, past which the script is killed.
  let kept = 0;
  const state = { overPrinted: false };
  const print = (text: string) => {
    if (state.overPrinted) return;
    const room = HOST_RESULT_MAX_CHARS - kept;
    printed += text.slice(0, room);
    kept += Math.min(text.length, room);
    if (text.length > room) {
      state.overPrinted = true;
      kill();
    }
  };
  // print() output so far, as one text item of the answer (its last newline off, as console.log's item has none).
  const flush = () => {
    if (printed) output.push({ type: "text", text: printed.replace(/\n$/, "") });
    printed = "";
  };
  const failed = (why: string): ScriptAnswer => endedIn(`The script failed: ${why}`);
  /** The script's print() output and images so far, then `words`: an error. */
  const endedIn = (words: string): ScriptAnswer => {
    flush();
    const shown = shownOf(output, undefined);
    return { text: [withOwnDisk(shown.text, ownDisk), words].filter(Boolean).join("\n"), isError: true, ...(shown.images.length ? { images: shown.images } : {}) };
  };
  const overPrint = () => failed(`it printed more than ${HOST_RESULT_MAX_CHARS} characters, the most one script may: its output up to there is above, and nothing after it ran.`);
  const pastDeadline = () => failed(`the script ran past ${ms} ms.`);
  /** The answer of a script that finished, `value` its last expression's (undefined: None). */
  const finish = (value: unknown): ScriptAnswer => {
    flush();
    const shown = shownOf(output, value);
    // The files it wrote on a computer's own disk, then what it showed.
    const text = withOwnDisk(shown.text, ownDisk);
    return { text: text || "(the script returned nothing and showed nothing)", ...(shown.images.length ? { images: shown.images } : {}), ...(value !== undefined ? { structured: (jsonResult ? value : withoutImageData(value)) as JsonValue } : {}) };
  };
  return { output, told, ownDisk, state, print, flush, failed, endedIn, overPrint, pastDeadline, finish };
}

/** Run `script` in Monty over `tools`, each call a nested call answered in the order the script made them, for at most
 *  `ms` (CODEMODE_MS; a test's shorter one). `computer`: the run's desktop or phone as a script gets it bound, whose
 *  `apart` makes a script that ends tell each file it wrote there (ownDiskLine), as a JavaScript script does. `binding`:
 *  the module the tools are imported as (RUN_BINDING's `tools`). */
export async function runPython(script: string, tools: readonly HostTool[], nested: NestedCalls, signal: AbortSignal, { shared, ms = CODEMODE_MS, until, computer, binding = RUN_BINDING, onScriptError }: { readonly shared?: boolean; readonly ms?: number; readonly until?: number; readonly computer?: ScriptComputer; readonly binding?: ScriptBinding; readonly onScriptError?: ScriptErrorSink } = {}): Promise<ScriptAnswer> {
  // AGENTRUN_SCRIPT_JAIL=required: Monty's WebAssembly build runs in a jailed child (script-jail.ts), or nothing runs.
  const jail = scriptJailOf(process.env, shared);
  if (jail.mode === "misset") return { text: missetWords(CODEMODE, jail.value), isError: true };
  if (jail.mode === "required") return runPythonJailed(script, tools, nested, signal, jail.binary, ms, until, computer, binding.name, binding.jsonResult, onScriptError);
  const module = binding.name;
  let lib: Monty;
  try {
    lib = await monty();
  } catch (error) {
    return { text: optInWords(notInstalled(error) ? MISSING : `${MONTY_PACKAGE} did not load: ${(error instanceof Error ? error.message : String(error)).replace(/\.+$/, "")}`), isError: true };
  }
  let pool: Awaited<ReturnType<Monty["Monty"]["create"]>>;
  try {
    pool = await lib.Monty.create({ minProcesses: 1, maxProcesses: 1, maxCheckoutsPerWorker: 1 });
  } catch (error) {
    return { text: optInWords(`${MONTY_PACKAGE} could not start its worker: ${error instanceof Error ? error.message : String(error)}`), isError: true };
  }
  // The script's own time: what its engine's start left of it (ScriptOptions' until).
  const budget = timeLeft(ms, until);
  if (budget === 0) {
    await pool.close();
    return { text: coldWords(ms), isError: true };
  }
  const deadline = AbortSignal.timeout(budget);
  const stop = AbortSignal.any([signal, deadline]);
  let session: MontySession | undefined;
  let kill = () => {};
  const { output, told, ownDisk, state, print, flush, failed, overPrint, pastDeadline, finish } = pythonOutput(ms, () => kill(), binding.jsonResult);
  try {
    const { start, rerun, kept: offered } = await scriptStart(tools, nested);
    const byName = new Map(offered.map((tool) => [pythonName(tool.jsName), tool]));
    session = await pool.checkout({
      scriptName: "script.py",
      externalModules: { [module]: new lib.ExternalModule(Object.fromEntries([...byName.keys()].map((name) => [name, () => undefined]))) },
      limits: { maxMemory: CODEMODE_MEMORY_BYTES, maxFeedDurationSecs: budget / 1000, maxSuspensions: MONTY_SUSPENSIONS },
      osPolicy: { datetime: new Date(start.startedAt), randomStart: { seed: start.seed }, sleep: "zero" },
    });
    // The worker is this script's alone (a pool of one, never reused): past the deadline, or once the call is aborted, it
    // is killed mid-turn, which a session's close does not do.
    const pid = session.workerPid;
    kill = () => {
      try {
        if (pid !== undefined) process.kill(pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    };
    stop.addEventListener("abort", kill, { once: true });
    // A stop that came while the script started (its start read, its worker checked out): an abort listener added
    // after it never hears it, so the worker goes now and no step of the script runs.
    if (stop.aborted) {
      kill();
      stop.throwIfAborted();
    }
    const answers = new Map<number, FutureResolution>();
    let calls = 0;
    // `tools` imported by a feed of its own, ahead of the script's: the script's lines keep their numbers.
    await session.feedRun(`import ${module}`);
    stop.throwIfAborted();
    let snap: Snapshot = await session.feedStart(script, {
      inputs: { ALL_TOOLS: offered.map((tool) => ({ name: pythonName(tool.jsName), description: tool.description })) },
      externalLookup: { image: () => undefined },
      printCallback: (_stream, text) => print(text),
    });
    while (!(snap instanceof lib.MontyComplete)) {
      if (snap instanceof lib.FutureSnapshot) {
        // Every task waits on calls already answered (each is answered when made): deliver their outcomes.
        const ids = snap.pendingCallIds.filter((id) => answers.has(id));
        snap = await snap.resume(ids.map((id) => answers.get(id)!));
        for (const id of ids) answers.delete(id);
        continue;
      }
      // A name the script never defined: Python's NameError.
      if (snap instanceof lib.NameLookupSnapshot) {
        snap = await snap.resume();
        continue;
      }
      // An import (Monty's own modules, or `tools` again) or any other OS call: no mounts and no handler, so Monty's own
      // answer (the module, or the call's refusal: no files, environment or clock beyond the session's).
      if (snap.isOsFunction) {
        snap = await snap.resumeAuto();
        continue;
      }
      if (snap.functionName === "image") {
        flush();
        for (const image of imagesIn(plain(snap.args[0]))) output.push({ type: "image", data: image.data, mimeType: image.mimeType });
        snap = await snap.resume(null);
        continue;
      }
      const tool = snap.functionName.startsWith(`${module}.`) ? byName.get(snap.functionName.slice(module.length + 1)) : undefined;
      if (!tool) {
        snap = await snap.resumeNotFound();
        continue;
      }
      const args = argumentsOf(snap);
      if (typeof args === "string") {
        snap = await snap.resumeError(new TypeError(args));
        continue;
      }
      calls += 1;
      if (calls > CODEMODE_PY_CALLS) return failed(TOO_MANY_CALLS);
      if (state.overPrinted) return overPrint();
      // The call runs on the script's stop as well as the run's: past the deadline the host's work is cut too.
      const result = await nested.call(tool.name, args, `s${snap.callId}`, stop);
      told.push({ name: tool.name, result });
      const line = ownDiskLine(computer, tool.name, args, result);
      if (line !== undefined) ownDisk.push(line);
      // A refusal, a call cut by a crash, or (in a rerun) the first call that ran now: the script ends with it.
      if (result.refused || result.interrupted || (rerun && result.fresh)) return endedWith(told, result, rerun && result.fresh && !result.refused);
      if (stop.aborted) break;
      answers.set(snap.callId, result.isError ? { callId: snap.callId, error: new Error(result.text) } : { callId: snap.callId, value: scriptValue(result) });
      snap = await snap.resumeFuture();
    }
    if (signal.aborted) throw signal.reason ?? new Error(`${CODEMODE} was stopped`);
    if (deadline.aborted) return pastDeadline();
    if (state.overPrinted) return overPrint();
    // A script whose last line is no expression ends with None: it returned nothing.
    return finish(snap instanceof lib.MontyComplete && snap.output !== null ? plain(snap.output) : undefined);
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? new Error(`${CODEMODE} was stopped`);
    if (deadline.aborted) return pastDeadline();
    if (state.overPrinted) return overPrint();
    const why = failureOf(lib, error);
    if (why === undefined) throw error;
    // A Monty error is the script's own: its syntax, its exception, its types.
    onScriptError?.({ message: why });
    return failed(why);
  } finally {
    stop.removeEventListener("abort", kill);
    // A script that ended mid-turn (a refusal, the call bound) leaves its worker paused: it goes with the pool.
    await session?.close().catch(() => {});
    await pool.close();
  }
}

/** What a jailed Python host sent that no script host sends: the child is stopped and the script fails with this. */
const PY_PROTOCOL = (what: string) => `the script's sandbox sent ${what}, which a script host never sends; it was stopped`;

/** An image line's images, or undefined if it isn't one a host sends. */
function imagesOf(value: unknown): { data: string; mimeType: string }[] | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const image of value) {
    const record = image as Record<string, unknown> | null;
    if (record === null || typeof record !== "object" || typeof record.data !== "string" || typeof record.mimeType !== "string" || record.mimeType.length > 255) return undefined;
  }
  return value as { data: string; mimeType: string }[];
}

/** runPython's script, run in a jailed child (script-host.js python, Monty's WebAssembly build) by the same rules: the
 *  child runs the interpreter and says each print, image and call; every decision stays here (which tool a call
 *  names, the gate, the journal, the call bound, the print bound, the deadline and the kill). */
async function runPythonJailed(script: string, tools: readonly HostTool[], nested: NestedCalls, signal: AbortSignal, binary: string, ms: number, until: number | undefined, computer: ScriptComputer | undefined, module: string, jsonResult = false, onScriptError?: ScriptErrorSink): Promise<ScriptAnswer> {
  let child: ScriptChild;
  try {
    child = await scriptChild(binary, "python", CODEMODE_CPU_SECONDS, signal, readyWithin(ms, until));
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? new Error(`${CODEMODE} was stopped`);
    if (error instanceof EngineMissing) return { text: optInWords(MISSING), isError: true };
    if (timeLeft(ms, until) === 0) return { text: coldWords(ms), isError: true };
    return { text: unjailedWords(CODEMODE, error instanceof Error ? error.message : String(error)), isError: true, jailUnavailable: true };
  }
  // The script's own time: what its child's start left of it (ScriptOptions' until).
  const budget = timeLeft(ms, until);
  if (budget === 0) {
    child.kill("its script's time went on its start");
    return { text: coldWords(ms), isError: true };
  }
  const deadline = AbortSignal.timeout(budget);
  const stop = AbortSignal.any([signal, deadline]);
  const kill = () => child.kill("its script was stopped");
  const { output, told, ownDisk, state, print, flush, failed, endedIn, overPrint, pastDeadline, finish } = pythonOutput(ms, kill, jsonResult);
  // The child's lines, one at a time in the order it sent them; its end once it is gone.
  const lines: Line[] = [];
  let gone: string | undefined;
  let wake = () => {};
  child.onLine((line) => {
    lines.push(line);
    wake();
  });
  child.onEnd((why) => {
    gone = why;
    wake();
  });
  const next = async (): Promise<Line | undefined> => {
    while (lines.length === 0 && gone === undefined) await new Promise<void>((resolve) => (wake = resolve));
    return lines.shift();
  };
  stop.addEventListener("abort", kill, { once: true });
  try {
    const { start, rerun, kept: offered } = await scriptStart(tools, nested);
    if (stop.aborted) {
      kill();
      stop.throwIfAborted();
    }
    const byName = new Map(offered.map((tool) => [pythonName(tool.jsName), tool]));
    child.send({
      t: "py",
      script,
      module,
      startedAt: start.startedAt,
      seed: start.seed,
      offered: [...byName].map(([name, tool]) => ({ name, description: tool.description })),
      limits: { maxMemory: CODEMODE_MEMORY_BYTES, maxFeedDurationSecs: budget / 1000, maxSuspensions: MONTY_SUSPENSIONS },
    });
    let calls = 0;
    let lastId = -1;
    let images = 0;
    for (let line = await next(); line !== undefined; line = await next()) {
      if (line.t === "out" && typeof line.text === "string") {
        print(line.text);
        continue;
      }
      if (line.t === "image") {
        const shown = imagesOf(line.images);
        images += shown?.length ?? 0;
        if (!shown || images > MAX_OUTPUT_ITEMS) {
          child.kill(PY_PROTOCOL(shown ? "more images than a script may show" : "a malformed image"));
          break;
        }
        flush();
        for (const image of shown) output.push({ type: "image", data: image.data, mimeType: image.mimeType });
        continue;
      }
      if (line.t === "call") {
        // Its id is Monty's callId, the key the in-process path records the call under: it only goes up, and it may skip,
        // since Monty numbers an image() and a call it refuses for its arguments too. A child that skips a recorded key
        // gains nothing it hasn't: in a rerun any call that runs now ends the script, and every call passes the gate.
        const id = line.id;
        const tool = typeof line.name === "string" ? byName.get(line.name) : undefined;
        const args = line.args;
        if (!Number.isSafeInteger(id) || (id as number) <= lastId || !tool || args === null || typeof args !== "object" || Array.isArray(args)) {
          child.kill(PY_PROTOCOL("a malformed call"));
          break;
        }
        lastId = id as number;
        calls += 1;
        if (calls > CODEMODE_PY_CALLS) return failed(TOO_MANY_CALLS);
        if (state.overPrinted) return overPrint();
        // The child waits on the call: nothing it sends is read meanwhile. The call runs on the script's stop as well.
        child.pause();
        const result = await nested.call(tool.name, args as Record<string, unknown>, `s${lastId}`, stop);
        child.resume();
        told.push({ name: tool.name, result });
        const disk = ownDiskLine(computer, tool.name, args as Record<string, unknown>, result);
        if (disk !== undefined) ownDisk.push(disk);
        // A refusal, a call cut by a crash, or (in a rerun) the first call that ran now: the script ends with it.
        if (result.refused || result.interrupted || (rerun && result.fresh)) return endedWith(told, result, rerun && result.fresh && !result.refused);
        if (stop.aborted) break;
        child.send(result.isError ? { t: "answer", id: lastId, ok: false, message: result.text } : { t: "answer", id: lastId, ok: true, value: scriptValue(result) });
        continue;
      }
      if (line.t === "end") {
        if (signal.aborted) throw signal.reason ?? new Error(`${CODEMODE} was stopped`);
        if (deadline.aborted) return pastDeadline();
        if (state.overPrinted) return overPrint();
        if (line.ok === true) return finish(line.hasValue === true ? line.value : undefined);
        if (typeof line.python === "string") {
          onScriptError?.({ message: line.python });
          return failed(line.python);
        }
        throw new Error(`the script's sandbox failed: ${typeof line.message === "string" ? line.message.slice(0, 2000) : "with no words"}`);
      }
      child.kill(PY_PROTOCOL("a line of no kind it has"));
      break;
    }
    // The child went before the script's end: stopped here, or it died (its memory, its CPU time, a crash).
    if (signal.aborted) throw signal.reason ?? new Error(`${CODEMODE} was stopped`);
    if (deadline.aborted) return pastDeadline();
    if (state.overPrinted) return overPrint();
    const why = child.gone ?? gone ?? "the script's sandbox ended";
    return child.died ? endedIn(cutWords(told, why)) : failed(why);
  } catch (error) {
    // A call cut by the stop or the deadline throws its abort: the script ends in the words an in-process one does.
    if (signal.aborted) throw signal.reason ?? new Error(`${CODEMODE} was stopped`);
    if (deadline.aborted) return pastDeadline();
    if (state.overPrinted) return overPrint();
    throw error;
  } finally {
    stop.removeEventListener("abort", kill);
    scriptChildDone(child, binary, CODEMODE_CPU_SECONDS);
  }
}
