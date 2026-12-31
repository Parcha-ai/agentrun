// The background tools on the computer's processes (hands.processes; the computer module's reference behaviour):
// `bash_background` starts a command in a fresh shell and answers at once with its id; `bash_output` reads its output
// in pages, from a byte offset, from the computer's own log; `bash_input` writes its stdin; `bash_signal` sends its
// process group TERM, INT or KILL (INT on a terminal is Ctrl-C to its foreground job); `bash_list` lists them. No call
// runs a script of its own on the computer, and none reads a file by path.
//
// A process's id is the run's own: the first number with no entry of its name in work/background/ and no background
// process of this computer's. Its shell's argv carries it after the shell's $0, which marks the process as a background
// one: every call reaches only those, never one bash or anything else started on the computer. The computer writes the
// first 16 MiB of its stdout and stderr to work/background/<id>/output.log, a file it makes itself and never through a
// link, runs the process until it and every process left in its group have ended, and keeps what left the group
// running. The run's end ends every one still running (endBackground: TERM, then KILL 3 s later), and a person's stop
// ends one the same way (stopBackground). With no computer the
// five tools are refused in words: a process left on the owner's machine is what that refusal prevents.
import { answerOf, type Executor, type Hands, type ProcessInfo, type Processes, type ToolAnswer } from "./hands.js";
import { BACKGROUND_DIR, BACKGROUND_INPUT_BYTES, BACKGROUND_LIST_MAX, BACKGROUND_LOG_BYTES, BACKGROUND_MAX, BACKGROUND_PAGE_BYTES, BACKGROUND_SIGNALS } from "./limits.js";

/** Every background tool's refusal with no computer (Mode 1 or Mode 2), naming the agent's computer setting and its v2
 *  view, place. */
export const NEEDS_A_COMPUTER = "Background programs need a computer: run this agent with a sandbox computer (Settings → Computers; place sandbox in the v2 API).";
/** bash's refusal on a run with no shell (ShellPlace "none": no computer mounts the run's folder, and it is a folder of
 *  the server's own machine), naming the setting that gives one. A command never runs on the server itself. */
export const NO_SHELL = "bash is not available in this run: it has no computer to run commands in, and commands never run on the server itself. Run this agent with a sandbox computer (Settings → Computers; place sandbox in the v2 API).";
/** The terminal a `tty: true` process runs on. */
const TTY_SIZE = Object.freeze({ cols: 80, rows: 24 });
/** How long `bash_signal` waits for the process to end before it answers. */
const SIGNAL_WAIT_MS = 2_000;
/** How long the run's end waits after TERM before KILL, and after KILL. */
const END_GRACE_MS = 3_000;
/** A person's stop of one command, refused in words. NO_SUCH_COMMAND is said of every id the run has no command under,
 *  whatever it looks like. */
export const NO_SUCH_COMMAND = "agentrun: this run has no such background command";
const COMMAND_ENDED = "agentrun: that background command had ended already";
const NOT_STOPPED = "agentrun: the run's computer did not stop the command, or did not answer: it may still run";
/** How an end the person's stop made is told, in place of its signal. */
const STOPPED_BY_PERSON = "stopped by the person at the terminal";
/** The shell's script: stderr into stdout (one stream, in order), then the command. $1 is the id, $2 the command. */
const SCRIPT = 'exec 2>&1; eval "$2"';
/** $0 of a background process's shell: what tells one from any other process on the computer. */
const MARKER = "agentrun-background";
/** Each signal's number, for an exit code past 128, and back. */
const SIGNAL_NAMES: Readonly<Record<number, string>> = { 1: "HUP", 2: "INT", 3: "QUIT", 6: "ABRT", 9: "KILL", 13: "PIPE", 14: "ALRM", 15: "TERM" };
const SIGNAL_NUMBERS: Readonly<Record<string, number>> = Object.fromEntries(Object.entries(SIGNAL_NAMES).map(([n, name]) => [name, Number(n)]));

const MIB = BACKGROUND_LOG_BYTES / (1024 * 1024);
/** Said of a log that holds no more than its cap: what it ends with is not the command's last output. */
export const LOG_CAPPED = `Its log reached the ${MIB} MiB cap, so later output was dropped.`;
const n = (value: number) => value.toLocaleString("en-US");
const codeOf = (error: unknown): string | undefined => (error as { code?: unknown } | null)?.code as string | undefined;
const wordsOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

type Running = { id: string; command: string; startedAt: number };

