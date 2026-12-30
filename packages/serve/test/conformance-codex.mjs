// The harness conformance suite's Codex subject, through the runner: Codex's adapter (@parcha/agentrun-harness-codex)
// driven by the kernel's generic adapter loop (runner/adapter-loop.ts), the loop that drives pi and every CLI harness.
// Codex is the stand-in for its app-server (run-adapters-codex/test/fake-app-server.mjs: no binary, no network beyond
// loopback) with its model the provider's (FAKE_CODEX_MODEL=responses): each step goes through the session's model proxy,
// the runner's booking the one ledger, to a scripted Responses origin (its `fetch`), whose answer to a request is the
// script step the conversation has reached: the steps the model has taken so far, read from the request's own input, so a
// resumed run picks up at its step.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { strictOptions } from "./strict-options.mjs";

const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { facts } = await import("@parcha/agentrun-harness-codex/facts");
const { codexRunsCodeMode } = await import("@parcha/agentrun-harness-codex");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { productionCliHarness } = await import("./production-cli-adapter.mjs");

process.env.AGENTRUN_CODEX_STANDIN = "1";
const STAND_IN = fileURLToPath(new URL("../../run-adapters-codex/test/fake-app-server.mjs", import.meta.url));
export const MODEL = "gpt-test";

const sse = (events) => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const textOf = (item) => (typeof item?.content === "string" ? item.content : (item?.content ?? []).map((part) => part.text ?? "").join(""));

/** The steps the model has taken in `input` (Responses items): each call it made, each text it said. */
const stepsIn = (input) => input.filter((item) => item.type === "function_call" || item.role === "assistant").length;

/** A fetch that answers OpenAI's Responses API as `script` says, one step per request. Records every request body. */
export function scriptedResponses(script, requests = [], received) {
  return async (_url, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    requests.push(body);
    const input = body.input ?? [];
    // An interrupted response never becomes an assistant item on the Codex
    // rollout. Count the scripted request itself for cut-answer scenarios.
    const step = script.some((item) => item.cut) ? requests.length - 1 : stepsIn(input);
    const next = script[step];
    const usage = { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } };
    const done = { type: "response.completed", response: { id: `resp_${step}`, object: "response", status: "completed", usage } };
    if (next && "call" in next) {
      // Codex offers the host's tools as dynamic tools, each by its own name.
      const item = { type: "function_call", id: `fc_${step}`, call_id: `call_${step}`, name: next.call, arguments: JSON.stringify(next.args ?? {}), status: "completed" };
      return sse([{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } }, { type: "response.output_item.done", output_index: 0, item }, done]);
    }
    // The newest person message (a steer, once one was placed), and the newest call's output (on a resume, the one the
    // resume wrote into the rollout Codex resumed from: the model reads it back as it would any result).
    const lastPerson = [...input].reverse().find((item) => item.role === "user");
    // What the model was handed last, for a case's diagnostics (`received`).
    if (lastPerson) received?.({ text: textOf(lastPerson) });
    const lastResult = [...input].reverse().find((item) => item.type === "function_call_output");
    const resultText = (output) => (typeof output === "string" ? output : (output ?? []).map((part) => part.text ?? "").join(""));
    const text = next === undefined ? "" : "say" in next ? next.say : "sayLastResult" in next ? resultText(lastResult?.output) : textOf(lastPerson);
    // A cut step: the model stops at its output limit as it says it (OpenAI's incomplete answer, max_output_tokens).
    const end = next?.cut ? { type: "response.incomplete", response: { id: `resp_${step}`, object: "response", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage } } : done;
    return sse([{ type: "response.output_text.delta", item_id: `m_${step}`, output_index: 0, content_index: 0, delta: text }, end]);
  };
}

