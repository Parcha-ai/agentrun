// What codex is, as its adapter states it (AdapterFacts): a host reads these and never branches on its name. They describe
// the harness; none renames or reshapes what its model sees, and none turns its built-ins, sandbox or session machine on.
import type { AdapterFacts } from "@parcha/agentrun-kernel";
import { codexRunsCodeMode } from "./catalog.js";
import { codexPolicy } from "./host/policy.js";
import { codexToolSchemaProblems } from "./schema.js";
import { CODEX_BASE_INPUT_TOKENS, CODEX_INSTALL, CODEX_VERSION } from "./versions.js";

/** The Codex version this adapter pins: what a host names its state seed's folder by, read without loading the adapter. */
export { CODEX_VERSION };
/** The models whose defaults Codex's catalog would change, and that catalog with them put back, for a host that writes a
 *  Codex config of its own (serve's Codex pane). */
export { RAN_UNLISTED, withDefaultsAsBefore } from "./catalog.js";
/** The environment Codex gives the commands it runs (config.ts `shell_environment_policy`), for the same host: the same
 *  policy, read without loading the adapter. */
export { excludedName, SHELL_ENVIRONMENT_POLICY } from "./config.js";

/** The jail's flags for a Codex whose network is held (CodexProvider.egress), for a host that asks its jail first. */
export { CODEX_PANE_FLAGS } from "./host/egress.js";

export const facts: AdapterFacts = Object.freeze<AdapterFacts>({
  id: "codex",
  label: "Codex",
  wire: "openai-responses",
  // A message that comes mid-turn steers it: Codex has it once the tool calls in flight return (`turn/steer`). One that
  // comes while an answer streams stops that answer, and Codex asks again; the host's own words wait for its end.
  steer: true,
  // A call that started and ended is answered from the log on a resume, never run again. One cut off before its end runs
  // again only when it is replay-safe (the kernel released it: resumeUnstartedCalls); one that may not run twice is
  // answered interrupted. So rerunsStarted is not false.
  // A `turn/interrupt` while an answer is written leaves none of it in the thread: the next request holds the message
  // before it and then the next one (the pinned binary).
  dropsCutAnswer: true,
  promptFromSession: true,
  // An answer its output limit cut ends the turn: the harness ends it there, before Codex asks for the answer again.
  recoversCutAnswers: 0,
  // One run's memory, measured with the server's (serve's host.ts): Codex's app-server beside the run's process, which
  // grows with the thread up to where Codex compacts it (serve's harness-table.ts says how it was measured).
  runMib: 256,
  // OpenAI's reasoning efforts stop at xhigh.
  thinking: Object.freeze(["low", "medium", "high", "xhigh"] as const),
  // Codex's own live search, booked per call. Not on a model its catalog runs in code mode: the pinned Codex's code mode
  // offers the model no web search, live or not (test/web-search-models.test.mjs, on the binary).
  webSearch: "live",
  webSearchOff: (model: string) => (codexRunsCodeMode(model) ? "Codex runs this model in its code mode, which offers no web search of its own" : undefined),
  ownModel: false,
  // Its proxy forwards with the fetch it is handed: a model the route translates onto its wire runs on it.
  forwardsRoute: true,
  // Its own code mode runs the model's scripts, each nested call one of the host's tools through its bridge: on a model
  // its catalog marks code-mode only (its adapter's ownCodemode), where the host's codemode beside it runs Python alone
  // (Codex's has none). On any other model the host's codemode runs them in both languages.
  ownCodemode: true,
  // Its dynamic tools are given at thread/start alone: thread/resume and thread/settings/update take none (the pinned
  // binary's own app-server schema, ThreadResumeParams and ThreadSettingsUpdateParams).
  toolsFixedAtStart: true,
  normalizeModel: (model: { provider: string; modelId: string }) => model,
  install: Object.freeze({ npmLine: CODEX_INSTALL, spec: `@openai/codex@${CODEX_VERSION}`, codes: Object.freeze({ install: "CODEX_NOT_INSTALLED", pins: "CODEX_PIN_MISMATCH" }) }),
  // Its own sub-agents (the adapter's `subagents`): `turn/interrupt` stops one thread, and `agents` in its config holds how
  // many run at once. How deep they nest, the pinned Codex's current agent tools hold at nothing.
  subagents: Object.freeze({ stopsOne: true, limits: Object.freeze({ number: true, depth: false }) }),
  // What its session check refuses in a host tool's schema (a run's MCP tool's among them): what no harness takes, then
  // the shapes Codex drops or retypes, measured on the pinned binary (schema.ts). The same check the adapter's check()
  // makes, so a save refuses what a run's start would.
  schemaProblems: codexToolSchemaProblems,
  // Codex's own tools, each the host's table tool it is.
  nativeTools: Object.freeze({ web_search: "web_search", shell: "bash" }),
  // A run's MCP tool reaches Codex as `mcp_<server>__<tool>` (adapter.ts codexToolName): the host's is `mcp__<server>__<tool>`.
  hostName: (given: string) => given.replace(/^mcp_(?!_)/, "mcp__"),
  // Codex's own words, at the start of its turn's error, for a model service that failed at every try (a 500, an answer
  // that broke off) or had no room for the model (measured on the pinned Codex, model-not-answering.test.mjs; the last is
  // in the program). A refusal with its status in its words is not one.
  modelNotAnswering: (error: string) => /^(?:codex: )?(?:We[’']re currently experiencing high demand, which may cause temporary errors\.|stream disconnected before completion: |Selected model is at capacity\. Please try a different model\.)/.test(error.trim()),
  // Its first request's own input before the agent's prompt, from a Codex run's billing (versions.ts).
  baseInputTokens: CODEX_BASE_INPUT_TOKENS,
  policy: (options) => codexPolicy({ model: options.model, tools: options.tools, ...(options.webSearch === "live" ? { webSearch: "live" as const } : {}), ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}) }),
});
