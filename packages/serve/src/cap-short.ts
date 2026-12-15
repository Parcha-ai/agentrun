// A cap saved below what an agent's model needs for one more step and an answer: its every run wraps up at its first tool
// call (wrap-up.ts). The save says so, as a warning, and never refuses it (a cap is the person's call). The figure is the
// wrap-up's own (stepAndAnswerFor over the cap's requestFigures), priced before any run on the first request the agent's
// harness would send: its own base input (AdapterFacts.baseInputTokens, measured on its pinned build; pi's beside its
// adapter), the agent's prompt counted with o200k_base where its model's tokenizer is that (no count otherwise: 0, a
// floor), and the least output its harness's policy reads of that request's reasoning settings at the agent's effort.

import { o200kModel, o200kTokens, providerInputOverhead, type ProviderPolicy } from "@parcha/agentrun-kernel/host";
import { type CapModel, centsMoney, requestFigures } from "@parcha/agentrun-kernel/kernel/cap";
import { AGY_CLI, CLAUDE_CLI } from "./attach-clis.js";
import { harnessOf } from "./harness-table.js";
import { hostModel, type ModelRef, thinkingLevel } from "./model.js";
import { capBelowWarning, stepAndAnswerFor } from "./wrap-up.js";

/** What the warning reads of an agent's definition: its model, its thinking level, its instructions. */
export type CapShortRevision = { readonly model?: string; readonly thinking?: string; readonly instructions: string };

/** The model, policy, reasoning settings and base input of the first request `harness` would send for `revision` here;
 *  undefined when it cannot be said (the harness or its model does not run here: the save's other warnings say why). */
async function firstRequestOf(env: NodeJS.ProcessEnv, harness: string, revision: CapShortRevision): Promise<{ capModel: CapModel; policy: ProviderPolicy; reasoning: Record<string, unknown>; baseTokens: number } | undefined> {
  // The run's effort as a run without one of its own takes it (runs-over-store.ts prepareLaunch): its revision's thinking,
  // else the host's AGENT_THINKING; none, none (its harness's own default, of which nothing is known here).
  const level = thinkingLevel(revision.thinking) ?? thinkingLevel(env.AGENT_THINKING);
  const entry = harnessOf(env, harness);
  if (!entry) return undefined;
  if (entry.facts) {
    const facts = entry.facts;
    const { cliCapModel } = await import("./runner/cli-run-spec.js");
    const { thinkingFor } = await import("./adapters.js");
    const capModel = await cliCapModel({ ...entry, facts }, env, revision.model);
    return { capModel, policy: facts.policy({ model: capModel.id, tools: [] }), reasoning: effortBody(capModel.api, level ? thinkingFor(facts, level) : undefined), baseTokens: facts.baseInputTokens ?? 0 };
  }
  // An entry with no adapter facts is pi's (harness-table.ts): it runs in the run's process on its route, and its first
  // request's reasoning settings are the ones pi-ai builds for its session's model at that level.
  const { routeOf } = await import("./runner/model-route.js");
  const { capModelOf, PI_WIRES } = await import("./runner/adapter-run-spec.js");
  const { PI_BASE_INPUT_TOKENS, piReasoningOf, policyFor } = await import("./runner/adapters/pi.js");
  // A revision naming no model runs on its harness's own default (AGENT_MODEL_PI for pi), never the host's: routeOf
  // chooses with no harness named, so the id is resolved here first. A price goes with its id (model.ts harnessPrice).
  const route = await routeOf(revision.model ?? hostModel(env, "default", harness), env, "default", PI_WIRES);
  return { capModel: capModelOf(route), policy: await policyFor(route.provider, route.model, []), reasoning: await piReasoningOf(route, level), baseTokens: PI_BASE_INPUT_TOKENS };
}

/** The body a CLI harness's first request names its effort in, on `wire`, as its policy reads it: Responses'
 *  `reasoning.effort`, Gemini's `generationConfig.thinkingConfig.thinkingLevel`, Messages' `output_config.effort`. */
const effortBody = (wire: string, effort: string | undefined): Record<string, unknown> =>
  effort === undefined ? {} : wire === "openai-responses" ? { reasoning: { effort } } : wire === "gemini-generate" ? { generationConfig: { thinkingConfig: { thinkingLevel: effort.toUpperCase() } } } : { output_config: { effort } };