/** What the tools have shown of each computer's processes: `armed` while a start says one may still run (the runner looks
 *  only then), `revision` changes on a start or loss so an older look cannot undo either, `quiet` since when none
 *  runs and an end only waits to be told, `read` the keys whose end a tool's answer told the model (for this process's
 *  looks: the answer's `endsRead` says the same to the run's record),
 *  `stopped` the keys a person's stop sent its signal to while they ran,
 *  `unsaid` the lost ones no tool's answer has named (backgroundLossSaid),
 *  `listeners` who looks, each with whether the run now stays open to tell an end. */
const watched = new WeakMap<Processes, { armed: boolean; revision: number; quiet?: number; read: Set<string>; stopped: Set<string>; unsaid: Pick<BackgroundEnd, "id" | "key">[]; alive: Running[]; lost: BackgroundEnd[]; listeners: Map<() => void, () => string | undefined> }>();
const watchOf = (processes: Processes) => watched.get(processes) ?? watched.set(processes, { armed: false, revision: 0, read: new Set(), stopped: new Set(), unsaid: [], alive: [], lost: [], listeners: new Map() }).get(processes)!;
/** A start or a signal through the tools: whoever watches the run's processes looks now, not at its next turn of the clock. */
const changed = (processes: Processes) => watchOf(processes).listeners.forEach((_, listen) => listen());

/** An answer says these processes ended: their keys, kept as read. One a person stopped stays the look's to report, once
 *  (lookBackground), since the run records it there. */
function noteRead(processes: Processes, ended: readonly ProcessInfo[]): string[] {
  const watch = watchOf(processes);
  const keys = ended.map(keyOf);
  for (const info of ended) if (!stoppedByPerson(watch.stopped, info)) watch.read.add(keyOf(info));
  if (ended.length) watch.alive = watch.alive.filter(({ id }) => !ended.some((info) => idIn(info) === id));
  return keys;
}

type State = { state: "running" } | { state: "exited"; exit_code: number | null; signal?: string; stopped_by?: "person" };

/** A process's state as the computer reports its end; an exit code past 128 is said as the signal it stands for. */
function stateOf(info: ProcessInfo): State {
  if (info.running) return { state: "running" };
  const signal = info.signal ?? (info.exitCode !== null && info.exitCode > 128 ? SIGNAL_NAMES[info.exitCode - 128] : undefined);
  const code = info.exitCode ?? (signal !== undefined && SIGNAL_NUMBERS[signal] !== undefined ? 128 + SIGNAL_NUMBERS[signal]! : null);
  return { state: "exited", exit_code: code, ...(signal ? { signal } : {}) };
}

/** A process's state as the tools answer it: an end a person's stop made says so. */
const stateIn = (processes: Processes, info: ProcessInfo): State => {
  const state = stateOf(info);
  return state.state === "exited" && stoppedByPerson(watchOf(processes).stopped, info) ? { ...state, stopped_by: "person" } : state;
};

/** A state in words: `is running`, `exited with code 0`, `ended by signal TERM (exit code 143)`. */
function stateWords(state: State): string {
  if (state.state === "running") return "is running";
  if (state.stopped_by) return `was ${STOPPED_BY_PERSON}`;
  if (state.signal) return `ended by signal ${state.signal}${state.exit_code !== null ? ` (exit code ${state.exit_code})` : ""}`;
  return `exited with code ${state.exit_code}`;
}

/** The computer's `note` as a line of its own, after a tool's words. */
const after = (note: string | undefined): string => (note === undefined ? "" : `\n\n[${note}]`);

const noSuch = (id: string) => new Error(`there is no background process ${id} in this run: bash_list shows them`);
/** A refusal of the computer's that no word of a call's explains. */
const unanswered = (error: unknown) => new Error(`the run's box did not answer: ${wordsOf(error)}`);
/** `path` of the run's own files as the model finds it: under work/, or by its absolute path (Hands.filesAt). */
const placed = (hands: Hands, path: string): string => `${hands.filesAt ?? "work"}/${path}`;
const linkDir = (hands: Hands) => new Error(`${placed(hands, BACKGROUND_DIR)} is a link, so no background process starts: remove it, and its logs go in a directory of their own again`);

/** A process's id as a call gives it: digits only, so no call names a path. */
function idOf(value: unknown): string {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^[1-9][0-9]{0,8}$/.test(id)) throw new Error(`${JSON.stringify(value)} is no background process id: an id is the number bash_background answered, such as "1" (bash_list shows them)`);
  return id;
}

