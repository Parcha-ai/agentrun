// What answers an agent that changes harness (learn-harness-carry.test.mjs), no key and no network: a loopback model
// gateway (fixtures/faux-gateway.mjs, `gatewayAnswers`) for pi and for every learned workflow's model node, and a faux
// harness (`script`, fixtures/faux-table.mjs) for claude-agent and codex, whose session proxy reaches the same gateway.
// Every job answers ANSWER, whatever its harness; a learned workflow's model node submits the same answer, so a replay
// or an audit of it agrees with the agent; a compile turn answers COMPILED (faux-learn.mjs). Each CLI job's
// instructions and tools are noted as one JSON line in the file SEEN_ENV names, as the harness's session opens; pi's are
// the gateway's requests.
import { appendFileSync, existsSync } from "node:fs";
import { askedForCompile } from "../../dist/learn/compile.js";
import { COMPILED } from "./faux-learn.mjs";

export const SEEN_ENV = "AGENTRUN_TEST_CARRY_SEEN";
/** The agent's answer, and its learned workflow's (COMPILED serves its node's `answer` field). */
export const ANSWER = "Job answer.";
const args = { query: "compare" };
const paid = "mcp__fake__paid";
const compiled = COMPILED.replace(/^\{.+\}$/m, json => {
  const flow = JSON.parse(json);
  flow.schemas.Any = {};
  flow.root = { node: "chain", steps: [{ node: "call", label: "lookup", via: "tool", tool: "mcp:fake/paid", args, out: "Any", as: "lookup", deadline_s: 60 }, flow.root] };
  return JSON.stringify(flow);
});

const textOf = (value) => (typeof value === "string" ? value : Array.isArray(value) ? value.map((part) => (typeof part?.text === "string" ? part.text : "")).join("") : "");
/** A gateway request's system text: Responses' instructions and system or developer input, Messages' system. */
export const systemOfBody = (body) => [
  typeof body?.instructions === "string" ? body.instructions : "",
  textOf(body?.system),
  ...[...(body?.input ?? []), ...(body?.messages ?? [])].filter((item) => item?.role === "system" || item?.role === "developer").map((item) => textOf(item.content)),
].filter(Boolean).join("\n");
/** A gateway request's last user text. */
const lastUserOf = (body) => textOf([...(body?.input ?? []), ...(body?.messages ?? [])].filter((item) => item?.role === "user").at(-1)?.content);
/** Whether the request offers `name` as a tool (Responses' and Messages' shapes alike). */
const offers = (body, name) => (body?.tools ?? []).some((tool) => (tool?.name ?? tool?.function?.name) === name);
const answered = (body) => [...(body?.input ?? []), ...(body?.messages ?? [])].some((item) => item?.type === "function_call_output" || (Array.isArray(item?.content) && item.content.some((part) => part?.type === "tool_result")));

/** Whether a gateway request is a job's own turn: no learned node's (it offers submit), no compile turn. */
export const isJob = (body) => !answered(body) && !offers(body, "submit") && !askedForCompile(lastUserOf(body));

/** The gateway's answers (startFauxGateway's options): a node's submit of ANSWER, a compile turn's COMPILED, else ANSWER. */
export const gatewayAnswers = {
  call: ({ body }) => answered(body) ? undefined : offers(body, "submit") ? { name: "submit", input: { value: { answer: ANSWER } } } : offers(body, paid) ? { name: paid, input: args } : undefined,
  text: ({ body }) => (offers(body, "submit") ? "Done." : askedForCompile(lastUserOf(body)) ? COMPILED : ANSWER),
};

/** As a faux harness (claude-agent and codex): the job's answer, then the compile turn's, when one is asked. */
export function script(spec) {
  const file = process.env[SEEN_ENV];
  if (file) appendFileSync(file, `${JSON.stringify({ system: spec.system.join("\n"), tools: spec.tools.map(({ name, description }) => ({ name, description: description ?? "" })) })}\n`);
  const calls = file && existsSync(`${file}.look`) ? [] : [{ call: paid, args, usd: 0.001 }];
  return [...calls, { say: ANSWER, usd: 0.001 }, { end: true, usd: 0.001 }, { say: compiled, usd: 0.001 }, { end: true, usd: 0.001 }];
}
