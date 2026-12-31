import { callsWords, callWords, stepOf, type ComputerStepRow } from "./computer.js";
import { cut, firstLine, json, list, obj, scrubUrls, str, where, type Obj } from "./util.js";

/** A tool result as a label sees it: its text blocks joined, its `details`, its error flag. */
export type ToolResultView = { text: string; details: unknown; isError: boolean };
export type LabelFn = (args: Obj, result?: ToolResultView) => string | undefined;
/** How calls of one tool fold into one line; `subject` names one call from its input and output previews. */
export type FoldSpec = {
  many: (count: number) => string;
  subject?: (input: string | null, output: string | null) => string | undefined;
  /** The input preview is the call's file path: a host's `path` option names it, as the call's own row does. */
  path?: boolean;
};

/** Extra fields a host reads from a successful call's whole, redacted JSON answer. */
export type ResultFields = {
  wake?: { why: string; at: string | null; pull_request?: { repository: string; number: number } };
};
type ReadFields = (answer: Obj) => ResultFields | undefined;
const readers = new Map<string, ReadFields>();

export function registerResultFields(tool: string, read: ReadFields): void {
  readers.set(tool, read);
}

export function resultFieldsOf(tool: string, text: string): ResultFields | undefined {
  const read = readers.get(tool);
  const answer = read && json(text);
  return answer && read?.(answer);
}

const labels = new Map<string, LabelFn>();
const folds = new Map<string, FoldSpec>();
const names = new Map<string, string>();
const atWork = new Map<string, LabelFn>();
const saying = new Map<string, (result: ToolResultView) => boolean>();

/** Registers the label of one tool, in the past tense, and with `name` what the tool is called where calls are counted
 *  (a run's analytics). `saysFailure`: the label of a call that errored says so itself ("Could not take a screenshot"),
 *  so its row adds only why; `true` for every error, or a test of the errored result for the errors whose label says so.
 *  `running`: what the call's row says until its result is in, for a tool that can take minutes. A host adds its own
 *  tools here. */
export function registerLabel(tool: string, label: LabelFn, fold?: FoldSpec, { name, saysFailure, running }: { name?: string; saysFailure?: true | ((result: ToolResultView) => boolean); running?: LabelFn } = {}): void {
  labels.set(tool, label);
  if (fold) folds.set(tool, fold);
  if (name) names.set(tool, name);
  if (running) atWork.set(tool, running);
  else atWork.delete(tool);
  if (saysFailure) saying.set(tool, saysFailure === true ? () => true : saysFailure);
}

/** Whether `tool`'s label says that its errored call `result` failed (registerLabel's saysFailure). `result` is the one
 *  the label was given, so the two read the same text. */
export const saysFailure = (tool: string, result: ToolResultView): boolean => saying.get(tool)?.(result) === true;

/** A remote MCP server's tool, read `<server> · <tool>`: by its catalog name, `mcp:<server>/<tool>`, or by the name the
 *  harnesses call it, `mcp__<server>__<tool>` (a server's name has no `_`; `hands` is a harness's own tools'). A tool whose
 *  `mcp__<server>__<tool>` is too long is called by a hashed name (the server's catalog.ts wireName), which reads as no
 *  tool of its own: its rows are labelled by its catalog name (TimelineOptions.catalog). */
const MCP_TOOL = /^mcp__([a-z][a-z0-9-]{0,31})__([A-Za-z0-9_-]{1,64})$/;
const MCP_CATALOG = /^mcp:([a-z][a-z0-9-]{0,31})\/([A-Za-z0-9_-]{1,64})$/;
const mcpLabel = (tool: string): string | undefined => {
  const match = MCP_CATALOG.exec(tool) ?? MCP_TOOL.exec(tool);
  return match && match[1] !== "hands" ? `${match[1]} · ${match[2]}` : undefined;
};

/** What a tool is called where its calls are counted, in plain words: its registered name, else the name it was called by. */
export const nameOf = (tool: string): string => names.get(tool) ?? mcpLabel(tool) ?? tool;

/** A finished call's outcome, when its own result says more than that the call returned: a tool that answers a refusal
 *  or a failure as its result, not as an error (a fetch's `{ok: false, refused}`), reads as refused or failed. */
export type OutcomeFn = (result: { text: string; isError: boolean }) => { failed: boolean; text: string } | undefined;
const outcomes = new Map<string, OutcomeFn>();