const intArg = (value: unknown, name: string, min: number, max: number, fallback: number): number => {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error(`${name} is a whole number from ${n(min)} to ${n(max)}`);
  return value;
};

/** The trust rule: a background process's shell has the marker as $0 (argv[3]) and a numeric id as $1 (argv[4]). */
const isBackground = (info: ProcessInfo) => info.argv[3] === MARKER && /^[1-9][0-9]*$/.test(info.argv[4] ?? "");
const idIn = (info: ProcessInfo) => info.argv[4]!;
const commandOf = (info: ProcessInfo) => info.argv[5] ?? "";
const logOf = (id: string) => `${BACKGROUND_DIR}/${id}/output.log`;

/** Every background process of the computer, in start order. */
async function backgrounds(processes: Processes): Promise<ProcessInfo[]> {
  try {
    return (await processes.list()).filter(isBackground);
  } catch (error) {
    throw unanswered(error);
  }
}

/** Background process `id`, the newest by that id. */
async function find(processes: Processes, id: string): Promise<ProcessInfo> {
  const info = (await backgrounds(processes)).findLast((one) => idIn(one) === id);
  if (!info) throw noSuch(id);
  return info;
}

/** The bytes the log of `info` holds so far, and whether output past them was dropped; undefined when it cannot be read. */
async function logSize(processes: Processes, info: ProcessInfo): Promise<{ size: number; capped: boolean } | undefined> {
  try {
    const read = await processes.read(info.handle, { offset: 0, maxBytes: 1 });
    return { size: read.size, capped: read.capped };
  } catch {
    return undefined;
  }
}

/** `handle`'s state once it has ended, or after `ms`, whichever is first. */
async function settled(processes: Processes, handle: string, ms: number): Promise<ProcessInfo | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const info = (await processes.list()).find((one) => one.handle === handle);
    if (!info || !info.running || Date.now() >= end) return info;
    await sleep(50);
  }
}

/** The end of `bytes` that ends inside a UTF-8 character, left for the next page: how many bytes to keep (none, when the
 *  page holds only part of one character). */
function wholeChars(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? bytes.length - back : bytes.length;
  }
  return bytes.length;
}

/** The last start in flight on each computer's processes: a start waits for it, so the cap's count, the id it picks and
 *  the start are one step, and nine starts at once start eight. */
const starting = new WeakMap<Processes, Promise<unknown>>();
function inTurn<T>(processes: Processes, step: () => Promise<T>): Promise<T> {
  const turn = (starting.get(processes) ?? Promise.resolve()).then(step, step);
  starting.set(processes, turn.catch(() => undefined));
  return turn;
}

/** The numbers taken in the run's work/background/ (any entry named by digits), or a link refusal when the folder is a
 *  link. */
async function takenIn(hands: Hands): Promise<Set<string>> {
  const taken = new Set<string>();
  const stat = await hands.stat(BACKGROUND_DIR).catch((error: unknown) => Promise.reject(unanswered(error)));
  if (stat === undefined) return taken;
  if (stat.kind === "link") throw linkDir(hands);
  if (stat.kind !== "dir") return taken;
  for (const entry of await hands.list(BACKGROUND_DIR).catch((error: unknown) => Promise.reject(unanswered(error)))) {
    if (/^[1-9][0-9]*$/.test(entry.name)) taken.add(entry.name);
  }
  return taken;
}

/** The shell `argv` starts, bash first, sh where the computer has no bash. */
async function startShell(processes: Processes, args: readonly string[], spec: Omit<Parameters<Processes["start"]>[0], "argv">): Promise<{ handle: string; pid: number; note?: string }> {
  try {
    return await processes.start({ ...spec, argv: ["bash", "-c", SCRIPT, MARKER, ...args] });
  } catch (error) {
    if (codeOf(error) !== "not_found") throw error;
    return processes.start({ ...spec, argv: ["sh", "-c", SCRIPT, MARKER, ...args] });
  }
}

