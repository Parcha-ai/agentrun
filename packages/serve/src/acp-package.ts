// The ACP harnesses' package (@parcha/agentrun-harness-acp: Goose's adapter, its pin and its facts), loaded here alone, by
// name, when serve first asks for it. Serve depends on it, so it is beside serve wherever serve is installed; a serve
// installed without it (an older release, from before it was published) runs, and its harness table has no goose row.
// A leaf: the harness table's own imports (adapter-facts.ts) read it in any import order.
import { createRequire } from "node:module";
import type { AdapterFacts, AgentAdapter } from "@parcha/agentrun-kernel";
import type { AcpRecipe } from "@parcha/agentrun-harness-acp";

export const ACP_PACKAGE = "@parcha/agentrun-harness-acp";

/** One platform's release of an ACP agent, as the pin holds it (the package's AcpArchivePin). */
export type AcpRelease = { readonly url: string; readonly format: string; readonly sha256: string; readonly cmd: string; readonly binarySha256?: string; readonly treeSha256?: string };
/** A pinned release of an ACP agent (the package's AcpBinaryPin). */
export type AcpPin = { readonly id: string; readonly version: string; readonly archives: Readonly<Partial<Record<string, AcpRelease>>> };
/** One platform's Grok Build (the package's GrokRelease): the binary, and the runtime it unpacks where that was measured. */
export type GrokRelease = { readonly url: string; readonly size: number; readonly sha256: string; readonly runtime?: { readonly hash: string; readonly treeSha256: string; readonly nodeSha256: string } };
/** Grok Build's pin (the package's GrokPin). */
export type GrokPin = { readonly id: string; readonly version: string; readonly releases: Readonly<Partial<Record<string, GrokRelease>>> };

/** What serve reads of the package. */
export type AcpPackage = {
  /** Whether a turn's error says its model's service did not answer. Absent from a package older than it. */
  readonly saysNotAnswering?: (error: string) => boolean;
  readonly gooseFacts: AdapterFacts;
  readonly GOOSE_PIN: AcpPin;
  readonly GOOSE_INSTALL: string;
  readonly GOOSE_NOT_INSTALLED: string;
  readonly cursorFacts: AdapterFacts;
  readonly CURSOR_PIN: AcpPin;
  /** Antigravity's agy: its facts, pin, install line, not-installed code, the gateway's Gemini models it runs (the first
   *  its default) and its adapter. Absent from a package older than it. */
  readonly agyFacts?: AdapterFacts;
  readonly AGY_PIN?: AcpPin;
  readonly AGY_INSTALL?: string;
  readonly AGY_NOT_INSTALLED?: string;
  readonly AGY_MODELS?: readonly string[];
  agyAdapter?(options: Record<string, unknown>): AgentAdapter;
  /** Muse Code: its facts, pin, install line, not-installed code, the gateway's Meta models it runs (the first its
   *  default) and its adapter. Absent from a package older than it. */
  readonly museFacts?: AdapterFacts;
  readonly MUSE_PIN?: AcpPin;
  readonly MUSE_INSTALL?: string;
  readonly MUSE_NOT_INSTALLED?: string;
  readonly MUSE_MODELS?: readonly string[];
  museAdapter?(options: Record<string, unknown>): AgentAdapter;
  /** Grok Build: its facts, pin, install line, not-installed code and default model, the install that lays its runtime
   *  from its binary, that runtime's digest and check, and its adapter. Absent from a package older than it. */
  readonly grokFacts?: AdapterFacts;
  readonly GROK_PIN?: GrokPin;
  readonly GROK_INSTALL?: string;
  readonly GROK_NOT_INSTALLED?: string;
  readonly GROK_DEFAULT_MODEL?: string;
  installGrok?(options: { binary: string; release: GrokRelease; into: string }): Promise<{ binary: string; runtime: string }>;
  checkGrokRuntime?(dir: string, release: GrokRelease): Promise<void>;
  grokAdapter?(options: Record<string, unknown>): AgentAdapter;
  readonly CURSOR_INSTALL: string;
  readonly CURSOR_CODES: { readonly headlessDisabled: string; readonly notInstalled: string };
  readonly CURSOR_LIMITS: { readonly maxTurns: number; readonly maxToolCalls: number };
  cursorCard(limits: { readonly maxTurns: number; readonly maxToolCalls: number }): string;
  cursorAdapter(options: Record<string, unknown>): AgentAdapter;
  /** Cursor's recipe for a run: its launcher, the run's limits, and its model (none: Cursor's own default). */
  cursorRecipe(options: { command: string; limits: { readonly maxTurns: number; readonly maxToolCalls: number }; model?: string }): AcpRecipe;
  /** The folder Cursor was installed into, from its launcher's path and the pin's `cmd`; undefined when it is not there. */
  cursorRootOf(binary: string, cmd: string): string | undefined;
  /** The recipes the package ships whole, by name (Google Antigravity's), and the file of each: absent from a package
   *  older than them. */
  readonly BUNDLED_RECIPES?: readonly string[];
  bundledRecipePath?(name: string): string | undefined;
  /** The form a model id an ACP agent lists takes (Cursor's `gpt-5.4-nano[reasoning=medium]` among them). */
  readonly MODEL_ID: RegExp;
  /** The forms a recipe's allowFile may take (`goose-permission`). */
  readonly ALLOW_FILE_FORMS: readonly string[];
  /** What is wrong with a recipe's announces field, and with a title tie without it, each in words. */
  announcesProblems(announces: unknown, permissionTie: unknown): string[];
  /** The form a sign-in method's id an ACP agent lists takes (`gemini-api-key`): a recipe's keyMethod is checked by it. */
  readonly AUTH_METHOD: RegExp;
  acpPlatform(): string | undefined;
  /** `pin`'s release for `platform` (default this host's) with its binary's digest, and its tree's when `tree`; undefined
   *  where none is pinned so. */
  pinnedRelease(pin: AcpPin, platform?: string, tree?: boolean): (AcpRelease & { readonly binarySha256: string }) | undefined;
  gooseAdapter(options: Record<string, unknown>): AgentAdapter;
  /** Any ACP agent's adapter, from its recipe (a harness module's, harness-table.ts acpEntry). */
  acpAdapter(options: Record<string, unknown>): AgentAdapter;
  /** The model proxy on Anthropic's Messages, Goose's policy (a recipe's under harness-check). */
  gooseProxy(options: Record<string, unknown>): (session: unknown) => Promise<{ env: Record<string, string>; close(): Promise<void>; admit?(pid: number): void }>;
  verifyPinnedBinary(path: string, sha256: string): void;
  verifyPinnedBinaryAsync(path: string, sha256: string): Promise<void>;
  treeDigest(root: string): Promise<string>;
  verifyPinnedTree(root: string, sha256: string): Promise<void>;
};