/** The suite's tools as the host's tools (HostTool): replay-safe or at most once, each calling the suite's own. */
export function hostTools(tools) {
  return Object.values(tools).map((tool) => ({
    name: tool.name,
    description: `The suite's ${tool.name} tool.`,
    inputSchema: { type: "object", properties: {} },
    replay: tool.replaySafe ? "safe" : "never",
    call: async (args, context) => ({ text: String(await tool.run(args ?? {}, context.signal)), ...(tool.images ? { images: tool.images } : {}), ...(tool.structured !== undefined ? { structured: tool.structured } : {}) }),
  }));
}

/** Every session this module's adapters opened and nobody closed yet: a crash case freezes its loop in-process, so that
 *  session's app-server and model proxy keep running; a test file closes these at its end. */
export const openSessions = new Set();
const harnesses = new Set();
const dirs = [];
export async function closeOpenSessions() {
  await Promise.all([...openSessions].map((session) => session.close().catch(() => undefined)));
  await Promise.all([...harnesses].map((harness) => harness.close().catch(() => undefined)));
  harnesses.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** `adapter` with each session it opens tracked in openSessions until closed. */
function tracked(adapter) {
  return {
    ...adapter,
    open: async (spec, io) => {
      const session = await adapter.open(spec, io);
      const close = session.close.bind(session);
      session.close = async () => {
        openSessions.delete(session);
        await close();
      };
      openSessions.add(session);
      return session;
    },
  };
}

/** The adapter loop's spec for the suite's setup: Codex as the runner's harnesses give it, its model through the
 *  session's proxy to the script, on the stand-in app-server. One sessions folder per loop: a resume on another runner
 *  opens the session from the run's journal. */
export function codexSpec(setup, options = {}) {
  strictOptions("codexSpec's setup", setup, ["script", "tools", "hooks", "agentId", "endOfRun", "received"]);
  strictOptions("codexSpec", options, ["fetch", "requests", "price"]);
  const { script, tools, hooks, agentId, endOfRun, received } = setup;
  const sessionsDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-codex-conformance-"));
  dirs.push(sessionsDir);
  return async () => {
    const harness = await productionCliHarness("codex", {
      model: MODEL,
      sessionsDir,
      fetch: options.fetch ?? scriptedResponses(script, options.requests, received),
      price: options.price ?? (() => 0),
      standIn: { command: process.execPath, args: [STAND_IN], env: { FAKE_CODEX_MODEL: "responses" } },
    });
    harnesses.add(harness);
    return {
      ...(agentId ? { agentId } : {}),
      ...(endOfRun ? { endOfRun } : {}),
      adapter: tracked(harness.adapter),
      facts,
      session: { key: "root", label: "root", system: ["Follow the script."], tools: hostTools(tools), context: "fresh" },
      input: "Follow the script.",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
      // Codex's own records are its resume log only: the loop keeps the run's visible record (its calls and messages).
      record: harness.record,
      hooks,
      gate: (call) => (tools[call.tool]?.ask ? "ask" : "allow"),
    };
  };
}

/** The subject the suite runs: Codex through the adapter loop. What its adapter declares (steer true,
 *  recoversCutAnswers 0): the suite derives the cases those rule out. Its run keeps a CLI's record (cliRecord), so a
 *  steer's row is taken once the model took it, and steer-placed-crash runs. The runner process the process cases start is no test runner, and
 *  the Codex stand-in runs only under one (its guard), so those cases cannot run on the stand-in. */
export const codexSubject = {
  name: "codex through the adapter loop",
  createLoop: (setup) => createAdapterLoop(codexSpec(setup), { restartLimit: MAX_RESTARTS }),
  facts,
  // Its model is one Codex runs no code mode for (a gateway's own id), so the host's codemode is offered and its cases run.
  ownCodemode: codexRunsCodeMode(MODEL),
  cliRecord: true,
  unsupported: {
    "crash-before-intent-process": "the Codex stand-in runs only under a test runner, and the conformance runner process is none (the in-process crash case covers the point)",
    "crash-after-intent-process": "the Codex stand-in runs only under a test runner, and the conformance runner process is none (the in-process crash case covers the point)",
    "stalled-past-lease-process": "the Codex stand-in runs only under a test runner, and the suite's runner child runs outside it",
  },
};
