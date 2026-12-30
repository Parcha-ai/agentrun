// The tool list: one row per tool this server registers, each fact about it a field of its row, in a leaf module every
// other imports (it imports nothing, so tools.ts, tool-plane.ts, tool-gate.ts and host-tools.ts share it without a cycle).
//   table    the tool is one of serve's closed table (tools.ts TOOLS) and a settings key of its own; the background tools
//            (held to bash's key) are not.
//   askable  the approved call is one the kernel runs itself, outside the model's turn, so ask is offered for it (any
//            other tool, a catalog tool apart, is allow or deny). The run's learned_workflow is one.
//   replay   a host tool a harness other than pi runs, and whether a call a crash cut off may run again (`safe`) or never
//            (`never`: answered interrupted). Also the list of tools another harness may be granted (runnable.ts).
//   host     a tool every harness binds as a host tool (web_fetch, web_search, the email tools), by its name.
//   asks     its default permission is ask, not allow: it acts in the person's name outside the run (email_send).
//   blurb    one short line for people (the agent editor's Tools grid), served beside the model-facing summary in
//            capabilities.tools and an agent's `tools`; the model never sees it. At most 48 characters, sentence case, no
//            full stop. An MCP server's tool has none: its own description is what there is.
//   machine  what it does in a run on a machine's own disk (workspace/machine-disk.ts), whose files this server does not
//            hold. Every row says it, so a new tool is placed before it compiles:
//              acts     on the machine: its files and its shell are the machine's, through its daemon;
//              apart    here or at a provider, and touches no file of the run (a subagent's own tools are the run's);
//              refused  such a run is not offered it: it reads or writes the run's files from here, or nobody has yet
//                       said how it works without this server holding them.
// A name with no row is no tool of this server's table: its permission, key and view are the ones every unregistered name
// gets (tool-gate.ts, tool-plane.ts), unchanged. The rows' order is the order the table's names are listed in.
export type ToolRow = { readonly machine: "acts" | "apart" | "refused"; readonly table?: true; readonly askable?: true; readonly replay?: "safe" | "never"; readonly blurb?: string; readonly host?: true; readonly asks?: true };

export const TOOL_LIST: Readonly<Record<string, ToolRow>> = Object.freeze({
  read: { machine: "acts", table: true, askable: true, replay: "safe", blurb: "Read files in the run's folder" },
  write: { machine: "acts", table: true, askable: true, replay: "never", blurb: "Write files in the run's folder" },
  edit: { machine: "acts", table: true, askable: true, replay: "never", blurb: "Edit files in the run's folder" },
  bash: { machine: "acts", table: true, askable: true, replay: "never", blurb: "Run shell commands in the sandbox" },
  ask_person: { machine: "apart", table: true, replay: "safe", blurb: "Lets the agent stop and ask you a question" },
  web_fetch: { machine: "apart", table: true, askable: true, replay: "safe", host: true, blurb: "Read a public web page" },
  web_search: { machine: "apart", table: true, askable: true, replay: "safe", host: true, blurb: "Search the web" },
  web_save: { machine: "refused", table: true, askable: true, replay: "never", host: true, blurb: "Save a public file into the run's folder" },
  fal: { machine: "refused", table: true, askable: true, replay: "never", host: true, blurb: "Make images, video and audio with fal" },
  email_search: { machine: "refused", table: true, askable: true, replay: "safe", host: true, blurb: "Search the email account's mail" },
  email_read: { machine: "refused", table: true, askable: true, replay: "safe", host: true, blurb: "Read an email or its thread" },
  email_draft: { machine: "refused", table: true, askable: true, replay: "never", host: true, blurb: "Save an email draft" },
  email_send: { machine: "refused", table: true, askable: true, replay: "never", host: true, asks: true, blurb: "Send an email" },
  email_file: { machine: "refused", table: true, askable: true, replay: "never", host: true, blurb: "File an email under a folder or label" },
  calendar_events: { machine: "refused", table: true, askable: true, replay: "safe", host: true, blurb: "Read the calendar's events" },
  wake: { machine: "refused", table: true, askable: true, replay: "safe", host: true, blurb: "Wake itself later, once its turn is over" },
  team: { machine: "refused", table: true, askable: true, replay: "safe", host: true, blurb: "Start other agents and read what they did" },
  offload: { machine: "refused", table: true, askable: true, replay: "never", host: true, blurb: "Run a heavy command on a second, bigger computer" },
  browser: { machine: "refused", table: true, blurb: "Browse websites in a hosted browser" },
  subagent: { machine: "apart", table: true, blurb: "Run a task in a fresh helper conversation" },
  pdf_pages: { machine: "refused", table: true, blurb: "Turn a PDF's pages into images" },
  llm: { machine: "apart", table: true, blurb: "Ask the model once, with no tools" },
  bash_background: { machine: "acts", replay: "never", blurb: "Start a long-running command in the sandbox" },
  bash_output: { machine: "acts", replay: "safe", blurb: "Read a background command's output" },
  bash_input: { machine: "acts", replay: "never", blurb: "Send input to a background command" },
  bash_signal: { machine: "acts", replay: "never", blurb: "Stop a background command" },
  bash_list: { machine: "acts", replay: "safe", blurb: "List the background commands" },
  learned_workflow: { machine: "refused", askable: true, replay: "never", blurb: "Run a workflow this agent learned" },
  // Given with ask_person where a place may be shared while the agent works (live-place-tool.ts), never granted by name.
  person_location: { machine: "apart", replay: "safe" },
  // The host tools over a run's own tools (runner/meta-tools.ts): no table entry and never granted, a settings key each.
  tools_search: { machine: "apart", blurb: "Find a tool by what it does, in a long list" },
  tools_call: { machine: "apart", blurb: "Call a tool the run does not list" },
  codemode: { machine: "refused", blurb: "Run a script that calls the run's tools" },
});