/**
 * The warning an agent saved with a cap of `capUsd` on `harness` reads when that cap is below what its model needs for one
 * more step and an answer (wrap-up.ts capBelowWarning), else undefined. Never throws: a model or route that cannot be
 * priced here says nothing (the save's other checks name it).
 */
export async function capShortOf(env: NodeJS.ProcessEnv, harness: string, revision: CapShortRevision, capUsd: number): Promise<string | undefined> {
  try {
    const first = await firstRequestOf(env, harness, revision);
    if (!first || first.capModel.plan || first.capModel.price === null) return undefined;
    const { capModel, policy } = first;
    const body = { model: capModel.id, ...first.reasoning };
    const least = policy.outputLeast?.(body);
    const effort = policy.effortOf?.(body);
    const prompt = o200kModel(capModel.id) ? await o200kTokens(revision.instructions) : 0;
    const figures = requestFigures({ kind: "model", id: "save", model: capModel, inputTokens: first.baseTokens + prompt, ...(typeof least === "number" ? { outputTokensLeast: least } : {}) });
    return capBelowWarning(capUsd, capModel.id, effort, stepAndAnswerFor(figures, (step0Usd) => step0Usd));
  } catch {
    return undefined;
  }
}

/** An agy pane run's first request as its pane sends it: on the model its pane's driver runs (pane-drivers.ts agyDriver:
 *  its launch's model, `launched`, else agy's choice for its revision's), on the pane's route (agyPricedRoute, as that
 *  driver prices it), at the level a pane runs agy's model at (agy-attach.ts AGY_PANE_LEVEL, whatever the revision says),
 *  its own base measured (AGY_PANE_BASE_INPUT_TOKENS, its tool prompt in it), and the title request it sends beside it
 *  (AGY_TITLE). Undefined when that model has no priced route here (the run's other checks name it). */
async function agyPaneFirst(env: NodeJS.ProcessEnv, revision: CapShortRevision, launched: ModelRef | undefined): Promise<{ capModel: CapModel; baseTokens: number; reasoning: Record<string, unknown>; title: { readonly baseInputTokens: number; readonly thinkingLevel: string } } | undefined> {
  const [{ agyModel }, { agyPricedRoute }, { routeOf }, { capModelOf, PI_WIRES }, { AGY_PANE_BASE_INPUT_TOKENS, AGY_PANE_LEVEL, AGY_TITLE }] = await Promise.all([import("./harness-agy.js"), import("./runner/pane-drivers.js"), import("./runner/model-route.js"), import("./runner/adapter-run-spec.js"), import("./runner/agy-attach.js")]);
  const chosen = launched ? { model: launched } : agyModel(env, revision.model, { route: true });
  if ("why" in chosen) return undefined;
  const { provider, priced } = await agyPricedRoute(env, chosen.model, (named) => routeOf(named, env, "default", PI_WIRES));
  if (!priced) return undefined;
  return { capModel: capModelOf({ ...priced, model: provider.modelId }), baseTokens: AGY_PANE_BASE_INPUT_TOKENS, reasoning: effortBody("gemini-generate", AGY_PANE_LEVEL), title: AGY_TITLE };
}

/** A run's start refused for its model budget (shareShortOf): the refusal's words, and its two figures as numbers, the
 *  budget the run had for model requests and the least one first request needs (whole cents, rounded up), for a caller
 *  that says them in its own words. */
export type ShareShort = { readonly message: string; readonly modelUsd: number; readonly leastUsd: number };

/**
 * The refusal a run started with `modelUsd` for its model requests reads when its harness shares a turn's output
 * (ProviderPolicy.outputShare: agy's) and that budget cannot pay for one first request at the share's least output: the
 * cap would refuse that request at its first step, so the run is refused at its start, in these words. Else undefined.
 * The first request's input is what is known of it: its harness's own base (AdapterFacts.baseInputTokens, where it has
 * one measured), the agent's prompt and the run's `input` (none in a pane, which never sends it), counted with o200k_base where its model's tokenizer is that
 * and otherwise by their UTF-8 bytes (the cap's own bound for such a model, port.ts inputBound), and the tool prompt its
 * provider adds. It is a floor of what the cap measures, so a run refused here is one the cap would refuse.
 * On a run with rates (`rateOf`, its limits' rateOfLimits), `modelUsd` is the host's dollars, and the request is priced at
 * its model's provider's rate, as the cap prices it.
 * Never throws: a model or route that cannot be priced here says nothing (the run's other checks name it).
 */
