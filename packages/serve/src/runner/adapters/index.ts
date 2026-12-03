// The harnesses the runner's loop factory runs, by the launch's harness name: the runner reads the run's launch at its
// claim, maps it to what every adapter is given (HarnessLaunch), and asks resolveHarness(launch.harness) for the harness's
// adapter and who keeps the run's visible record. pi keeps its own (its tasks and entries); a CLI harness's own records
// are resume log only, so the loop keeps its record (record: "loop"). A CLI package is loaded when its harness is first
// asked for, as serve loads it today (it may install on first use).
import type { AgentAdapter, Wire } from "@parcha/agentrun-kernel";
import { LOCAL_MODEL_STALL_MS } from "@parcha/agentrun-kernel/host";
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { facts as codexFacts } from "@parcha/agentrun-harness-codex/facts";
import type { AdapterRun } from "../adapter-loop.js";
import type { HeldRedact } from "../redact.js";
import { facts as openCodeFacts } from "../../harness-opencode/facts.js";
import { harnessOf, ON_TABLE } from "../../harness-table.js";
import { piAdapter, type PiAdapterOptions } from "./pi.js";
import type { KeyWatch } from "../../key-refusals.js";

/** What every adapter is given for one claim, from the run's launch. */
export interface HarnessLaunch {
  /** The claim's run: its Harness on the run's journal (pi adds its turns to it). */
  readonly run: AdapterRun;
  /** The model the run asks for, as the launch names it. */
  readonly model: string;
  /** Where the session's model proxy forwards: the provider's origin, its credential (asked for when a request leaves)
   *  and any headers the launch's provider takes; `api`, the wire it speaks (pi's proxy policy and client follow it; a CLI
   *  harness speaks its own, AdapterFacts.wire). Absent: Anthropic's Messages. */
  readonly provider: { readonly api?: Wire; readonly origin: string; readonly credential: () => string | Promise<string>; readonly headers?: Readonly<Record<string, string>>; readonly auth?: "bearer" | "x-api-key"; readonly watch?: KeyWatch };
  /** The price of a request's usage, for the proxy's booking (the runner's one ledger). */
  readonly price?: (model: string, usage: never) => number | null;
  /** Where a CLI session keeps its private directory (its HOME and the CLI's own files), one per session key. */
  readonly sessionsDir: string;
  /** The proxy's upstream fetch (a test's scripted origin). */
  readonly fetch?: typeof fetch;
  /** The model runs on this machine (the route's `local`: an Ollama model): the harness and its session proxy wait longer
   *  on its silent stream. */
  readonly local?: boolean;
  /** The runner's one redactor (LoopDeps.redact), holding the keys the claim opens: pi's session proxy cuts a provider's
   *  error with it before pi has it. */
  readonly redact: HeldRedact;
}

/** A harness the runner runs. */
export interface RunnerHarness {
  /** Who keeps the run's visible record: absent, the adapter; "loop", the adapter loop (AdapterRunSpec.record). */
  readonly record?: "loop";
  /** The harness's adapter for one claim. `extra`: options of the harness's own, passed on as given (a test's stand-in
   *  CLI and scripted SDK). */
  adapter(launch: HarnessLaunch, extra?: Readonly<Record<string, unknown>>): Promise<AgentAdapter>;
}

type ClaudePackage = { LOCAL_STREAM_IDLE_MS: number; claudeAgentAdapter(options: Record<string, unknown>): AgentAdapter; verifyClaudeAgentCliAsync(path: string | undefined): Promise<unknown>; claudeAgentExecutable(): string | undefined };
const CLAUDE_PACKAGE = "@parcha/agentrun-harness-claude";
type CodexPackage = { LOCAL_STREAM_IDLE_MS: number; codexAdapter(options: Record<string, unknown>): AgentAdapter; verifyCodexAsync(found?: { path: string; packageVersion?: string }): Promise<unknown> };
const CODEX_PACKAGE = "@parcha/agentrun-harness-codex";

/** pi's options for a launch: the launch's model, provider, price and fetch, then `extra` (pi's own, as the run's spec gives
 *  them), its redactor the launch's. A local model says nothing while it loads or reads a long prompt: the session's
 *  proxy waits it out (LOCAL_MODEL_STALL_MS), as the CLIs do (their LOCAL_STREAM_IDLE_MS). */
export function piOptionsOf(launch: HarnessLaunch, extra: Readonly<Record<string, unknown>> = {}): PiAdapterOptions {
  return {
    run: launch.run,
    model: launch.model,
    provider: { api: launch.provider.api ?? "anthropic-messages", origin: launch.provider.origin, credential: launch.provider.credential, ...(launch.provider.headers ? { headers: launch.provider.headers } : {}), ...(launch.provider.auth ? { auth: launch.provider.auth } : {}), ...(launch.provider.watch ? { watch: launch.provider.watch } : {}) },
    ...(launch.price ? { price: launch.price } : {}),
    ...(launch.fetch ? { fetch: launch.fetch } : {}),
    ...(launch.local ? { stallMs: LOCAL_MODEL_STALL_MS } : {}),
    ...(extra as Partial<PiAdapterOptions>),
    redact: launch.redact,
  };
}

