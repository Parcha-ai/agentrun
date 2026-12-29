// What Grok Build is as a host's harness table reads it (the kernel's AdapterFacts), as this adapter states it, and the
// release it pins. A host reads these and never branches on its name. Measured on Grok Build 2.0.25 over ACP (grok.ts
// says what its recipe holds). Written for AgentRun.
import type { AdapterFacts } from "@parcha/agentrun-kernel";
import { MCP_SERVER, START_SERVER } from "./calls.js";
import { saysNotAnswering } from "./host/failing-step.js";
import { ACP_CODES } from "./facts.js";
import { grokPolicy } from "./host/grok-proxy.js";
import type { AcpPlatform } from "./pinned-binary.js";

/** The command that installs the pinned Grok Build into an AgentRun server's data (`<data>/harnesses/grok`). */
export const GROK_INSTALL = "agentrun harness install grok";

/** The code a host's refusal carries when Grok Build is not installed where it looks. */
export const GROK_NOT_INSTALLED = "HARNESS_NOT_INSTALLED";

/** The model Grok Build runs when the run names none, as serve's model gateway names it. Any model the gateway serves on
 *  Anthropic's Messages API runs. */
export const GROK_DEFAULT_MODEL = "grok-4.7";

/** One platform's Grok Build: the binary as its release URL serves it, and the runtime it unpacks from itself, as an
 *  install lays it (grok-install.ts). */
export interface GrokRelease {
  readonly url: string;
  readonly size: number;
  /** The binary's sha256: the download is the binary. */
  readonly sha256: string;
  /** The runtime folder's name (`runtime/<hash>`), the digest of what an install keeps of it (grokRuntimeDigest), and the
   *  sha256 of its own Node: absent where the binary was never run, where an install is refused. */
  readonly runtime?: { readonly hash: string; readonly treeSha256: string; readonly nodeSha256: string };
}

/** A pinned Grok Build release. */
export interface GrokPin {
  readonly id: "grok";
  readonly version: string;
  /** Where its digests were read, and when (ISO 8601). */
  readonly source: { readonly url: string; readonly readAt: string };
  /** The sha256s of the two shell scripts its agent host's supervisor runs (the watch's helpers, grok.ts). */
  readonly scripts: { readonly supervisor: string; readonly watchdog: string };
  readonly releases: Readonly<Partial<Record<AcpPlatform, GrokRelease>>>;
}

/** Grok Build 2.0.25, downloaded on `readAt` from the release URLs below. Each binary holds its runtime as a zstd tar
 *  after the strings `unpacked the agent-host runtime<hash>.unpacked`. The x86_64 binary was run to unpack it and
 *  measured, and the same tree taken out of the binary without running it digests the same. The aarch64 runtime was
 *  taken out that way, not run: no arm64 host was at hand. Its supervisor and watchdog scripts are the same bytes. */
export const GROK_PIN: GrokPin = Object.freeze({
  id: "grok",
  version: "2.0.25",
  source: Object.freeze({ url: "https://x.ai/cli/unified/", readAt: "2026-12-21T09:00:00Z" }),
  scripts: Object.freeze({ supervisor: "462d60e8b5083ac8610f439eac226d0bc028d93d45e7988cbe207cdd52cb902a", watchdog: "c056a71605faebdba0450a16bd1551f99d5657c1255652c941e0f2e7acd45d50" }),
  releases: Object.freeze({
    "linux-x86_64": Object.freeze({
      url: "https://x.ai/cli/unified/agent-host-2.0.25-linux-x86_64",
      size: 339821208,
      sha256: "beab55874d800d0c12946f349f2508e83c64cf4773c03f377611dafcf30e6f6f",
      runtime: Object.freeze({ hash: "c465c84182e387a6ca04504d7a5237662061210e6299c51edd224312ea5bfd7d", treeSha256: "71a964278779f51e9dbd0004795a4585c6cfb4e1eedb8f1f8ba560ee148f6cac", nodeSha256: "2dca8fd4c8d3782911814f385a716ee5747cb089839d2c00d66fbc553fd1b265" }),
    }),
    "linux-aarch64": Object.freeze({
      url: "https://x.ai/cli/unified/agent-host-2.0.25-linux-aarch64",
      size: 305945920,
      sha256: "c44083e5302bb9eae96ab6d2a8b6509d26e871dec356832dd3e60c4cbf7f4f0e",
      // Extracted, not run.
      runtime: Object.freeze({ hash: "aa217650a6d4f10b097bec5c3c4fb4818537b093d972833365a4f70987521fa6", treeSha256: "a69efee778b99c2cb22cb3660c6bc8115e5795b698200caf9dd4ecfce939671c", nodeSha256: "bb05bfc371b58d75b514b5d1566b493009a9e45da1158d41a4ca4a00d5795c9e" }),
    }),
  }),
});

/** A tool of ours as Grok names it: `<server>__<tool>`, our server `agentrun` or a start's own name (the title tie). */
const OURS = new RegExp(`^(?:${MCP_SERVER}|${START_SERVER})__(.+)$`, "s");

export const grokFacts: AdapterFacts = Object.freeze<AdapterFacts>({
  id: "grok",
  label: "Grok Build",
  // Anthropic's Messages API: its model table's `api_backend = "messages"`, through the session's proxy.
  wire: "anthropic-messages",
  // ACP has no steer: a message mid-turn waits for the turn's end.
  steer: false,
  // One run's memory, beside the run's: the peak anonymous memory of Grok's whole tree over a turn with an MCP call was
  // 263 MiB on the installed runtime (its agent host 235 of it), so 320 leaves a fifth over it.
  runMib: 320,
  // The most UTF-8 bytes of a tool's result Grok 2.0.25 hands its model: a longer one it writes to a file under HOME and
  // gives the model the path alone, which no tool here reads. Measured: 40,000 whole, 40,004 a file.
  resultMaxBytes: 40_000,
  modelNotAnswering: saysNotAnswering,
  // Its model table asks for no thinking: the model thinks at its own level, and no level is passed to it.
  thinking: Object.freeze(["medium"] as const),
  // Its model is the run's on the gateway, GROK_DEFAULT_MODEL when the run names none.
  ownModel: true,
  // Its proxy forwards with the fetch it is handed: a model the route translates onto Messages runs on it.
  forwardsRoute: true,
  normalizeModel: (model: { provider: string; modelId: string }) => model,
  // Installed by its owner, never on first use: the pinned binary, and the runtime it unpacks (grok-install.ts).
  install: Object.freeze({ npmLine: GROK_INSTALL, spec: `grok@${GROK_PIN.version}`, codes: Object.freeze({ install: GROK_NOT_INSTALLED, pins: ACP_CODES.binaryMismatch }) }),
  hostName: (given: string) => OURS.exec(given)?.[1] ?? given,
  policy: (options) => grokPolicy({ model: options.model, tools: options.tools, ...(options.auth ? { auth: options.auth } : {}), ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}) }),
});
