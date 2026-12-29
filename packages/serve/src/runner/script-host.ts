// The script host: the program a codemode script runs in when the run's process starts it jailed (script-jail.ts), a
// child with no keys, no network and no way to reach another process. It runs one script's engine and nothing else:
// pi-codemode's QuickJS VM, inline on this thread through pi-codemode's remote seam (serveCodemodeRemote; the parent's
// RemoteCodemodeSandbox keeps the execution, its determinism and its answers), or Monty's WebAssembly build. All that
// decides stays in the parent: which tool a call names, the gate, the journal, the limits, the deadline and the kill.
// This file imports only Node's own modules, script-values.js and the engine, so the jail's read set holds those files
// and the engine's packages, and nothing else of the server.
//
// The pipe is one JSON object per line. Started as `script-host.js javascript|python`, the host loads its engine and
// says {"t":"ready"}. It then takes one script, runs it, says {"t":"end", ...} and exits. It exits when its stdin ends:
// the parent went.
//
//   JavaScript: parent {"t":"js","request":<CodemodeRemoteRequest>}; host {"t":"x","k":K,"m":[<messages>]}, one per
//   exchange of serveCodemodeRemote, each answered by the parent's {"t":"r","k":K,"m":<reply>}; then host {"t":"end"}.
//   Python: parent {"t":"py","script","module","startedAt","seed","offered":[{name,description}],"limits"}, `module` the
//   name the offered tools are imported under (`tools`, or the MCP endpoint's `computers`); host
//   {"t":"out","text"} for each print, {"t":"image","images"} for each image(...), {"t":"call","id","name","args"} for
//   each call of an offered tool, answered by the parent's {"t":"answer","id","ok","value"|"message"}; then host
//   {"t":"end","ok":true,"hasValue","value"} or {"t":"end","ok":false,"python"|"message"}.
import { createInterface } from "node:readline";

import type { CodemodeRemoteExchange, CodemodeRemoteReply, CodemodeRemoteRequest } from "@earendil-works/pi-codemode";

import { argumentsOf, imagesIn, plain } from "./script-values.js";

// A stop signal sent to every process ends neither this host nor the script it holds, as it doesn't end the run's process
// (run-child.ts). Its parent ends it by SIGKILL, and so does its parent's own end.
for (const name of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(name, () => {});

type Line = Record<string, unknown>;

/** The last line's write, done once the line has left this process: a write to a pipe can finish after write() returns,
 *  and an exit before then cuts the line short (a Python script's value of megabytes, say). Writes finish in order. */
let written: Promise<void> = Promise.resolve();
const send = (line: Line) => {
  written = new Promise((resolve) => process.stdout.write(`${JSON.stringify(line)}\n`, () => resolve()));
};

// The parent's lines: replies to an exchange (by its K), answers to a Python call (by its id), and the one script.
const replies = new Map<number, (reply: CodemodeRemoteReply) => void>();
const answers = new Map<number, (answer: Line) => void>();
let script: ((line: Line) => void) | undefined;
const early: Line[] = [];
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (text) => {
  const line = JSON.parse(text) as Line;
  if (line.t === "r") {
    const k = line.k as number;
    replies.get(k)?.((line.m ?? null) as CodemodeRemoteReply);
    replies.delete(k);
  } else if (line.t === "answer") {
    const id = line.id as number;
    answers.get(id)?.(line);
    answers.delete(id);
  } else if (script) script(line);
  else early.push(line);
});
lines.on("close", () => process.exit(0));
const nextScript = (): Promise<Line> => {
  const line = early.shift();
  return line ? Promise.resolve(line) : new Promise((resolve) => (script = resolve));
};

type Codemode = typeof import("@earendil-works/pi-codemode");
type Monty = typeof import("@pydantic/monty/wasm");

async function javascript(): Promise<void> {
  const codemode: Codemode = await import("@earendil-works/pi-codemode");
  const wasm = await codemode.loadQuickJSWasm();
  // Any timezone or clock file Node reads, read now: the VM runs in UTC and a script's clock is its first run's.
  void new Date().toString();
  send({ t: "ready" });
  const line = await nextScript();
  let k = 0;
  const exchange: CodemodeRemoteExchange = (messages) =>
    new Promise((resolve) => {
      k += 1;
      replies.set(k, resolve);
      send({ t: "x", k, m: messages });
    });
  // The parent's deadline kills this process: no interrupt budget of the VM's own ends the script first.
  await codemode.serveCodemodeRemote(line.request as CodemodeRemoteRequest, exchange, { wasm, maxInterruptBudget: Number.MAX_SAFE_INTEGER });
  send({ t: "end" });
}