export async function shareShortOf(env: NodeJS.ProcessEnv, harness: string, revision: CapShortRevision, modelUsd: number, input = "", rateOf?: (provider: string | undefined) => number, pane?: string, launched?: ModelRef): Promise<ShareShort | undefined> {
  // A pane never sends the run's input: the person types its first prompt into it later. None is counted for one.
  if (pane !== undefined) input = "";
  // A run in a Claude Code pane sends its requests through Claude Code, whatever its agent's harness: checked as its pane
  // sends its first prompt (claudePaneShortOf).
  if (pane === CLAUDE_CLI) return claudePaneShortOf(env, revision, modelUsd, rateOf, launched);
  try {
    // A run in an agy pane sends its requests through agy, whatever its agent's harness (a pi agent can run in one): its
    // first request is agy's, priced as its pane sends it (agyPaneFirst), on the pane's route, its own base measured.
    const found = await firstRequestOf(env, pane === AGY_CLI ? AGY_CLI : harness, revision);
    const share = found?.policy.outputShare;
    if (!found || !share) return undefined;
    // On the model the pane runs (`launched`: its launch's, as the server resolves it); one that cannot be priced as the
    // pane sends it says nothing here, never another model's figure.
    const agyPane = pane === AGY_CLI ? await agyPaneFirst(env, revision, launched) : undefined;
    if (pane === AGY_CLI && !agyPane) return undefined;
    const first = agyPane ? { ...found, capModel: agyPane.capModel, baseTokens: agyPane.baseTokens, reasoning: agyPane.reasoning } : found;
    if (first.capModel.plan || first.capModel.price === null) return undefined;
    const { capModel } = first;
    const text = `${revision.instructions}\n${input}`;
    const words = o200kModel(capModel.id) ? await o200kTokens(text) : Buffer.byteLength(text, "utf8");
    // The provider's tool prompt, which a measured pane base already holds.
    const prompt = words + (agyPane ? 0 : providerInputOverhead(capModel.api, { tools: true, images: [], model: capModel.id }));
    // Its model at the share's own ceiling (kernel/cap port.ts sharedOutput), so the least is never clamped below it.
    const model = capModel.outputCeiling !== null && capModel.outputCeiling < share.most ? { ...capModel, outputCeiling: share.most } : capModel;
    // Its least output: the share's, or its policy's for that first request where that is more (agy's answer and its
    // thinking level's allowance, none of its thinking seen yet), as the cap sizes it (kernel/cap port.ts sharedOutput).
    const policyLeast = first.policy.outputLeast?.({ model: capModel.id, ...first.reasoning });
    const least = Math.min(Math.max(share.least, typeof policyLeast === "number" && Number.isSafeInteger(policyLeast) ? policyLeast : 0), share.most);
    const rate = rateOf ? { rate: rateOf(capModel.chargedBy) } : {};
    const turnUsd = requestFigures({ kind: "model", id: "start", model, inputTokens: first.baseTokens + prompt, outputAsked: least, outputTokensLeast: least, ...rate })?.leastUsd;
    // Beside it, an agy pane's title request (sent with the first prompt), held at its own least (proxy.ts sideShareOf).
    const titleLeast = agyPane ? first.policy.outputLeast?.({ model: capModel.id, generationConfig: { thinkingConfig: { thinkingLevel: agyPane.title.thinkingLevel } } }) : undefined;
    const titleUsd = agyPane && typeof titleLeast === "number" ? requestFigures({ kind: "model", id: "title", model, inputTokens: agyPane.title.baseInputTokens + Buffer.byteLength(input, "utf8"), outputAsked: titleLeast, outputTokensLeast: titleLeast, ...rate })?.leastUsd : 0;
    const needUsd = turnUsd === undefined || titleUsd === undefined ? undefined : turnUsd + titleUsd;
    if (needUsd === undefined || modelUsd >= needUsd) return undefined;
    const tokens = least.toLocaleString("en-US");
    const leastUsd = Math.ceil(needUsd * 100) / 100;
    const need = centsMoney(leastUsd);
    const message = agyPane
      ? `This run's budget for model requests (${centsMoney(modelUsd)}) cannot pay for its first prompt on ${capModel.id}: agy sends it with room for at least ${tokens} output tokens, beside its title request, which costs up to ${need} there. Give the run at least ${need} for model requests.`
      : `This run's budget for model requests (${centsMoney(modelUsd)}) cannot pay for one request on ${capModel.id}: each of ${harness}'s requests is sent with room for at least ${tokens} output tokens, which costs up to ${need} there. Give the run at least ${need} for model requests.`;
    return { message, modelUsd, leastUsd };
  } catch {
    return undefined;
  }
}