const requireHere = createRequire(import.meta.url);
let loaded: AcpPackage | null | undefined;

/** serve's one debug switch for the ACP adapter, AGENTRUN_LOG=debug, read as each adapter is made: it logs each call the
 *  agent announces, by its ids and names only (the package's AcpHarnessOptions.debug). Serve owns the variable, so the
 *  package never reads it. */
const debugOption = (): { debug?: true } => (process.env.AGENTRUN_LOG === "debug" ? { debug: true } : {});

/** `pkg` with each adapter factory it exports (every function named `...Adapter`: acpAdapter, gooseAdapter,
 *  cursorAdapter) handed serve's debug switch at each call. Here, where serve loads the package, so no place that builds
 *  an ACP agent's adapter has to remember it. */
function withDebug(pkg: AcpPackage): AcpPackage {
  const made: Record<string, unknown> = { ...pkg };
  for (const [name, value] of Object.entries(pkg)) {
    if (typeof value !== "function" || !name.endsWith("Adapter")) continue;
    const factory = value as (options: Record<string, unknown>) => AgentAdapter;
    made[name] = (options: Record<string, unknown>) => factory({ ...options, ...debugOption() });
  }
  return Object.freeze(made) as AcpPackage;
}

/** The package's harness facts alone (its `harness-facts` entry): what the harness table lists at load. */
export type AcpFacts = Pick<AcpPackage, "gooseFacts" | "cursorFacts" | "agyFacts" | "museFacts" | "grokFacts" | "saysNotAnswering">;
let facts: AcpFacts | null | undefined;

/** The ACP harnesses' facts, or undefined where the package is not installed beside serve: from its `harness-facts`
 *  entry, so a process that lists the harnesses (a run's own, through the harness table) loads no adapter. The whole
 *  package where it is already loaded, or where it is older than that entry. */
export function acpFacts(): AcpFacts | undefined {
  if (facts === undefined) {
    let entry = true;
    try {
      requireHere.resolve(`${ACP_PACKAGE}/harness-facts`);
    } catch {
      entry = false;
    }
    facts = loaded === undefined && entry ? (requireHere(`${ACP_PACKAGE}/harness-facts`) as AcpFacts) : (acpPackage() ?? null);
  }
  return facts ?? undefined;
}

/** The package, or undefined where it is not installed beside serve. Only its absence is: a package that is there and
 *  fails to load throws. Its adapter factories take serve's debug switch (withDebug). */
export function acpPackage(): AcpPackage | undefined {
  if (loaded === undefined) {
    let found = true;
    try {
      requireHere.resolve(ACP_PACKAGE);
    } catch {
      found = false;
    }
    loaded = found ? withDebug(requireHere(ACP_PACKAGE) as AcpPackage) : null;
  }
  return loaded ?? undefined;
}
