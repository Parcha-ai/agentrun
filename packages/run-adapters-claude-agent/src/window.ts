// Written for AgentRun.
import { answerReserve, resultsEnd } from '@parcha/agentrun-kernel/process';

/** The window the CLI compacts in by itself on a model of 1M tokens (its `auto`): it summarises at about 367,000 tokens. */
export const CLAUDE_AUTO_WINDOW = 400_000;

/** The models the CLI works on in 200,000 tokens, whatever their API takes: it opens their 1M only under a `[1m]` name. */
const SHORT_WINDOW = /\bclaude-(?:opus|sonnet)-4[.-]6\b/;
const SHORT_WINDOW_TOKENS = 200_000;

/**
 * The window a session on `model` works in, for a model that takes `window` tokens: the CLI is told to compact in it, and
 * the session's tool results are held to it. One number for both, so the CLI always summarises before results run out of
 * room. A model that takes less than the CLI's own window keeps its limit.
 */
export const claudeWindow = (model: string, window: number): number => Math.min(window, SHORT_WINDOW.test(model) ? SHORT_WINDOW_TOKENS : CLAUDE_AUTO_WINDOW);

/** The least window the CLI takes: it works in this one when told of a smaller one. */
const CLI_LEAST_WINDOW = 100_000;
/** What the CLI counts its percentage of in its least window: the window less the 20,000 tokens it keeps for a summary. */
const CLI_LEAST_USABLE = 80_000;

/**
 * Where the CLI must summarise on a window under its least one, as `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` says it; undefined
 * where its own point stands. Left to itself it would wait for 67,000 tokens, which a smaller window's results never
 * reach (resultsEnd): every later call would be answered with nothing. One reserve under that end, as summariseAt has it.
 */
export function compactPercent(window: number): number | undefined {
  if (window >= CLI_LEAST_WINDOW) return undefined;
  return Math.max(1, Math.floor((100 * (resultsEnd(window) - answerReserve(window))) / CLI_LEAST_USABLE));
}
