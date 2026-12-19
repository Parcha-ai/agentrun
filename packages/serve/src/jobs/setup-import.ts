// Session workers share one lifetime. The server constructs them and retains its own store and credentials.
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { IMPORT_ASKED, type ImportCandidate } from "../import.js";
import type { StoreCall, StoreReply } from "../import-proxy.js";
import type { ImportAnswer, ImportTask } from "../import-worker.js";
import { logLine } from "../print.js";
import { writeDurable } from "../server-fs.js";
import { loggedReads } from "../wrapped.js";

/** The starts that may begin setup's import without ending it (a worker that failed, a process that ended) before the
 *  owner's yes is dropped: an import that fails the same way each time is not taken up at every start for good. */
const IMPORT_STARTS = 3;

export function setupImport({ data, closing, launch, answerCall }: {
  data: string;
  closing(): boolean;
  launch(task: ImportTask["task"], projects?: readonly string[], year?: number, timezone?: string): Worker;
  answerCall(message: StoreCall): Promise<StoreReply>;
}) {
  const workers = new Map<Worker, { task: ImportTask["task"]; exit: Promise<unknown> }>();
  // Once the server closes, no worker starts: a setup still being answered then leaves its yes for the next start.
  const onWorker = (task: ImportTask["task"], projects?: readonly string[], year?: number, timezone?: string): Promise<ImportAnswer> =>
    closing() ? Promise.resolve({ stopped: true }) : new Promise((answered, failed) => {
      const worker = launch(task, projects, year, timezone);
      workers.set(worker, { task, exit: once(worker, "exit").catch(() => undefined) });
      let answer: ImportAnswer | undefined;
      // The import worker opens no store of its own: a message carrying `req` is one of its calls to this server's open
      // store, answered against it and posted back; anything else is its one final answer.
      worker.on("message", (message: StoreCall | ImportAnswer) => {
        if (typeof message === "object" && message !== null && "req" in message) void answerCall(message).then((reply) => worker.postMessage(reply));
        else answer = message as ImportAnswer;
      });
      worker.once("error", failed);
      worker.once("exit", (code) => {
        workers.delete(worker);
        if (answer) answered(answer);
        // A count the close ended: stopped, not failed (the next start counts again).
        else if (closing() && task !== "import") answered({ stopped: true });
        else failed(new Error(`the import's worker ended (${code}) with no answer`));
      });
    });
  // GET /v2/wrapped's reads of this machine's home (wrapped.ts), each year's on the import worker, so its parsing never holds
  // up a request; shared and kept as keptReads says. A read the close ended answers `stopped`, a failure like any other. A
  // failure is logged here, once per read: the ask that started it may have had its 503 long before.
  const readsByTimezone = new Map<string, ReturnType<typeof loggedReads>>();
  const readWrapped = (year: number, timezone: string, refresh = false) => {
    let read = readsByTimezone.get(timezone);
    if (!read) {
      read = loggedReads(
        (one) => onWorker("wrapped", undefined, one, timezone).then((answer) => ("wrapped" in answer ? answer : Promise.reject(new Error("the server stopped before this machine's session history was read")))),
        (one, error) => void (closing() || process.stderr.write(`agentrun-serve: the read of this machine's session history for ${one} in ${timezone} failed: ${error.message}\n`)),
        () => Number(new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric" }).format(Date.now())),
      );
      readsByTimezone.set(timezone, read);
    }
    return read(year, refresh);
  };
  // The count of what setup would import: started once (at start, or by the page's first read), read as it stands. One
  // stopped (by close, or by setup) starts again on the next read; one that failed stays failed.
  let count: { state: "counting" } | { state: "counted"; projects: number; sessions: number; candidates: ImportCandidate[] } | { state: "failed" } | undefined;
  const countSessions = () => {
    if (count) return;
    count = { state: "counting" };
    onWorker("plan").then(
      (answer) => void (count = "sessions" in answer ? { state: "counted", projects: answer.projects, sessions: answer.sessions, candidates: answer.candidates } : undefined),
      (error: unknown) => {
        count = { state: "failed" };
        process.stderr.write(`agentrun-serve: the count of this machine's sessions failed: ${(error as Error).message}\n`);
      },
    );
  };
  const stopCount = () => { for (const [worker, { task }] of workers) if (task === "plan") worker.postMessage("stop"); };
  // The owner's yes, kept until the import ends: a server stopped (or killed) mid-import goes on with it at its next start.
  // With it: the projects chosen (none named: every project), what earlier starts took, and how many starts began the
  // import and neither ended it nor were stopped (`starts`).
  const importAsked = join(data, IMPORT_ASKED);
  type Asked = { projects?: string[]; agents: string[]; runs: number; starts: number };
  /** The yes as kept, or undefined when it cannot be read as one (a file that will not open, text that is no JSON
   *  object, `projects` that is no list of ids): never taken for "every project", which only an empty file or one that
   *  names no projects means. */
  const askedOf = async (): Promise<Asked | undefined> => {
    const text = await readFile(importAsked, "utf8").catch(() => undefined);
    if (text === undefined) return undefined;
    // The yes as an earlier version's setup wrote it is empty: every project, and no earlier start took anything.
    if (!text.trim()) return { agents: [], runs: 0, starts: 0 };
    let kept: { projects?: unknown; agents?: unknown; runs?: unknown; starts?: unknown };
    try { kept = JSON.parse(text); } catch { return undefined; }
    if (typeof kept !== "object" || kept === null || Array.isArray(kept)) return undefined;
    const ids = (value: unknown) => (Array.isArray(value) && value.every((id) => typeof id === "string") ? (value as string[]) : undefined);
    const projects = ids(kept.projects);
    if (kept.projects !== undefined && !projects) return undefined;
    return { ...(projects ? { projects } : {}), agents: ids(kept.agents) ?? [], runs: typeof kept.runs === "number" ? kept.runs : 0, starts: typeof kept.starts === "number" ? kept.starts : 0 };
  };
  let importing: Promise<void> | undefined;
  /** The import at setup as the owner's console reads it: running, done with what it took, stopped (the next start
   *  goes on with it), or failed (IMPORT_STARTS starts did not end it: given up, never tried again on its own). */
  let importState: { state: "running" } | { state: "done"; agents: number; runs: number; skipped: number } | { state: "stopped" } | { state: "failed" } | undefined;
  /** Never rejects: whatever stops it (the store held past its wait, a file) is said on stderr, and the server goes on. */
  const importAtSetup = () =>
    (importing ??= (async () => {
      importState = { state: "running" };
      // An import that fails, or ends the process, the same way at every start would be taken up at every start for good:
      // after IMPORT_STARTS such starts the yes is dropped, and said.
      const giveUp = async (why: string) => {
        await rm(importAsked, { force: true }).catch(() => undefined);
        importState = { state: "failed" };
        process.stderr.write(`agentrun-serve: the import at setup was given up (${why}): run the import command where the sessions are to try again\n`);
      };
      let asked: Asked | undefined;
      try {
        asked = await askedOf();
        // A choice that cannot be read is never widened to every project: nothing is imported.
        if (!asked) return await giveUp("the record of which projects to import could not be read");
        if (asked.starts >= IMPORT_STARTS) return await giveUp(`${IMPORT_STARTS} starts did not end it: the server ended during each`);
        // This start counted before its worker runs, so one the process does not outlive is counted too.
        await writeDurable(importAsked, JSON.stringify({ ...asked, starts: asked.starts + 1 }));
        const answer = await onWorker("import", asked.projects);
        // Stopped by the server's close, before it took anything or between two sessions: not a start that failed.
        if (!("took" in answer)) {
          await writeDurable(importAsked, JSON.stringify(asked));
          return void (importState = { state: "stopped" });
        }
        // The whole import, every start's part of it: what earlier starts took is kept with the owner's yes.
        const agents = [...new Set([...asked.agents, ...answer.took.agents])];
        const runs = asked.runs + answer.took.runs;
        if (answer.stopped) {
          await writeDurable(importAsked, JSON.stringify({ ...asked, agents, runs }));
          return void (importState = { state: "stopped" });
        }
        await rm(importAsked, { force: true });
        const took = { agents: agents.length, runs, skipped: answer.took.skipped };
        importState = { state: "done", ...took };
        process.stdout.write(`${logLine("import", took)}\n`);
      } catch (error) {
        // A worker the close ended is no failed start; another failure is, and the last one allowed gives the import up.
        if (closing()) {
          importState = { state: "stopped" };
          if (asked) await writeDurable(importAsked, JSON.stringify(asked)).catch(() => undefined);
        } else if (asked && asked.starts + 1 >= IMPORT_STARTS) await giveUp(`${IMPORT_STARTS} starts did not end it: ${(error as Error).message}`);
        else {
          importState = { state: "stopped" };
          process.stderr.write(`agentrun-serve: the import at setup stopped (the next start goes on with it): ${(error as Error).message}\n`);
        }
      }
    })());

  return {
    readWrapped,
    countSessions,
    get count() { return count; },
    stopCount,
    choice: (chosen?: string[]) => ({
      keep: () => writeDurable(importAsked, chosen ? JSON.stringify({ projects: chosen }) : ""),
      drop: () => rm(importAsked, { force: true }),
    }),
    hasReceipt: () => existsSync(importAsked),
    importAtSetup,
    get state() { return importState; },
    // Cancel now. The server waits for the exits before reading the current import promise.
    stopWorkers() {
      // A count and a Wrapped read write nothing: ended outright. An import stops between two files and keeps what it wrote.
      for (const [worker, { task }] of workers) {
        if (task === "import") worker.postMessage("stop");
        else void worker.terminate();
      }
      return [...workers.values()].map((w) => w.exit);
    },
    get importing() { return importing; },
  };
}
