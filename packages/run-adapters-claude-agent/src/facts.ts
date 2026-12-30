// What claude-agent is, as its adapter states it (AdapterFacts): a host reads these and never branches on its name. They
// describe the harness; none renames or reshapes what its model sees, and none turns its built-ins, sandbox or session
// machine on.
import { type AdapterFacts, toolSchemaProblems } from "@parcha/agentrun-kernel";
import { anthropicPolicy } from "./host/policy.js";
import { CLAUDE_AGENT_SDK_INSTALL, CLAUDE_AGENT_SDK_VERSION, CLAUDE_AGENT_BASE_INPUT_TOKENS } from "./versions.js";

export const facts: AdapterFacts = Object.freeze<AdapterFacts>({
  id: "claude-agent",
  label: "Claude",
  wire: "anthropic-messages",
  // A message that comes mid-turn reaches the model at its next step, after the tool calls in flight finish, in the same
  // turn: the session's steer() places it, the harness sends it to the CLI at priority `next`, and the CLI takes it as a
  // queued command. One that comes as the turn ends starts the next turn.
  steer: true,
  // A call that started and ended gets its recorded result on a resume, never run again. One cut off before its end runs
  // again only when it is replay-safe (the kernel released it: resumeUnstartedCalls, before the CLI starts again); one
  // that may not run twice the CLI answers "[Tool call interrupted]". So rerunsStarted is not false.
  // Its own tool search defers an MCP server's tools (ENABLE_TOOL_SEARCH, on under the kernel's defersCatalog), so the host offers no tools_search or tools_call beside it.
  ownToolSearch: true,
  // The CLI leaves an answer a stop cut while it was written out of its next request: "No response requested." stands in
  // its place (the pinned CLI).
  dropsCutAnswer: true,
  // An answer its output limit cut, the CLI resumes itself in the same turn ("Output token limit hit. Resume directly"),
  // up to 3 times; only a cut it no longer resumes ends the turn cut.
  recoversCutAnswers: 3,
  // One run's memory, measured with the server's (serve's host.ts): the CLI and its SDK beside the run's process.
  runMib: 288,
  thinking: Object.freeze(["low", "medium", "high", "xhigh", "max"] as const),
  // Anthropic's web search, through the session's proxy, as the pinned CLI's WebSearch asks for it.
  webSearch: "native",
  // Its model is Anthropic's, on its own settings, never the gateway's default for the other harnesses.
  ownModel: true,
  // The CLI summarises its conversation by itself, at a window of its own (env.ts CLAUDE_WINDOW).
  vendorWindow: true,
  // Its proxy forwards with the fetch it is handed: a model the route translates onto its wire runs on it.
  forwardsRoute: true,
  // The CLI opens a tool's picture to make it smaller, and only one over a size of its own: 1280x720 goes to the model
  // unread, broken pixels and all (images.test.mjs, on the pinned CLI).
  passesPictures: true,
  // Anthropic's ids hold no dot; OpenRouter names the same models with dots (anthropic/claude-sonnet-5.5).
  normalizeModel: (model: { provider: string; modelId: string }) => (model.provider === "anthropic" ? { ...model, modelId: model.modelId.replaceAll(".", "-") } : model),
  // Its own sub-agents (the adapter's `subagents`): TaskStop stops one, and its settings hold how many work at once and how
  // deep they nest.
  subagents: Object.freeze({ stopsOne: true, limits: Object.freeze({ number: true, depth: true }) }),
  install: Object.freeze({ npmLine: CLAUDE_AGENT_SDK_INSTALL, spec: `@anthropic-ai/claude-agent-sdk@${CLAUDE_AGENT_SDK_VERSION}`, codes: Object.freeze({ install: "CLAUDE_AGENT_NOT_INSTALLED", pins: "CLAUDE_AGENT_PIN_MISMATCH" }) }),
  // The CLI drops a tool whose schema fails the kernel's check, or whose root holds anyOf, allOf or oneOf (measured on
  // the pinned CLI), without a word.
  // The CLI's own tools, each the host's table tool it is.
  nativeTools: Object.freeze({ WebSearch: "web_search", WebFetch: "web_fetch", Bash: "bash", Read: "read", Write: "write", Edit: "edit" }),
  // The SDK's in-process server serves every host tool as `mcp__hands__<host tool>`.
  hostName: (given: string) => given.replace(/^mcp__hands__/, ""),
  // The CLI's own words, all of its result's text, for an input over the window it allows the model, ending the turn
  // before any request is sent (measured on the pinned CLI): a limit of the run's, not a failure of the harness.
  refusedForItsWindow: (error: string) => error.trim().endsWith("Prompt is too long"),
  // The CLI's own words for a connection to its model that broke off at every try, ending the turn (measured on the pinned
  // CLI, lost-connection-real.test.mjs). A provider's own refusal has its status in the same place, and is not one.
  modelNotAnswering: (error: string) => /^(?:claude-agent: )?API Error: Connection to the API was lost \(/.test(error.trim()),
  // Its first request's own input before the agent's prompt, measured on the pinned CLI (versions.ts).
  baseInputTokens: CLAUDE_AGENT_BASE_INPUT_TOKENS,
  schemaProblems: (tool: string, schema: Record<string, unknown>) => [...toolSchemaProblems(tool, schema), ...["anyOf", "allOf", "oneOf"].filter((key) => key in schema).map((key) => `/${key}: the Claude Agent CLI drops a tool whose root has ${key}`)],
  policy: (options) => anthropicPolicy({ model: options.model, tools: options.tools, ...(options.auth ? { auth: options.auth } : {}), ...(options.webSearch === true ? { webSearch: true, ...(options.webSearchAllowance ? { webSearchAllowance: options.webSearchAllowance } : {}) } : {}), ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}) }),
});

// The pinned CLI's renewal of a login (login-refresh.ts), here too so a host that renews a login in the CLI's place
// reads it without loading the adapter and its SDK.
export { LOGIN_REFRESH as loginRefresh } from "./login-refresh.js";

// The user a CLI on a login runs as (login-user.ts), here too so a host that starts the person's own `claude` gives it
// the USER its Keychain item is named by without loading the adapter and its SDK.
export { loginUser } from "./login-user.js";