const rowOf = (name: string): ToolRow | undefined => (Object.hasOwn(TOOL_LIST, name) ? TOOL_LIST[name] : undefined);
const namesWith = (field: keyof ToolRow): string[] => Object.keys(TOOL_LIST).filter((name) => TOOL_LIST[name]![field] !== undefined);

/** Every tool of serve's table (tools.ts), by name: a test holds this and the table as one. */
export const tableTools = (): string[] => namesWith("table");
/** Whether `name` has a row: a built-in this server registers (table tool, background tool, learned workflow). */
export const isToolRow = (name: string): boolean => rowOf(name) !== undefined;
/** Whether `name` is a tool of the table. */
export const isTableTool = (name: string): boolean => rowOf(name)?.table === true;
/** Whether ask is offered for `name`: the kernel runs its approved call itself. */
export const isAskable = (name: string): boolean => rowOf(name)?.askable === true;
/** Whether a host runs `name` on a harness other than pi: it has a replay class. */
export const isHostTool = (name: string): boolean => rowOf(name)?.replay !== undefined;
/** Whether a harness other than pi may be granted `name`: a host tool, or the browser, which has no host row (a call a crash
 *  cut off is its custody's to reconcile, never replayed) and binds through its own binding (runner/adapter-run-spec.ts
 *  browserHostTools). */
export const adapterBinds = (name: string): boolean => isHostTool(name) || name === "browser";
/** `name`'s replay class as a host runs it, or none. */
export const replayOf = (name: string): "safe" | "never" | undefined => rowOf(name)?.replay;
/** The tools a host runs on a harness other than pi, by name. */
export const hostToolNames = (): string[] => namesWith("replay");
/** Whether `name` is a tool every harness binds as a host tool (web_fetch, web_search, the email tools). */
export const isWebHostTool = (name: string): boolean => rowOf(name)?.host === true;
/** Whether `name`'s default permission is ask (email_send). */
export const asksByDefault = (name: string): boolean => rowOf(name)?.asks === true;
/** `name`'s blurb, or none (an MCP server's tool, a name this server does not register). */
export const blurbOf = (name: string): string | undefined => rowOf(name)?.blurb;
/** What `name` does in a run on a machine's own disk; none for a name with no row (an MCP server's tool). */
export const onMachineOf = (name: string): ToolRow["machine"] | undefined => rowOf(name)?.machine;
/** The tools of `names` that a run on a machine's own disk is not offered. */
export const refusedOnMachine = (names: readonly string[]): string[] => names.filter((name) => onMachineOf(name) === "refused");
