// What opencode is, as its adapter states it (AdapterFacts): the server reads these and never branches on its name. They
// describe the harness; none renames or reshapes what its model sees.
import { type AdapterFacts, toolSchemaProblems } from "@parcha/agentrun-kernel";
import { acpFacts } from "../acp-package.js";
import { OPENCODE_VERSION } from "./binary.js";
import { openCodePolicy } from "./host/policy.js";
import { OPENCODE_BASE_INPUT_TOKENS } from "./versions.js";

export const facts: AdapterFacts = Object.freeze<AdapterFacts>({
  id: "opencode",
  label: "OpenCode",
  wire: "openai-responses",
  // A message that comes mid-turn waits for the turn's end.
  steer: false,
  // A call OpenCode started and the log ended is answered from it, never run again. One cut off before its end runs again
  // only when it is replay-safe (the kernel released it: resumeUnstartedCalls); one that may not run twice is reported
  // interrupted, never repeated. So rerunsStarted is not false.
  // An answer cut at the model's output limit ends OpenCode's turn, as pi's does: no later answer in the turn goes on.
  recoversCutAnswers: 0,
  // The ACP package's own check, read from its facts entry (acpFacts): every run's start reads this file, and none loads
  // that package's adapters for it.
  modelNotAnswering: (error) => acpFacts()?.saysNotAnswering?.(error) ?? false,
  // One run's memory, measured with the server's (host.ts): OpenCode's server beside the run's process.
  runMib: 704,
  // OpenAI's reasoning efforts stop at xhigh.
  thinking: Object.freeze(["low", "medium", "high", "xhigh"] as const),
  // OpenCode's model requests carry no provider-hosted tool: no search of its own.
  ownModel: false,
  // Its proxy forwards with the fetch it is handed: a model the route translates onto its wire runs on it.
  forwardsRoute: true,
  normalizeModel: (model: { provider: string; modelId: string }) => model,
  // The server is named first, as the other lines name a package beside it: OpenCode's CLI is an optional peer of the
  // server's own.
  install: Object.freeze({ npmLine: `npm install @parcha/agentrun-serve opencode-ai@${OPENCODE_VERSION}`, spec: `opencode-ai@${OPENCODE_VERSION}`, codes: Object.freeze({ install: "OPENCODE_NOT_INSTALLED", pins: "OPENCODE_PIN_MISMATCH" }) }),
  // What its session check refuses in a host tool's schema (adapter.ts check()): what no harness takes (an object root,
  // valid 2020-12, no remote $ref). OpenCode carries the rest of a schema as given.
  schemaProblems: toolSchemaProblems,
  // The adapter's tools reach the model as `hands_<host tool>`.
  hostName: (given: string) => given.replace(/^hands_/, ""),
  // Its first request's own input before the agent's prompt, measured on the pinned binary (versions.ts).
  baseInputTokens: OPENCODE_BASE_INPUT_TOKENS,
  policy: (options) => openCodePolicy({ model: options.model, tools: options.tools, ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}) }),
});