const bashBackground = async (processes: Processes, args: unknown, hands: Hands, signal?: AbortSignal): Promise<ToolAnswer> => {
  const given = args as { command?: unknown; tty?: unknown };
  const command = typeof given.command === "string" ? given.command : "";
  const tty = given.tty === true;
  if (!command.trim()) throw new Error("command is the shell command to start");
  const { id, pid, note } = await inTurn(processes, async () => {
    // A call cancelled while it waited its turn starts nothing.
    signal?.throwIfAborted();
    const listed = await backgrounds(processes);
    const running = listed.filter((info) => info.running).length;
    if (running >= BACKGROUND_MAX) throw new Error(`${running} background processes already run in this run's box, the most at once (${BACKGROUND_MAX}): end one with bash_signal (bash_list shows them), or wait for one to exit, then start this again.`);
    const taken = await takenIn(hands);
    for (const info of listed) taken.add(idIn(info));
    let next = 1;
    signal?.throwIfAborted();
    while (taken.has(String(next))) next++;
    try {
      const shell = await startShell(processes, [String(next), command], { cwd: ".", log: logOf(String(next)), waitGroup: true, orphans: "keep", ...(tty ? { pty: { ...TTY_SIZE } } : { stdin: true as const }) });
      return { id: String(next), pid: shell.pid, note: shell.note };
    } catch (error) {
      if (codeOf(error) === "denied" && / is a link/.test(wordsOf(error))) throw linkDir(hands);
      throw new Error(`the run's box did not start the process: ${wordsOf(error)}`);
    }
  });
  const log = logOf(id);
  const watch = watchOf(processes);
  watch.armed = true;
  watch.revision++;
  watch.alive.push({ id, command, startedAt: Date.now() });
  watch.quiet = undefined; // one runs now, whatever an older end still waits for
  changed(processes);
  const told = [...watch.listeners.values()].map((tells) => tells()).find((words) => words) ?? "";
  return { text: `Started background process ${id} (process group ${pid})${tty ? " on a terminal" : ""}.${told} Its output goes to ${hands.filesAt === undefined ? `${log} in work/` : placed(hands, log)}: read it with bash_output {"id": "${id}"}, write its stdin with bash_input, end it with bash_signal. It is ended when this run ends: say so to a person who expects it to stay.${after(note)}`, details: { id, log, pid, ...(tty ? { tty } : {}) } };
};

const bashOutput = async (processes: Processes, args: unknown): Promise<ToolAnswer> => {
  const given = args as { id?: unknown; offset?: unknown; max_bytes?: unknown };
  const id = idOf(given.id);
  const at = intArg(given.offset, "offset", 0, BACKGROUND_LOG_BYTES, 0);
  const max = intArg(given.max_bytes, "max_bytes", 1, BACKGROUND_PAGE_BYTES, BACKGROUND_PAGE_BYTES);
  const info = await find(processes, id);
  const state = stateIn(processes, info);
  let size: number;
  let capped: boolean;
  let page: Uint8Array = new Uint8Array();
  let note: string | undefined;
  try {
    const read = await processes.read(info.handle, { offset: at, maxBytes: max });
    ({ size, capped, note } = read);
    page = read.data;
  } catch (error) {
    // The computer refuses a read past the log's end: its size says how far the log goes.
    const whole = codeOf(error) === "invalid" ? await logSize(processes, info) : undefined;
    if (!whole || whole.size >= at) throw unanswered(error);
    ({ size, capped } = whole);
  }
  // A character the page would split is left for the next one, unless the process has ended and nothing follows.
  const keep = state.state === "running" || at + page.length < size ? wholeChars(page) : page.length;
  // A page too small for the one character it starts with reads nothing, and says what to ask instead.
  if (keep === 0 && page.length > 0) throw new Error(`the character at byte ${at} of background process ${id}'s output is longer than max_bytes ${max}: ask again with max_bytes 4 or more`);
  const bytes = page.subarray(0, keep);
  const next = at + bytes.length;
  const more = next < size;
  const where = at >= size && bytes.length === 0
    ? `No output past byte ${n(at)} (the log has ${n(size)} bytes)${state.state === "running" ? "; call again later with the same offset for what comes next" : ""}.`
    : `Output bytes ${n(at)} to ${n(next)} of ${n(size)}${more ? `; call again with offset ${next} for the next part` : state.state === "running" ? `, all of it so far; call again with offset ${next} for what comes next` : ", the end"}.`;
  const cap = capped ? ` ${LOG_CAPPED}` : "";
  const text = new TextDecoder().decode(bytes);
  const endsRead = state.state === "running" ? [] : noteRead(processes, [info]);
  return { endsRead, text: `Background process ${id} ${stateWords(state)}. ${where}${cap}${text ? `\n\n${text}` : ""}${after(note)}`, details: { id, ...state, offset: at, next_offset: next, size, ...(capped ? { capped } : {}) } };
};

/** Each terminal process's state of its line: whether input written so far ends in a partial line. */
const unterminated = new WeakMap<Processes, Map<string, boolean>>();
function partialLines(processes: Processes): Map<string, boolean> {
  let lines = unterminated.get(processes);
  if (!lines) unterminated.set(processes, (lines = new Map()));
  return lines;
}