/** Registers how one tool's result tells its outcome. A host adds its own tools here. */
export function registerOutcome(tool: string, outcome: OutcomeFn): void {
  outcomes.set(tool, outcome);
}

/** The outcome of a call that returned (not one that errored), when its tool tells one. */
export const outcomeOf = (tool: string, result: { text: string; isError: boolean }) => (result.isError ? undefined : outcomes.get(tool)?.(result));

/** Whether a finished call failed: an error, or a result its tool's outcome reads as failed (a refused fetch). The one
 *  rule a call's row and a run's tool counts both read; `outcome` is the result's own (outcomeOf), so a caller that has
 *  read it already (a row, which also shows it) reads it once: a fetch's outcome parses its whole page. */
export const failedWith = (result: { isError: boolean }, outcome: ReturnType<OutcomeFn>): boolean => result.isError || outcome?.failed === true;

/** failedWith, the outcome read here. */
export const callFailed = (tool: string, result: { text: string; isError: boolean }): boolean => failedWith(result, outcomeOf(tool, result));

const turnEnding = new Set<string>();

/** Registers a tool that ends its turn (pi's `terminate`): what the person sends after a round of such tools is their
 *  next message, never a steer into a running turn. A host adds its own tools here. */
export function registerTurnEnding(tool: string): void {
  turnEnding.add(tool);
}

/** Whether `tool` ends its turn (registerTurnEnding). */
export const endsTurn = (tool: string): boolean => turnEnding.has(tool);

/** The label of a call; `result` is given once the call has finished. Unknown tools get the default fallback. */
export function labelOf(tool: string, args: Obj, result?: ToolResultView, extra?: Record<string, LabelFn>): string {
  const own = extra && Object.hasOwn(extra, tool) ? extra[tool] : undefined;
  return (own ?? labels.get(tool))?.(args, result) ?? mcpLabel(tool) ?? `Using tool: ${tool}`;
}

/** The label of a call at work, its result not in yet (registerLabel's `running`); else its label (labelOf). */
export function runningLabelOf(tool: string, args: Obj, extra?: Record<string, LabelFn>): string {
  const own = extra !== undefined && Object.hasOwn(extra, tool);
  return (own ? undefined : atWork.get(tool)?.(args)) ?? labelOf(tool, args, undefined, extra);
}

/** One line for several calls of one tool: `Read 4 pages: a.example, b.example, +2 more`. */
export function foldLabel(tool: string, calls: readonly { input: string | null; output: string | null }[], options: { path?: (path: string) => string } = {}): string {
  const spec = folds.get(tool);
  const head = spec ? spec.many(calls.length) : `Used ${tool} ${calls.length} times`;
  // A file path is named as the host names it (`path`), as the call's own row is; the preview itself stays the call's.
  const named = (input: string | null) => (input !== null && spec?.path && options.path ? options.path(input) : input);
  const subjects = calls.flatMap((call) => spec?.subject?.(named(call.input), call.output) ?? []);
  return subjects.length ? `${head}: ${list(subjects)}` : head;
}

/** The input worth showing: the base keys first, then the browser and file ones, and last the app a computer's look or act
 *  names (never what an act types: its steps; nor a codemode script, which can hold it), then a search's objective. */
export function inputPreview(args: Obj, max: number): string | null {
  for (const key of ["description", "command", "query", "file_path", "url", "path", "code", "app", "objective"]) {
    const value = str(args[key]);
    if (value) return cut(scrubUrls(value), max);
  }
  return null;
}

/** Whether `tool` is a third-party catalog's tool, an MCP server's or monid's: by its catalog name (`mcp:<server>/<tool>`,
 *  `monid:<provider>/<endpoint>`) or by the wire name a harness calls it (serve's catalog.ts wireName: `mcp__<server>__…`,
 *  `monid__…`, a long one's hashed name keeping that head). A harness's own tools (`mcp__hands__…`) are not. */
export const isCatalogTool = (tool: string): boolean => /^(?:mcp|monid)(?::|__)/.test(tool) && !tool.startsWith("mcp__hands__");

