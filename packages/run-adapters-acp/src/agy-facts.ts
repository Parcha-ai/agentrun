// What Antigravity's agy CLI is as a host's harness table reads it (the kernel's AdapterFacts), as this adapter states
// it: a host reads these and never branches on its name. Measured on agy 1.5.14 over ACP (agy.ts says what its recipe
// holds). Written for AgentRun.
import type { AdapterFacts } from "@parcha/agentrun-kernel";
import { MCP_SERVER, START_SERVER } from "./calls.js";
import { ACP_CODES } from "./facts.js";
import { saysNotAnswering } from "./host/failing-step.js";
import { geminiPolicy } from "./host/gemini-proxy.js";
import { AGY_PIN } from "./pinned-binary.js";

/** The command that installs the pinned agy into an AgentRun server's data (`<data>/harnesses/agy`). */
export const AGY_INSTALL = "agentrun harness install agy";

/** The code a host's refusal carries when agy is not installed where it looks. */
export const AGY_NOT_INSTALLED = "HARNESS_NOT_INSTALLED";

/** The Gemini models agy runs here, as serve's model gateway names them: the ones agy 1.5.14 lists (session/new's
 *  availableModels, each at its `-high` level) that the gateway serves. The first is its default. */
export const AGY_MODELS: readonly string[] = Object.freeze(["gemini-4-neon", "gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"]);

/** The level agy runs each model at: its model ids are `<model>-<level>` (`gemini-4-neon-high`), and `high` is the one
 *  every model in AGY_MODELS lists. */
export const AGY_LEVEL = "high";

/** A tool of ours as agy names it: `mcp_<server>_<tool>`, our server `agentrun` or a start's own name (`ar` and 6 hex
 *  digits, calls.ts mcpServerName: agy's recipe declares the title tie, so each start names its own). */
const OURS = new RegExp(`^mcp_(?:${MCP_SERVER}|${START_SERVER})_(.+)$`, "s");

export const agyFacts: AdapterFacts = Object.freeze<AdapterFacts>({
  id: "agy",
  label: "Antigravity",
  // Google's Gemini API: serve's model gateway's, or a Gemini model OpenRouter serves, through the route's translation.
  wire: "gemini-generate",
  // ACP has no steer: a message mid-turn waits for the turn's end.
  steer: false,
  // A call agy started and the log ended is answered from it on a resume. One cut off before its end runs again only when
  // it is replay-safe (resumeUnstartedCalls); one that may not run twice is reported interrupted, never repeated.
  // An answer cut at the output limit (finishReason MAX_TOKENS) ends the turn.
  recoversCutAnswers: 0,
  // One run's memory, beside the run's: agy is one process (no child of its own was seen under strace), set at Cursor's
  // measured figure until a served run measures agy's.
  runMib: 512,
  modelNotAnswering: saysNotAnswering,
  // agy runs each model at one level (AGY_LEVEL): no other is passed to it.
  thinking: Object.freeze(["high"] as const),
  // Its model is one of AGY_MODELS, never the host's default for the other harnesses.
  ownModel: true,
  // Its proxy forwards with the fetch it is handed: a Gemini model the route translates onto its wire runs on it.
  forwardsRoute: true,
  normalizeModel: (model: { provider: string; modelId: string }) => model,
  // Installed by its owner, never on first use: the archive the pin names, its digests checked (serve's harness-archive.ts).
  install: Object.freeze({ npmLine: AGY_INSTALL, spec: `agy@${AGY_PIN.version}`, codes: Object.freeze({ install: AGY_NOT_INSTALLED, pins: ACP_CODES.binaryMismatch }) }),
  hostName: (given: string) => OURS.exec(given)?.[1] ?? given,
  policy: (options) => geminiPolicy({ model: options.model, tools: options.tools, ...(options.auth === "x-api-key" ? { auth: "x-goog-api-key" as const } : {}), ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}) }),
});
