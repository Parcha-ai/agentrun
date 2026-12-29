// A server whose runs go on (AGENTRUN_RUN_GOES_ON), and the journal of a run, for the tests of them.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { goalTarget, wakeTarget } from "../dist/run-wakes.js";
import { goalRowId } from "../dist/store/goal-row.js";
import { agent, scratch, serve, withEnv } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";

const FAUX = new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname;
export const GOAL = "Keep the price list current.";
export const runEntries = (store, run) => journalEntries(store.readJournal(run), BACKGROUND_CONTEXT);

/** The model route of a command line harness, a gateway on loopback that answers as the reader and keeps what each of its
 *  requests held, the model it named with it. */
async function gatewayFor(t, harness, reading) {
  const asked = [];
  const gateway = await startFauxGateway({ call: ({ body }) => {
    if (!(body?.tools ?? []).some(({ name }) => name === "answer")) return undefined;
    const said = body.messages ?? body.input ?? [];
    asked.push({ model: body.model, system: [body.system, body.instructions, said.filter(({ role }) => role === "system" || role === "developer")], tools: body.tools.map(({ name }) => name), messages: said.filter(({ role }) => role !== "system" && role !== "developer") });
    const { answer, nearer = false, reason } = reading();
    return { name: "answer", input: { reason, nearer, answer } };
  } });
  t.after(() => gateway.close());
  const key = ["not-a-secret", "gateway"].join("-");
  if (harness === "claude-agent") withEnv(t, { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: gateway.url, AGENT_MODEL: "anthropic/claude-sonnet-5-6" }, ["AGENT_MODEL_BASE_URL", "OPENROUTER_API_KEY", "AGENT_MODEL_PRICE"]);
  else withEnv(t, { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "openai/gpt-6.3-astra", AGENT_MODEL_API_KEY: key, AGENT_MODEL_PRICE: "1,2,0.5" }, ["ANTHROPIC_BASE_URL", "OPENROUTER_API_KEY"]);
  return asked;
}

/** A server that keeps runs going (`goes`), its reader answering `reading`; each close's wake in `closes`, `closing` called
 *  before each. `route`: the harness whose requests go to a gateway in place of the faux model (gatewayFor).
 *  `opening`: told each runner's store as it opens. `inProcess`: runs in this process, whose failed model requests are asked again at once and not over two minutes. */
export async function server(t, reading, { goes = "granted", closing, opening, route, inProcess, runnerTiming, ...more } = {}) {
  const file = join(await scratch(t), "reading.json");
  const reads = (next) => writeFileSync(file, JSON.stringify(next));
  reads(reading);
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", ...(goes ? { AGENTRUN_RUN_GOES_ON: goes } : {}), AGENTRUN_TEST_READER: file }, ["AGENTRUN_RUN_GOES_ON"]);
  const routed = route ? await gatewayFor(t, route, () => JSON.parse(readFileSync(file, "utf8"))) : undefined;
  const closes = [];
  const lines = [];
  const { api, store, crashRunner, closeRunner } = await serve(t, {
    faux: route ? undefined : FAUX, harnessTable: fauxTable(FAUX), ...(inProcess ? { log: (line) => lines.push(line) } : { childRuns: { log: (line) => lines.push(line) } }), ...(runnerTiming ? { runnerTiming } : {}), ...more,
    watchRunnerStore(opened) {
      opening?.(opened);
      const close = opened.closeToMessages.bind(opened);
      opened.closeToMessages = async (claim, options) => {
        await closing?.(claim, options);
        const closed = await close(claim, options);
        if (!options?.now) closes.push({ wake: options?.wake, closed });
        return closed;
      };
    },
  });
  const asked = () => routed ?? (existsSync(`${file}.asked`) ? readFileSync(`${file}.asked`, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  const start = async (id, { harness, more = "", tools = ["wake"] } = {}) => {
    const words = `${GOAL}${more}`;
    const made = await api("POST", "/agents", agent(id, { instructions: `The agent's own secret plan.${more}`, tools, ...(harness ? { harness } : {}) }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const run = await api("POST", `/agents/${id}/runs`, { input: { content: words }, max_cost_usd: 1 });
    assert.ok(run.status < 300, JSON.stringify(run.body));
    return run.body.run_id;
  };
  const answers = async (run) => (await runEntries(store, run)).filter(({ kind }) => kind === KINDS.goingOn).map(({ data }) => data);
  return { api, store, crashRunner, closeRunner, closes, asked, start, answers, reads, file, lines };
}

/** The environment of a server of another suite whose runs go on. */
export const goingOn = (t) => withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_GOES_ON: "granted" });

/** The server's wake of run `run` and one the run set itself, both to come in ten minutes. A turn that no person began (a
 *  wake's, an event's) leaves the server's standing, so they are set once the turn is at work. `gone`: what the person's
 *  Esc in that turn leaves, the run paused under its open terminal: the server's wake is taken away, none is set, nobody
 *  was asked, and the run's own stands as it stood. */
export async function wakesStanding({ store }, agentId, run) {
  const at = new Date(Date.now() + 600_000).toISOString();
  const own = `own-${run}`;
  for (const [id, target] of [[goalRowId(run), goalTarget(run, "The list is old.", false)], [own, wakeTarget(run, { by: "run", reason: "Look again." })]]) {
    await store.triggers.create({ id, agentId, name: id, enabled: true, source: { kind: "schedule", at }, target, nextAt: Date.parse(at), catchupWindowS: 3600 });
  }
  return { gone: async () => {
    const [server, its] = [await store.triggers.get(goalRowId(run)), await store.triggers.get(own)];
    assert.deepEqual([server.enabled, server.nextAt], [false, null], "the server's wake is taken away");
    assert.deepEqual([its.enabled, its.nextAt], [true, Date.parse(at)], "the run's own stands");
    const said = (await runEntries(store, run)).filter(({ kind }) => kind === KINDS.goingOn);
    assert.deepEqual(said.map(({ data }) => data.answer), ["esc"], "the Esc alone, no reader's answer");
  } };
}