/** Files a finished call put in the workspace. */
export function savedPaths(tool: string, args: Obj, result: ToolResultView): string[] {
  if (tool === "offload") {
    const files = obj(result.details)?.offloadSaved;
    return Array.isArray(files) ? files.filter((p): p is string => typeof p === "string" && /^offload\/[1-9]\d*\/files\//.test(p) &&
      !p.split("/").some(part => !part || part === "." || part === "..") && !/[\\\x00-\x1f]/.test(p)) : [];
  }
  if (tool === "write" || tool === "edit") {
    const file = str(args.path) ?? str(args.file_path);
    return file ? [file] : [];
  }
  if (tool === "web_save") {
    const saved = obj(json(result.text));
    return saved?.ok === true && str(saved.path) ? [str(saved.path)!] : [];
  }
  if (tool !== "browser_downloads") return [];
  const fetched = json(result.text)?.fetched;
  return Array.isArray(fetched) ? fetched.flatMap((file) => str(obj(file)?.path) ?? []) : [];
}

/** Tools that use the browser session; the first of them opens one. */
export const BROWSER_OPENERS: ReadonlySet<string> = new Set(["snapshot", "run", "screenshot", "browser_read", "browser_downloads"]);
/** Every tool of the browser (pi-browser's): the calls a browser charge with no call of its own may fold into. */
export const BROWSER_STEPS: ReadonlySet<string> = new Set([...BROWSER_OPENERS, "browser_release", "browser_relaunch", "browser_upload", "browser_request_handoff"]);

