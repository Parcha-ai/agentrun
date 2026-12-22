// Each adapter harness's facts (AdapterFacts), as its package states them, in the order the harnesses are offered: a
// leaf, beside wires.ts, so a module the harness table itself imports (model.ts' key rows) reads them in any import
// order, never naming a harness.
import type { AdapterFacts } from "@parcha/agentrun-kernel";
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { facts as codexFacts } from "@parcha/agentrun-harness-codex/facts";
import { facts as openCodeFacts } from "./harness-opencode/facts.js";
import { acpFacts } from "./acp-package.js";

/** The adapter harnesses' facts: claude-agent's, codex's and opencode's, the built-in harnesses the API names (HARNESSES). */
export const ADAPTER_FACTS: readonly AdapterFacts[] = Object.freeze([claudeFacts, codexFacts, openCodeFacts]);

/** Goose's facts (its package's harness-facts entry, acp-package.ts acpFacts), or undefined where that package is not
 *  beside serve: then the table has no goose row. Goose is listed only while its owner has installed it, so it is not
 *  one of HARNESSES. */
export const GOOSE_FACTS: AdapterFacts | undefined = acpFacts()?.gooseFacts;

/** Cursor's facts (the same package's), or undefined where it is not beside serve. Listed, as Goose is, only while its
 *  owner has installed it; billed to the owner's Cursor plan (its wire `plan`), never to a model key of ours. */
export const CURSOR_FACTS: AdapterFacts | undefined = acpFacts()?.cursorFacts;

/** Antigravity's agy facts (the same package's), or undefined where it is not beside serve or is older than agy. Listed,
 *  as Goose is, only while its owner has installed it; its model a Gemini model of serve's gateway, or with none one
 *  OpenRouter serves (on the route). */
export const AGY_FACTS: AdapterFacts | undefined = acpFacts()?.agyFacts;

/** Muse Code's facts (the same package's), or undefined where it is not beside serve or is older than Muse. Listed, as
 *  agy is, only while its owner has installed it; its model a Meta model of serve's gateway alone. */
export const MUSE_FACTS: AdapterFacts | undefined = acpFacts()?.museFacts;
/** Grok Build's facts (the same package's), or undefined where it is not beside serve or is older than Grok. Listed, as
 *  agy is, only while its owner has installed it; its model any one serve's gateway lists. */
export const GROK_FACTS: AdapterFacts | undefined = acpFacts()?.grokFacts;

// A harness's facts by id are its table entry's (harness-table.ts factsOf), so a module's harness is read as a built-in is.