/** A call that finds its command ended: refused, but for one a person stopped, where it answers so. An error carries no
 *  `endsRead`, and the runner would say the stop again. */
const tooLate = (processes: Processes, id: string, info: ProcessInfo, so: string): ToolAnswer => {
  const state = stateIn(processes, info);
  const words = `background process ${id} ${stateWords(state)}, so ${so}`;
  if (state.state !== "exited" || !state.stopped_by) throw new Error(words);
  return { endsRead: noteRead(processes, [info]), text: `B${words.slice(1)}.`, details: { id, ...state } };
};

const bashInput = async (processes: Processes, args: unknown): Promise<ToolAnswer> => {
  const given = args as { id?: unknown; text?: unknown; close?: unknown };
  const id = idOf(given.id);
  const text = typeof given.text === "string" ? given.text : "";
  const bytes = Buffer.byteLength(text);
  if (bytes > BACKGROUND_INPUT_BYTES) throw new Error(`text is at most ${BACKGROUND_INPUT_BYTES / 1024} KiB a call; send it in parts`);
  const close = given.close === true;
  if (!text && !close) throw new Error("text is what to write: give some, or close: true to close stdin");
  const info = await find(processes, id);
  if (!info.running) return tooLate(processes, id, info, "it takes no input");
  // Ctrl-D at a line's start is the end of input; after a partial line (this call's text, or an earlier call's left
  // unterminated), the first one sends the line on and the second ends the input.
  const lines = partialLines(processes);
  const partial = text !== "" ? !text.endsWith("\n") : lines.get(info.handle) === true;
  const eof = close && info.pty ? (partial ? "\x04\x04" : "\x04") : "";
  const data = new Uint8Array(Buffer.from(text + eof));
  let note: string | undefined;
  try {
    const wrote = await processes.write(info.handle, { ...(data.length > 0 ? { data } : {}), ...(close && !info.pty ? { close: true as const } : {}) });
    note = wrote?.note;
  } catch (error) {
    if (/stdin is closed/.test(wordsOf(error))) throw new Error(`background process ${id}'s stdin is closed: an earlier bash_input closed it`);
    throw new Error(`process ${id} did not take its input: ${wordsOf(error)} (a process that does not read its stdin fills its pipe at 64 KiB)`);
  }
  if (info.pty) lines.set(info.handle, !close && partial);
  return { text: `Wrote ${n(bytes)} bytes to background process ${id}'s stdin${close ? ", then closed it" : ""}. Read what it answers with bash_output.${after(note)}`, details: { id, bytes, ...(close ? { closed: true } : {}) } };
};

const bashSignal = async (processes: Processes, args: unknown): Promise<ToolAnswer> => {
  const given = args as { id?: unknown; signal?: unknown };
  const id = idOf(given.id);
  const signal = typeof given.signal === "string" ? given.signal.trim().toUpperCase().replace(/^SIG/, "") : "";
  if (!(BACKGROUND_SIGNALS as readonly string[]).includes(signal)) throw new Error(`signal is one of ${BACKGROUND_SIGNALS.join(", ")}`);
  const info = await find(processes, id);
  if (!info.running) return tooLate(processes, id, info, "no signal was sent");
  let note: string | undefined;
  try {
    ({ note } = await processes.signal(info.handle, signal as (typeof BACKGROUND_SIGNALS)[number]));
  } catch (error) {
    throw new Error(`${signal} was not sent to background process ${id}: ${wordsOf(error)}`);
  }
  const after = await settled(processes, info.handle, SIGNAL_WAIT_MS).catch((error: unknown) => Promise.reject(unanswered(error)));
  const state = after ? stateOf(after) : ({ state: "running" } as State);
  const endsRead = state.state === "running" ? [] : noteRead(processes, [info]);
  changed(processes);
  return { endsRead, text: `Sent ${signal} to background process ${id}${note ? ` (${note})` : ""}: it ${stateWords(state)}.${state.state === "running" ? " Send KILL to end it at once." : ""}`, details: { id, signal, ...state } };
};

