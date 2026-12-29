// What Muse Code is as a host's harness table reads it (the kernel's AdapterFacts), as this adapter states it: a host
// reads these and never branches on its name. Measured on Muse 1.5.1 over ACP (muse.ts says what its recipe holds).
// Written for AgentRun.
import type { AdapterFacts } from "@parcha/agentrun-kernel";
import { MCP_SERVER, START_SERVER } from "./calls.js";
import { ACP_CODES } from "./facts.js";
import { saysNotAnswering } from "./host/failing-step.js";
import { musePolicy } from "./host/muse-proxy.js";
import { MUSE_PIN } from "./pinned-binary.js";

/** The command that installs the pinned Muse into an AgentRun server's data (`<data>/harnesses/muse`). */
export const MUSE_INSTALL = "agentrun harness install muse";

/** The code a host's refusal carries when Muse is not installed where it looks. */
export const MUSE_NOT_INSTALLED = "HARNESS_NOT_INSTALLED";

/** The Meta models Muse runs here, as serve's model gateway names them. The first is its default. A `-contributor`
 *  model is never one: it is Muse's own program's, not a model of the gateway's. */
export const MUSE_MODELS: readonly string[] = Object.freeze(["muse-spark-1.3", "muse-ember-1.1", "muse-ember-1.0"]);

/** A tool of ours as Muse's model calls it: `mcp__<server>.<tool>`, our server `agentrun` or a start's own name (`ar`
 *  and 6 hex digits, calls.ts mcpServerName: Muse's recipe declares the toolCallId tie, so each start names its own). */
const OURS = new RegExp(`^mcp__(?:${MCP_SERVER}|${START_SERVER})\\.(.+)$`, "s");

export const museFacts: AdapterFacts = Object.freeze<AdapterFacts>({
  id: "muse",
  label: "Muse Code",
  // The OpenAI Responses API, on serve's model gateway: Muse's settings point it at the proxy (muse.ts museSettings).
  wire: "openai-responses",
  // ACP has no steer: a message mid-turn waits for the turn's end.
  steer: false,
  // One run's memory: Muse is one process (no child once its sandbox probe is pointed at nothing). Its anonymous memory
  // peaked at 45.4 MB just after its start and held at 38 to 41 MB through two turns with a tool call (RssAnon, sampled
  // every 100 ms); the about 244 MB of its binary's pages it keeps resident are the page cache's, shared by every run
  // on a host. Twice its peak and more, as pi's.
  runMib: 128,
  // The most UTF-8 bytes of a tool's result handed to Muse 1.5.1: past its own limit it gives its model a preview and the
  // name of a file no tool here reads, so our own note of the cut would never arrive.
  resultMaxBytes: 30_000,
  // Muse asks for high effort on every step of its turn, whatever the run's level: no level is passed to it.
  thinking: Object.freeze(["high"] as const),
  // Its model is one of MUSE_MODELS, never the host's default for the other harnesses.
  ownModel: true,
  normalizeModel: (model: { provider: string; modelId: string }) => model,
  // Installed by its owner, never on first use: the binary the pin names, its sha256 checked (serve's harness-archive.ts).
  install: Object.freeze({ npmLine: MUSE_INSTALL, spec: `muse@${MUSE_PIN.version}`, codes: Object.freeze({ install: MUSE_NOT_INSTALLED, pins: ACP_CODES.binaryMismatch }) }),
  modelNotAnswering: saysNotAnswering,
  hostName: (given: string) => OURS.exec(given)?.[1] ?? given,
  policy: (options) => musePolicy({ model: options.model, tools: options.tools, ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}) }),
});