/** Whether two URLs name one origin (a malformed one names none). */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * The refusal a Claude Code pane run started with `modelUsd` for its model requests reads when that budget cannot pay
 * for its first prompt as its pane sends it, else undefined. Its pane sends the first prompt as two requests on the
 * run's model: the turn's request, with Claude Code's own system prompt and tools, the pane's MCP tools and what the pane
 * appends to its system prompt (claude-attach.ts claudeTold, the agent's instructions in it), and its title request
 * beside it. Claude Code's model on the route its pane's driver runs (pane-drivers.ts claudeDriver: its launch's model,
 * `launched`, else its revision's, on Anthropic's Messages), priced as that driver prices it (capModelOf). Each request
 * at its least, its input as the cap bounds it, by its bytes (CLAUDE_PANE_BASE_INPUT_BYTES and CLAUDE_PANE_TITLE, measured
 * on the pinned CLI and kept under it): a floor of what the cap measures, with the person's words (typed into the pane
 * later, never the run's input) and the pane's working directory left out. On the origin whose own count the proxy asks
 * (the policy's countInput: Anthropic's), the turn's input is bounded at that count, unknown before it is sent: the turn
 * is counted at its least output alone there. The title, which offers no tool, is never counted (the policy's `answers`)
 * and keeps its bytes. The title is counted beside the turn: the
 * cap gives it what is left first, and the turn's request, which then waits for it to settle, is judged beside what it
 * spent. A cap below this would start a pane whose first prompt the cap refuses. A Claude Code that sends no title for a
 * prompt needs less. On a run with rates (`rateOf`), priced at its model's provider's rate, as the cap prices it.
 * Never throws: a model or route that cannot be priced here (none, or a person's plan) says nothing.
 */
async function claudePaneShortOf(env: NodeJS.ProcessEnv, revision: CapShortRevision, modelUsd: number, rateOf: ((provider: string | undefined) => number) | undefined, launched: ModelRef | undefined): Promise<ShareShort | undefined> {
  try {
    const [{ routeOf }, { capModelOf, modelAskOf }, { CLAUDE_PANE_BASE_INPUT_BYTES, CLAUDE_PANE_TITLE, claudePanePolicy, claudeTold }] = await Promise.all([import("./runner/model-route.js"), import("./runner/adapter-run-spec.js"), import("./runner/claude-attach.js")]);
    const route = await routeOf(modelAskOf(launched, revision.model), env, "default", ["anthropic-messages"]);
    const capModel = capModelOf(route);
    if (capModel.plan || capModel.price === null) return undefined;
    const policy = await claudePanePolicy(route, []);
    // Each request's least output, as the pane's policy reads it: a turn that thinks adaptively takes no thinking budget,
    // nor does a title, which does not think.
    const least = policy.outputLeast?.({ model: capModel.id });
    if (typeof least !== "number" || !Number.isSafeInteger(least)) return undefined;
    const counted = policy.countInput !== undefined && sameOrigin(policy.countInput.origin, route.provider.origin);
    const told = Buffer.byteLength(claudeTold("", revision.instructions || undefined), "utf8");
    const rate = rateOf ? { rate: rateOf(capModel.chargedBy) } : {};
    const figure = (id: string, inputTokens: number) => requestFigures({ kind: "model", id, model: capModel, inputTokens, outputAsked: least, outputTokensLeast: least, ...rate })?.leastUsd;
    const turnUsd = figure("start", counted ? 0 : CLAUDE_PANE_BASE_INPUT_BYTES + told);
    const titleUsd = figure("title", CLAUDE_PANE_TITLE.baseInputBytes);
    if (turnUsd === undefined || titleUsd === undefined || modelUsd >= turnUsd + titleUsd) return undefined;
    const leastUsd = Math.ceil((turnUsd + titleUsd) * 100) / 100;
    const need = centsMoney(leastUsd);
    const message = `This run's budget for model requests (${centsMoney(modelUsd)}) cannot pay for its first prompt on ${capModel.id}: Claude Code sends it with its own system prompt and tools and room for at least ${least.toLocaleString("en-US")} output tokens, beside its title request, which costs up to ${need} there. Give the run at least ${need} for model requests.`;
    return { message, modelUsd, leastUsd };
  } catch {
    return undefined;
  }
}