const bashList = async (processes: Processes): Promise<ToolAnswer> => {
  const all = [...(await backgrounds(processes))].sort((a, b) => Number(idIn(b)) - Number(idIn(a)));
  const shown = [...all.filter((info) => info.running), ...all.filter((info) => !info.running)].slice(0, BACKGROUND_LIST_MAX);
  if (shown.length === 0) return { text: "No background processes in this run's box: bash_background starts one.", details: { processes: [] } };
  const endsRead = noteRead(processes, shown.filter((info) => !info.running));
  const sizes = await Promise.all(shown.map((info) => logSize(processes, info)));
  const listed = shown.map((info, i) => ({
    id: idIn(info),
    ...stateIn(processes, info),
    size: sizes[i]?.size ?? 0,
    started: new Date(info.startedAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
    ...(info.pty ? { tty: true } : {}),
    command: commandOf(info),
  }));
  const running = all.filter((info) => info.running).length;
  const lines = listed.map((p) => `${p.id}: ${stateWords(p)}; ${n(p.size)} bytes of output; started ${p.started}; ${JSON.stringify(p.command.replace(/\s+/g, " ").slice(0, 120))}${p.tty ? " (tty)" : ""}`);
  const left = all.length - shown.length;
  return { endsRead, text: `${running} of at most ${BACKGROUND_MAX} running.\n${lines.join("\n")}${left > 0 ? `\n(and ${left} older ones that ended)` : ""}`, details: { running, processes: listed } };
};

/** A background tool's run: refused in words where the run has no computer's processes. */
const onProcesses = (name: string, run: (processes: Processes, args: unknown, hands: Hands, signal?: AbortSignal) => Promise<ToolAnswer>): Executor => (args, call) => answerOf(call, async () => {
  call.signal?.throwIfAborted();
  const processes = call.hands.processes;
  if (!processes) throw new Error(NEEDS_A_COMPUTER);
  return run(processes, args, call.hands, call.signal);
});

/** The background tools' executors, by name. */
export const BACKGROUND_EXECUTORS: Readonly<Record<string, Executor>> = {
  bash_background: onProcesses("bash_background", bashBackground),
  bash_output: onProcesses("bash_output", bashOutput),
  bash_input: onProcesses("bash_input", bashInput),
  bash_signal: onProcesses("bash_signal", bashSignal),
  bash_list: onProcesses("bash_list", (processes) => bashList(processes)),
};

/** TERM to each of `running`, KILL to each one still running 3 s later: each as it was last seen, undefined where the
 *  computer did not say. */
async function terminate(processes: Processes, running: readonly ProcessInfo[]): Promise<(ProcessInfo | undefined)[]> {
  const gone = (info: ProcessInfo) => settled(processes, info.handle, END_GRACE_MS).catch(() => undefined);
  for (const info of running) await processes.signal(info.handle, "TERM").catch(() => undefined);
  const after = await Promise.all(running.map(gone));
  const left = running.filter((_, i) => after[i] === undefined || after[i]!.running);
  for (const info of left) await processes.signal(info.handle, "KILL").catch(() => undefined);
  const killed = await Promise.all(left.map(gone));
  return running.map((info, i) => (left.includes(info) ? killed[left.indexOf(info)] : after[i]));
}

/** The run's end: TERM to every background process still running, KILL to each one still running 3 s later. How many it
 *  ended; with no computer's processes, none. Call it before the computer is released. `ended`: each one it ends is added
 *  as its end is asked, so a caller that asks twice counts one once. */
export async function endBackground(hands: Hands, ended?: Set<string>): Promise<number> {
  const processes = hands.processes;
  if (!processes) return 0;
  const running = (await backgrounds(processes)).filter((info) => info.running);
  for (const info of running) ended?.add(keyOf(info));
  await terminate(processes, running);
  return running.length;
}

/** Whether `info` ended by a signal a person's stop sent it: one that ran when they asked, and ended by TERM or KILL. */
const stoppedByPerson = (stopped: ReadonlySet<string>, info: ProcessInfo): boolean => {
  const state = stateOf(info);
  return stopped.has(keyOf(info)) && state.state === "exited" && (state.signal === "TERM" || state.signal === "KILL");
};

/** A person's stop of the run's background command `id` (the run's number for it, never a process's): that one is ended
 *  as the run's end ends each. Resolves once the signal ended it; else rejects in words for the person, among them that it
 *  had ended by itself. The next look tells the model how it ended. */
export async function stopBackground(hands: Hands, id: string): Promise<void> {
  const processes = hands.processes;
  if (!processes) throw new Error(NO_SUCH_COMMAND);
  const listed = await backgrounds(processes).catch(() => Promise.reject(new Error(NOT_STOPPED)));
  const info = listed.findLast((one) => idIn(one) === id);
  if (!info) throw new Error(NO_SUCH_COMMAND);
  if (!info.running) throw new Error(COMMAND_ENDED);
  const { stopped } = watchOf(processes);
  // Marked before the signal: a look that finds it ended by the signal says who stopped it, however soon it looks.
  stopped.add(keyOf(info));
  const [after] = await terminate(processes, [info]);
  // Still running: a later end is not this stop's.
  if (after?.running) stopped.delete(keyOf(info));
  changed(processes);
  if (!after || after.running) throw new Error(NOT_STOPPED);
  if (!stoppedByPerson(stopped, after)) throw new Error(COMMAND_ENDED);
}

/** How long an end that waits to be told is a reason to hold the run: one that cannot be told (a run at its cap) is none. */
const UNTOLD_HOLD_MS = 30_000;

/** Whether the run has a reason to hold for its background processes, as the last look left it: one runs (or a start is not
 *  looked at yet), or an end waits to be told, for UNTOLD_HOLD_MS at most. Costs no look; false before any start. */
export function backgroundWatched(hands: Hands, now = Date.now()): boolean {
  const watch = hands.processes && watched.get(hands.processes);
  return watch?.armed === true && (watch.quiet === undefined || now - watch.quiet < UNTOLD_HOLD_MS);
}

/** The commands lost with their computer that no tool's answer has named yet, as a line for the answer that goes to the
 *  model next, with their keys (HostTool's `endsRead`): read in its turn, the loss asks no turn after it. `unread`: whether
 *  the model has yet to be sent the loss `key` names (a look may have taken it for the next turn already). Each is handed
 *  out once; one the model did not read after all (its turn failed, or its answer was cut) is told as any end is. No command
 *  in it: the model knows the process by its number. */
export function backgroundLossSaid(hands: Hands, unread: (key: string) => boolean): { readonly text: string; readonly keys: readonly string[] } | undefined {
  const watch = hands.processes && watched.get(hands.processes);
  const lost = watch?.unsaid.splice(0).filter(({ key }) => unread(key)) ?? [];
  if (!lost.length) return undefined;
  return {
    text: after(`Started before the computer was lost, and ended with it: background process ${lost.map(({ id }) => id).join(", ")}. Output outside the run's folder is gone. A process started since may have the same number.`),
    keys: lost.map(({ key }) => key),
  };
}

/** The background processes the last look found running (id and command, as given): the one answer to "which are alive",
 *  kept by the look, never listed again for it. */
export function backgroundAlive(hands: Hands): readonly { readonly id: string; readonly command: string }[] {
  return hands.processes ? watched.get(hands.processes)?.alive.map(({ id, command }) => ({ id, command })) ?? [] : [];
}

/** `listen` is called when a tool starts or signals a background process; returns the unsubscribe. The words
 *  `tells` gives are in a start's answer, that the end is told: only for a run that stays open for it, whatever its harness. */
export function onBackgroundChange(hands: Hands, listen: () => void, tells: () => string | undefined): () => void {
  if (!hands.processes) return () => undefined;
  const { listeners } = watchOf(hands.processes);
  listeners.set(listen, tells);
  return () => void listeners.delete(listen);
}

/** The run's record shows a background start, so a look is due once (a runner that took the run over): what a start in this
 *  runner's own tool call does by itself. `stopped`: the keys the record says a person stopped. */
export function armBackground(hands: Hands, stopped: Iterable<string> = []): void {
  if (!hands.processes) return;
  const watch = watchOf(hands.processes);
  watch.armed = true;
  for (const key of stopped) watch.stopped.add(key);
}

/** A background process that ended, as the box has it: its reader cuts secrets out before it shortens anything. `key` names
 *  it among all the run's: a box that lost the run's files gives its ids again. `tail` is the log's end, `before` what
 *  was read of the log ahead of it (`ahead`), so a secret that begins there is found whole. No `tail`: the box did not give
 *  the log, which is no empty one. `stopped`: a person's stop ended it. */
export type BackgroundEnd = { readonly lost?: true; readonly stopped?: true; readonly key: string; readonly id: string; readonly command: string; readonly how: string; readonly ranMs: number; readonly before: string; readonly tail: string | undefined; readonly capped?: true; readonly log: string };
const keyOf = (info: ProcessInfo) => `${idIn(info)}@${info.startedAt}`;
/** The key of a command that stopped with its computer, from its start as the record or the last look has it. */
export const lostKey = ({ id, startedAt }: Pick<Running, "id" | "startedAt">): string => `${id}@lost-${startedAt}`;
/** Whether a key is that of a command that stopped with its computer. */
export const isLostKey = (key: string): boolean => key.includes("@lost-");
/** A confirmed loss ends the last look's commands and any started since. On a replacement claim the
 *  journal supplies the starts instead. Keep the ends until the same look that tells exits sees them told. */
export function backgroundLost(hands: Hands, recorded?: readonly Running[]): void {
  if (!hands.processes) return;
  const watch = watchOf(hands.processes);
  const now = Date.now();
  for (const { id, command, startedAt } of recorded ?? watch.alive) {
    const key = lostKey({ id, startedAt });
    watch.lost.push({ lost: true, key, id, command, how: "its computer was lost",
      ranMs: Math.max(0, now - startedAt), before: "", tail: undefined, log: logOf(id) });
    watch.unsaid.push({ id, key });
  }
  watch.revision++; // discard a list still in flight on the old computer
  watch.alive = [];
  watch.armed = watch.lost.length > 0;
  watch.quiet ??= now;
  changed(hands.processes);
}

/** How much of a log's end an end carries. */
const TAIL_BYTES = 2048;

/** The end of a log, from a whole character and, when it is cut, a whole line; and up to `ahead` bytes before it. */
async function tailOf(processes: Processes, info: ProcessInfo, ahead: number): Promise<Pick<BackgroundEnd, "before" | "tail" | "capped">> {
  const { size, capped } = (await logSize(processes, info)) ?? {};
  const cap = capped ? { capped } : {};
  if (size === 0) return { before: "", tail: "" };
  if (size === undefined) return { before: "", tail: undefined };
  const at = Math.max(0, size - TAIL_BYTES - ahead);
  const bytes = (await processes.read(info.handle, { offset: at, maxBytes: TAIL_BYTES + ahead }).catch(() => undefined))?.data;
  if (!bytes) return { before: "", tail: undefined, ...cap };
  const long = size > TAIL_BYTES;
  let from = long ? size - TAIL_BYTES - at : 0;
  while (long && from < bytes.length && (bytes[from]! & 0xc0) === 0x80) from++;
  const line = long ? bytes.indexOf(10, from) + 1 : 0;
  const cut = line > 0 && line < bytes.length ? line : from;
  return { before: new TextDecoder().decode(bytes.subarray(0, cut)), tail: new TextDecoder().decode(bytes.subarray(cut)), ...cap };
}

/** One look for the runner, which the model's request never pays for: the background processes that ended and whose end
 *  neither `told` (the keys the runner told already) nor a tool's answer gave the model, oldest first. A single `list`, made
 *  only while a start armed it; it disarms once nothing runs and every end was reported. Undefined when no look was made
 *  (nothing armed, or no processes), or when the computer did not answer (the next look tries again). */
export async function lookBackground(hands: Hands, told: ReadonlySet<string>, ahead = 0, now = Date.now()): Promise<readonly BackgroundEnd[] | undefined> {
  const processes = hands.processes;
  const watch = processes && watched.get(processes);
  if (!processes || !watch?.armed) return undefined;
  const { revision } = watch;
  const listed = watch.lost.length && !watch.alive.length ? [] : await backgrounds(processes).catch(() => undefined);
  watch.lost = watch.lost.filter((end) => !told.has(end.key));
  if (!listed || watch.revision !== revision) return listed || watch.lost.length ? [...watch.lost] : undefined;
  const ended = listed.filter((info) => !info.running && !told.has(keyOf(info)) && !watch.read.has(keyOf(info)));
  const running = listed.some((info) => info.running);
  watch.armed = running || ended.length > 0 || watch.lost.length > 0;
  watch.quiet = running || !watch.armed ? undefined : (watch.quiet ?? now);
  watch.alive = listed.filter((info) => info.running).map((info) => ({ id: idIn(info), command: commandOf(info), startedAt: info.startedAt }));
  const ends: BackgroundEnd[] = [...watch.lost];
  for (const info of ended) {
    const stopped = stoppedByPerson(watch.stopped, info);
    if (stopped) watch.read.add(keyOf(info));
    ends.push({ ...(stopped ? { stopped } : {}), key: keyOf(info), id: idIn(info), command: commandOf(info), how: stopped ? STOPPED_BY_PERSON : stateWords(stateOf(info)), ranMs: Math.max(0, (info.endedAt ?? now) - info.startedAt), ...(await tailOf(processes, info, ahead)), log: logOf(idIn(info)) });
  }
  return ends.sort((a, b) => Number(a.id) - Number(b.id));
}