const path = (args: Obj) => str(args.path) ?? str(args.file_path);
const GOTO = /page\.goto\(\s*["'`]([^"'`]+)/;

/** A call refused before it ran, in plain words: "Refused: " and the tool's name with what it would have acted on (the
 *  path it would have read or written, the command it would have run, the page it would have fetched), never a label's
 *  past tense ("Wrote deny.md"), which says it ran. Any tool: one with none of those reads as its name alone (an MCP
 *  server's tool as its server and name, "fake · send_message", as its label reads it). A computer_op reads as its op
 *  alone ("Refused: files.write"), never its arguments, which hold what it would have written or typed; an op the
 *  computer has no call for, as the tool's name. */
export function refusedLabel(tool: string, args: Obj): string {
  if (tool === "computer_op") {
    const op = str(args.op);
    return `Refused: ${op !== undefined && Object.hasOwn(OP_METHODS, op) ? op : tool}`;
  }
  const command = str(args.command);
  const subject = path(args) ?? (str(args.url) ? where(str(args.url)!) : undefined) ?? (command ? `\`${cut(scrubUrls(firstLine(command)), 60)}\`` : undefined);
  return `Refused: ${mcpLabel(tool) ?? tool}${subject ? ` ${subject}` : ""}`;
}

registerLabel("read", (a) => `Read ${path(a) ?? "a file"}`, { many: (n) => `Read ${n} files`, subject: (input) => input ?? undefined, path: true }, { name: "Read files" });
registerLabel("write", (a) => `Wrote ${path(a) ?? "a file"}`, { many: (n) => `Wrote ${n} files`, subject: (input) => input ?? undefined, path: true }, { name: "Write files" });
registerLabel("edit", (a) => `Edited ${path(a) ?? "a file"}`, { many: (n) => `Edited ${n} files`, subject: (input) => input ?? undefined, path: true }, { name: "Edit files" });
const command = (a: Obj) => `\`${cut(scrubUrls(firstLine(str(a.command) ?? "")), 60)}\``;
registerLabel("bash", (a) => `Ran ${command(a)}`, { many: (n) => `Ran ${n} commands` }, { name: "Run commands", running: (a) => `Running ${command(a)}` });
/** A fetch that answered its page as a result with `ok: false`: refused (the public-host guard said no, `refused`) or
 *  failed (`error`, or a message). Undefined for a page it fetched. The page is the result's JSON, or its first line's
 *  when a line for the model follows it (serve's web_fetch, saying why a picked Parallel gave no page). */
const unfetched = (result: { text: string } | undefined) => {
  const page = result && obj(json(result.text) ?? json(firstLine(result.text)));
  if (page?.ok !== false) return undefined;
  const refused = str(page.refused);
  return refused !== undefined ? { refused: true, detail: refused.replace(/^refused:\s*/, "") } : { refused: false, detail: str(page.error) ?? str(page.message) ?? "no detail" };
};
const fetchLabel: LabelFn = (a, result) => `${unfetched(result) ? "Tried to fetch" : "Fetched"} ${where(str(a.url) ?? "a page")}`;
const fetchFold: FoldSpec = { many: (n) => `Fetched ${n} pages`, subject: (input) => (input ? where(input) : undefined) };
const fetchOutcome: OutcomeFn = (result) => {
  const failure = unfetched(result);
  return failure && { failed: true, text: `${failure.refused ? "refused" : "failed"}: ${failure.detail}` };
};
// web_fetch answers a page, `{ok, url, status, title, text, links, refused?, error?}`.
registerLabel("web_fetch", fetchLabel, fetchFold, { name: "Fetch web pages" });
// A media program's paid job, as its run's rows show it (serve store-reads/media-jobs.ts): its model alone, never its input.
registerLabel("media.run", (a) => `Media job on ${cut(str(a.model) ?? "a model", 120)}`, { many: (n) => `Ran ${n} media jobs` }, { name: "Run media jobs" });
registerOutcome("web_fetch", fetchOutcome);
// web_save answers `{ok: true, path, bytes, content_type, duration_s?, url}` or `{ok: false, url, path?, refused | error}` (web-save.ts):
// the path it answered, else the one asked (a bare name under media/, as it saves one), and the host it was asked for.
const savedAt = (a: Obj, result: { text: string } | undefined): string => {
  const answered = result && str(obj(json(result.text))?.path);
  const asked = str(a.path);
  return answered ?? (asked ? (asked.includes("/") ? asked : `media/${asked}`) : "a file");
};
const fromHost = (a: Obj) => {
  const host = URL.parse(str(a.url) ?? "")?.host;
  return host ? ` from ${host}` : "";
};
registerLabel("web_save", (a, result) => `${unfetched(result) ? "Tried to save" : "Saved"} ${savedAt(a, result)}${fromHost(a)}`, { many: (n) => `Saved ${n} files from the web`, subject: (input) => input ?? undefined }, { name: "Save files from the web" });
registerOutcome("web_save", fetchOutcome);
registerLabel("web_search", (a) => {
  // Its first keyword query, else its objective, else the deprecated query alone. A provider's own search can open a page
  // (`url`) or look for words on one (`url`, `pattern`) instead: that page, and the words.
  const query = (Array.isArray(a.queries) ? a.queries.map(str).find(Boolean) : undefined) ?? str(a.objective) ?? str(a.query);
  if (query) return `Searched the web for "${cut(scrubUrls(query), 60)}"`;
  const url = str(a.url);
  const pattern = str(a.pattern);
  if (url && pattern) return `Looked for "${cut(scrubUrls(pattern), 40)}" on ${where(url)}`;
  if (url) return `Opened ${where(url)}`;
  return "Searched the web";
}, { many: (n) => `Searched the web ${n} times`, subject: (input) => (input ? `"${cut(input, 40)}"` : undefined) }, { name: "Search the web" });
// web_search answers its results and a line asking for citations, or `{error}` when the search gave no answer: failed.
registerOutcome("web_search", (result) => {
  const error = str(obj(json(result.text))?.error);
  return error !== undefined ? { failed: true, text: `failed: ${error}` } : undefined;
});
registerLabel(
  "browser_read",
  (_a, result) => {
    const title = result && /^title: (.+)$/m.exec(result.text)?.[1];
    return title ? `Read the page "${cut(scrubUrls(title), 60)}"` : "Read the page";
  },
  { many: (n) => `Read ${n} pages`, subject: (_input, output) => { const url = output && /^url: (\S+)/m.exec(output)?.[1]; return url ? where(url) : undefined; } },
  { name: "Read the browser's page" },
);
registerLabel("snapshot", () => "Looked at the page structure", { many: (n) => `Looked at the page structure ${n} times` }, { name: "Look at the page structure" });
registerLabel("screenshot", () => "Took a screenshot", { many: (n) => `Took ${n} screenshots` }, { name: "Take screenshots" });
/** Whether a browser call errored as the browser's refusal before it ran: pi-browser's typed failure, `code: "refused"`
 *  with `effect: "none"` (code sent to a browser that takes only actions, an op it does not take), read by those fields,
 *  never by its words. A refusal after some of its actions ran (`effect: "partial"`, a take-over mid-batch) is not one. */
const browserRefused = (result: ToolResultView | undefined): boolean => {
  const failure = result?.isError === true ? obj(json(result.text)) : undefined;
  return str(failure?.code) === "refused" && str(failure?.effect) === "none";
};
const ACTED = "acted on the page";
/** One action of a run's batch, in plain words: where a goto went, how a scroll, wait or back moved the page, and any act
 *  on an element as the page acted on. */
const actionWords = (action: Obj | undefined): string => {
  const [url, to] = [str(action?.url), str(action?.to)];
  if (action?.op === "goto" && url) return `opened ${where(url)}`;
  if (action?.op === "scroll") return to === "down" || to === "up" ? `scrolled ${to}` : to === "top" || to === "bottom" ? `scrolled to the ${to}` : "scrolled";
  if (action?.op === "wait") return typeof action.seconds === "number" ? `waited ${action.seconds} second${action.seconds === 1 ? "" : "s"}` : "waited";
  return action?.op === "back" ? "went back a page" : ACTED;
};
/** The actions of a run's batch that it reached: a failed batch's, up to the one that failed (its failure's `completed`
 *  ran before it); and of one that stopped because an action moved to another tab, those before the rest it says were not run. */
const reached = (actions: unknown, result: ToolResultView | undefined): unknown[] => {
  const all = Array.isArray(actions) ? actions : [];
  if (!result) return all;
  if (result.isError) {
    const completed = obj(json(result.text))?.completed;
    return all.slice(0, (typeof completed === "number" ? completed : 0) + 1);
  }
  const unrun = Number([...result.text.matchAll(/^\[stopped\] (\d+) more actions? not run/gm)].at(-1)?.[1] ?? 0);
  return all.slice(0, Math.max(1, all.length - unrun));
};
/** A run's batch as one line: each thing it did, said once where it repeats in a row ("Opened a.example, waited 5 seconds"). */
const batchWords = (actions: unknown[]): string => {
  const words = actions.map((action) => actionWords(obj(action))).filter((word, i, all) => word !== all[i - 1]);
  const said = words.length ? list(words) : ACTED;
  return said.charAt(0).toUpperCase() + said.slice(1);
};
registerLabel(
  "run",
  (a, result) => {
    const goto = GOTO.exec(str(a.code) ?? "")?.[1];
    // Refused before it ran: the row says what the browser refused, never that a page failed to open.
    if (browserRefused(result)) return str(a.code) === undefined ? "The browser refused the action" : goto ? `The browser refused the code to open ${where(goto)}` : "The browser refused the agent's code";
    if (goto) return `Opened ${where(goto)}`;
    const sent = obj(result?.details)?.sent;
    const requests = Array.isArray(sent)
      ? sent.flatMap((request) => { const r = obj(request); const [method, url] = [str(r?.method), str(r?.url)]; return method && url ? `${method} ${where(url)}` : []; })
      : [];
    const did = batchWords(reached(a.actions, result));
    return requests.length ? `${did} (${requests.length} request${requests.length === 1 ? "" : "s"} sent: ${list(requests)})` : did;
  },
  { many: (n) => `Acted on the page ${n} times` },
  { name: "Open or act on a page in the browser", saysFailure: browserRefused },
);
registerLabel(
  "browser_downloads",
  (_a, result) => {
    const fetched = result && json(result.text)?.fetched;
    const names = Array.isArray(fetched) ? fetched.flatMap((file) => str(obj(file)?.name) ?? []) : [];
    return names.length === 1 ? `Downloaded ${names[0]}` : names.length ? `Downloaded ${names.length} files` : "Downloaded files";
  },
  { many: (n) => `Downloaded files ${n} times` },
  { name: "Download files in the browser" },
);
registerLabel("browser_release", () => "Released the browser session", undefined, { name: "Release the browser session" });
registerLabel("browser_relaunch", () => "Started a fresh browser session", undefined, { name: "Start a fresh browser session" });
registerLabel("submit", () => "Submitted the answer", undefined, { name: "Submit the answer" });
registerLabel("codemode", () => "Ran a script", { many: (n) => `Ran ${n} scripts` }, { name: "Run scripts", running: () => "Running a script" });
registerLabel("request_sign_in", () => "Asked you to sign in", undefined, { name: "Ask you to sign in" });

// A desktop's or a phone's tools (the computer surface's), as what the agent did there, in the words of the call's own
// record (computer.ts callWords): a person reads one step the same on its row, in its expanded call list and in a
// movie's caption. An act's steps come from its arguments, and each element's role and name from its answer: the
// answer's step line names the element it acted on as the outline does (`2. press @e31 generic "Display": semantic,
// verified`, the surface's stepWords). Before the answer is in, an element is "an element". Once it is in, only the
// steps that ran are said. No typed or set text is said, as the record keeps none.

/** An act's answer, line by line: the element each step names (its role and name), and the first refused step. */
const STEP_LINE = /^(\d+)\. [a-z_.]+(?: into)?(?: @\S+ ([a-z]+)(?: ("(?:[^"\\]|\\.)*"))?)?(?: \[secure\])?: (.*)$/;
type ActLine = { on?: { role: string; name?: string }; refused?: string };
/** A name in JSON's quotes, as the outline writes it. */
const unquote = (quoted: string | undefined): string | undefined => {
  if (quoted === undefined) return undefined;
  try {
    return str(JSON.parse(quoted));
  } catch {
    return undefined;
  }
};
function actLines(text: string | undefined): Map<number, ActLine> {
  const lines = new Map<number, ActLine>();
  for (const line of (text ?? "").split("\n")) {
    const match = STEP_LINE.exec(line);
    if (!match) continue;
    const name = unquote(match[3]);
    const refused = /^refused \([^)]*\): (.*)$/.exec(match[4]!)?.[1];
    const on = match[2] === undefined ? undefined : { role: match[2], ...(name ? { name } : {}) };
    lines.set(Number(match[1]), { ...(on ? { on } : {}), ...(refused !== undefined ? { refused } : {}) });
  }
  return lines;
}

/** A step the model asked for as serve's record keeps it (stepOf, the element its answer's line names), and whether it
 *  was refused. Its words are then the record's own, so the row reads as the step's expanded call and a movie's caption. */
function stepRow(step: Obj, line: ActLine | undefined): ComputerStepRow {
  return { ...stepOf(step, () => line?.on), ...(line?.refused !== undefined ? { error: "refused" } : {}) };
}

registerLabel(
  "computer_act",
  (a, result) => {
    const steps: Obj[] = Array.isArray(a.steps) ? (a.steps as unknown[]).flatMap((step): Obj[] => { const given = obj(step); return given ? [given] : []; }) : [];
    // The call as its record keeps it, said by the record's words (callWords): its app, whether it answered, the steps
    // that ran, and whether its expect held.
    const call = { method: "ui.act", started_at: "", ms: 0, ...(str(a.app) ? { app: str(a.app) } : {}) };
    if (result?.isError) return callWords({ ...call, ok: false });
    // While the call runs, the steps asked for, no element named yet; once its answer is in, the steps that ran (each
    // has its line), a refused one as tried. An answer with steps asked and no step line ran none that is known.
    const lines = result === undefined ? undefined : actLines(result.text);
    const ran = lines === undefined ? steps : steps.filter((_, index) => lines.has(index + 1));
    if (steps.length > 0 && ran.length === 0) return callWords({ ...call, ok: false });
    const expect = result && /^expect: (met|unmet)$/m.exec(result.text)?.[1];
    return callWords({ ...call, ok: true, steps: ran.map((step, index) => stepRow(step, lines?.get(index + 1))), ...(expect === "met" || expect === "unmet" ? { expect } : {}) });
  },
  { many: (n) => `Acted on the computer ${n} times` },
  { name: "Act on the computer", saysFailure: true },
);
// A step the computer refused ends the act there, the answer still a result: the act did not do what it was asked.
registerOutcome("computer_act", (result) => {
  for (const [index, line] of actLines(result.text)) if (line.refused !== undefined) return { failed: true, text: `step ${index} refused: ${line.refused}` };
  return undefined;
});

/** An observation's head, naming the app's id: `state s8 · com.android.settings "Settings" · window "Display" 360×640 pt`. */
const OBSERVED = /^state \S+ · (\S+)/;
/** A screen's head on a computer with no ui group, when its apps were listed: `screen 1280×800 px · org.xfce.mousepad in
 *  front · …`, or `… · no app in front; …` (the surface's screenState). */
const LISTED = /^screen \S+ px · (?:\S+ in front|no app in front)/;
registerLabel(
  "computer_observe",
  (a, result) => {
    // A computer with no ui group opens the app named (apps.launch), takes a screenshot and lists the apps to name what is
    // in front (the surface's screenState): the row names each call, as its call list does.
    if (result && !result.isError && !OBSERVED.test(result.text)) {
      const listed = LISTED.test(result.text);
      const call = (method: string, app?: string) => ({ method, started_at: "", ms: 0, ok: true, ...(app ? { app } : {}) });
      const app = listed ? str(a.app) : undefined;
      return callsWords([...(app ? [call("apps.launch", app)] : []), call("screen.shot"), ...(listed ? [call("apps.list")] : [])]);
    }
    const app = str(a.app) ?? (result && OBSERVED.exec(result.text)?.[1]);
    return callWords({ method: "ui.observe", started_at: "", ms: 0, ok: result?.isError !== true, ...(app ? { app } : {}) });
  },
  { many: (n) => `Looked at the screen ${n} times` },
  { name: "Look at the computer", saysFailure: true },
);
registerLabel("computer_screenshot", (_a, result) => callWords({ method: "screen.shot", started_at: "", ms: 0, ok: result?.isError !== true }), { many: (n) => `Took ${n} screenshots` }, { name: "Take screenshots of the computer", saysFailure: true });
registerLabel("computer_wasm_run", ({ tool }) => typeof tool === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(tool) ? `Run ${tool} on the device` : "Run WebAssembly on the device",
  { many: (n) => `Sent ${n} WebAssembly programs to the device` }, { name: "Run WebAssembly on the device" });
registerOutcome("computer_wasm_run", (result) => {
  const receipt = json(result.text);
  const us = receipt?.runtimeUs;
  const simulated = receipt?.simulated === true;
  const timed = typeof us === "number" && Number.isSafeInteger(us) && us >= 0;
  const timing = timed ? ` · ${us < 1000 ? `${us} us` : `${(us / 1000).toFixed(3)} ms`} ${simulated ? "in simulator" : "on device"}` : "";
  const location = simulated && !timed ? " · in simulator" : timing;
  if (receipt?.outcome === "rejected") {
    const reason = str(receipt.reason);
    const label = reason && reason.length <= 256 && !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(reason) && reason.trim();
    return { failed: true, text: `${label || "module stopped"}${location}` };
  }
  if (receipt?.outcome === "completed" && typeof receipt.result === "number") {
    const effects = !Array.isArray(receipt.effects) || !receipt.effects.length ? location
      : timing + (simulated ? " · simulated effects" : receipt.effectsApplied === true ? " · device confirmed effects" : " · effects unconfirmed");
    return { failed: false, text: `returned ${receipt.result}${effects}` };
  }
  return undefined;
});

/** A computer_op's op as the computer's record names the call it makes (the surface's SURFACE_OPS). */
const OP_METHODS: Readonly<Record<string, string>> = { "input.act": "input.actions", "apps.list": "apps.list", "apps.open": "apps.launch", "shell.run": "exec.run", "processes.start": "process.start", "files.read": "files.read", "files.write": "files.write", "files.list": "files.list", "files.stat": "files.stat" };
// A script's computer op (computer.apps, .shell, .files, .input, .processes), said as the call it makes on the computer.
registerLabel(
  "computer_op",
  (a, result) => {
    const op = str(a.op);
    const method = op !== undefined && Object.hasOwn(OP_METHODS, op) ? OP_METHODS[op]! : undefined;
    if (!method) return result?.isError ? "Could not act on the computer" : "Acted on the computer";
    const app = method === "apps.launch" ? str(obj(a.args)?.id) : undefined;
    return callWords({ method, started_at: "", ms: 0, ok: result?.isError !== true, ...(app ? { app } : {}) });
  },
  { many: (n) => `Acted on the computer ${n} times` },
  { name: "Use the computer's apps, shell and files", saysFailure: true },
);
// computer_script is no longer offered (codemode scripts the computer, each step a nested call of its own); its label
// stays so an earlier run's stored rows still read as they did.
registerLabel(
  "computer_script",
  (a, result) => {
    const title = str(a.title)?.replace(/\s+/g, " ").trim();
    if (result?.isError) return title ? `Could not run the script “${cut(title, 120)}”` : "Could not run a script on the computer";
    return title ? cut(title, 120) : "Ran a script on the computer";
  },
  { many: (n) => `Ran ${n} scripts on the computer` },
  { name: "Run scripts on the computer", saysFailure: true },
);