/** Every harness the runner runs, by name. */
export const RUNNER_HARNESSES: Readonly<Record<string, RunnerHarness>> = {
  pi: {
    // `extra`: pi's own options (PiAdapterOptions), as the run's spec gives them (adapter-run-spec.ts): its extensions,
    // tools, tiers, and the route's whole provider over the launch's. Its redactor is the launch's, typed.
    adapter: async (launch, extra = {}) => piAdapter(piOptionsOf(launch, extra)),
  },
  [claudeFacts.id]: {
    record: "loop",
    adapter: async (launch, extra = {}) => {
      const claude = (await import(CLAUDE_PACKAGE)) as ClaudePackage;
      // The CLI the adapter checks, checked first off the event loop: a pass is kept, and the adapter's own check answers
      // from it; a failure is the adapter's to report (warm).
      if (!extra.standIn) await claude.verifyClaudeAgentCliAsync((extra.cliPath as string | undefined) ?? claude.claudeAgentExecutable());
      return claude.claudeAgentAdapter({
        model: launch.model,
        provider: { origin: launch.provider.origin, credential: launch.provider.credential, ...(launch.provider.headers ? { headers: launch.provider.headers } : {}) },
        ...(launch.price ? { price: launch.price } : {}),
        ...(launch.fetch ? { fetch: launch.fetch } : {}),
        // A local model says nothing while it loads, reads its prompt or thinks: the CLI waits it out. A paid route's hung
        // stream keeps the CLI's own limit, so it holds the run's slot and its cap no longer than that.
        ...(launch.local ? { streamIdleMs: claude.LOCAL_STREAM_IDLE_MS } : {}),
        sessionsDir: launch.sessionsDir,
        ...extra,
      });
    },
  },
  [codexFacts.id]: {
    record: "loop",
    adapter: async (launch, extra = {}) => {
      const codex = (await import(CODEX_PACKAGE)) as CodexPackage;
      // Its binary checked first off the event loop, as claude-agent's CLI is (warm): a failure is the adapter's to report.
      if (!extra.standIn) await codex.verifyCodexAsync(extra.binary as { path: string; packageVersion?: string } | undefined).catch(() => undefined);
      // Codex's provider is its origin and credential, as serve gives it today (adapters.ts, codexOf): no headers.
      return codex.codexAdapter({
        model: launch.model,
        provider: { origin: launch.provider.origin, credential: launch.provider.credential },
        ...(launch.price ? { price: launch.price } : {}),
        ...(launch.fetch ? { fetch: launch.fetch } : {}),
        // A local model says nothing while it loads or reads a long prompt: Codex waits it out, as claude-agent's CLI does.
        ...(launch.local ? { streamIdleMs: codex.LOCAL_STREAM_IDLE_MS } : {}),
        sessionsDir: launch.sessionsDir,
        ...extra,
      });
    },
  },
  [openCodeFacts.id]: {
    record: "loop",
    adapter: async (launch, extra = {}) => {
      // OpenCode's adapter is serve's own (its pinned binary is checked when the adapter is made); loaded when first asked.
      const { openCodeAdapter, verifyOpenCodeAsync } = await import("../../harness-opencode/index.js");
      // Its binary checked first off the event loop, as codex's is (warm): a failure is the adapter's to report.
      if (!extra.standIn) await verifyOpenCodeAsync().catch(() => undefined);
      return openCodeAdapter({
        model: launch.model,
        provider: { origin: launch.provider.origin, credential: launch.provider.credential },
        ...(launch.price ? { price: launch.price as never } : {}),
        ...(launch.fetch ? { fetch: launch.fetch } : {}),
        sessionsDir: launch.sessionsDir,
        ...extra,
      });
    },
  },
};

/** The harness the launch names, as `env`'s harness table has it (harness-table.ts harnessOf): a built-in one's runner is
 *  the runner's own (RUNNER_HARNESSES), one a harness module adds (and Goose) brings its own (HarnessEntry.runner), and any
 *  other entry with facts and an adapter (Cursor's: harness-loops.ts cliRunSpecFromLaunch builds the run from the entry) is
 *  run from the table (harness-table.ts ON_TABLE, the modules' runner too). Undefined when the table has none by that name. `env`:
 *  the run's environment (this process's when not given). */
export function resolveHarness(harness: string, env: NodeJS.ProcessEnv = process.env): RunnerHarness | undefined {
  const entry = harnessOf(env, harness);
  if (!entry) return undefined;
  return entry.runner ?? (Object.prototype.hasOwnProperty.call(RUNNER_HARNESSES, harness) ? RUNNER_HARNESSES[harness] : entry.facts && entry.adapter ? ON_TABLE : undefined);
}