/** Why a script failed, as Monty words it: a Python exception with its traceback, else its summary. */
function failureOf(lib: Monty, error: unknown): string | undefined {
  if (error instanceof lib.MontyRuntimeError || error instanceof lib.MontySyntaxError) return error.display("traceback").trim();
  if (error instanceof lib.MontyError) return error.display("type-msg");
  return undefined;
}

async function python(): Promise<void> {
  const lib: Monty = await import("@pydantic/monty/wasm");
  // A pool of one, never reused: its worker thread is started here, before ready, so the script starts no thread.
  const pool = await lib.Monty.create({ minProcesses: 1, maxProcesses: 1, maxCheckoutsPerWorker: 1 });
  void new Date().toString();
  send({ t: "ready" });
  const line = await nextScript();
  const offered = line.offered as { name: string; description: string }[];
  const names = new Set(offered.map((tool) => tool.name));
  const module = line.module as string;
  const session = await pool.checkout({
    scriptName: "script.py",
    externalModules: { [module]: new lib.ExternalModule(Object.fromEntries([...names].map((name) => [name, () => undefined]))) },
    limits: line.limits as { maxMemory: number; maxFeedDurationSecs: number; maxSuspensions: number },
    osPolicy: { datetime: new Date(line.startedAt as number), randomStart: { seed: line.seed as number }, sleep: "zero" },
  });
  try {
    await session.feedRun(`import ${module}`);
    let snap = await session.feedStart(line.script as string, {
      inputs: { ALL_TOOLS: offered },
      externalLookup: { image: () => undefined },
      printCallback: (_stream, text) => send({ t: "out", text }),
    });
    const resolved = new Map<number, { callId: number; value: unknown } | { callId: number; error: Error }>();
    while (!(snap instanceof lib.MontyComplete)) {
      if (snap instanceof lib.FutureSnapshot) {
        const ids = snap.pendingCallIds.filter((id) => resolved.has(id));
        snap = await snap.resume(ids.map((id) => resolved.get(id)!));
        for (const id of ids) resolved.delete(id);
        continue;
      }
      if (snap instanceof lib.NameLookupSnapshot) {
        snap = await snap.resume();
        continue;
      }
      if (snap.isOsFunction) {
        snap = await snap.resumeAuto();
        continue;
      }
      if (snap.functionName === "image") {
        send({ t: "image", images: imagesIn(plain(snap.args[0])) });
        snap = await snap.resume(null);
        continue;
      }
      const name = snap.functionName.startsWith(`${module}.`) ? snap.functionName.slice(module.length + 1) : undefined;
      if (name === undefined || !names.has(name)) {
        snap = await snap.resumeNotFound();
        continue;
      }
      const args = argumentsOf(snap);
      if (typeof args === "string") {
        snap = await snap.resumeError(new TypeError(args));
        continue;
      }
      const callId = snap.callId;
      const answer = await new Promise<Line>((resolve) => {
        answers.set(callId, resolve);
        send({ t: "call", id: callId, name, args });
      });
      resolved.set(callId, answer.ok === true ? { callId, value: answer.value } : { callId, error: new Error(String(answer.message)) });
      snap = await snap.resumeFuture();
    }
    send({ t: "end", ok: true, hasValue: snap.output !== null, value: snap.output === null ? null : plain(snap.output) });
  } catch (error) {
    const why = failureOf(lib, error);
    send(why === undefined ? { t: "end", ok: false, message: error instanceof Error ? error.message : String(error) } : { t: "end", ok: false, python: why });
  }
}

const language = process.argv[2];
if (language === "javascript") await javascript();
else if (language === "python") await python();
else {
  process.stderr.write(`script-host: no engine named ${JSON.stringify(language)}\n`);
  process.exitCode = 2;
}
await written;
process.exit();
