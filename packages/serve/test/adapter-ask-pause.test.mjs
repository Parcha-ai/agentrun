// An agent's ask for a person's time in the browser (browser-person.ts personTime, pauses: true) that the run's cap refuses
// pauses the run as main does (cap.ts paidCall's pause: the run's next request is refused in the cap's words): on the
// runner's one ledger the adapter loop journals the pause at once (pauseAtCap, before pi hears of it) and parks the run
// at its next request with the cap's figures; a raise resumes it. A person's take-over (pauses: false) never pauses it.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { cap, capRun, rootEntries } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";

const { browserSpend } = await import("../dist/browser-cost.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

const CAP = 0.01;
/** The run's own model, free: its requests always fit, so only the browser ask meets the cap. */
const FREE = { id: "claude-sonnet-5-5", api: "anthropic-messages", price: { input: 0, output: 0 }, outputCeiling: 8_192 };
/** Browserbase at $0.12 an hour: a person's fifteen minutes are $0.03, past a $0.01 cap. */
const PRICE = { usdPerHour: 0.12, minimumS: 60 };

/** A run whose one tool asks a person for fifteen minutes in the browser (`pauses`: the agent's ask, or a take-over). */
async function askRun(t, pauses, { price } = {}) {
  const answered = [];
  const script = [{ call: "ask_person" }, { say: "done" }];
  const specOf = (sent) => async (claim, run) => {
    const spend = browserSpend("browserbase", PRICE, 180, async () => {}, () => {}, { paid: run.ledger?.paid, pause: run.ledger?.pause });
    const askPerson = {
      name: "ask_person",
      replaySafe: false,
      run: async () => {
        const hold = await spend.personTime("your time in the browser", 900, { pauses, tag: "s1" });
        answered.push("refused" in hold ? hold.refused : "held");
        return "refused" in hold ? hold.refused : "a person has the browser";
      },
    };
    return piAdapterSpec({ script, tools: { ask_person: askPerson }, hooks: quiet }, { fetch: scriptedOrigin(script, sent), ...(price ? { price } : {}) })(claim, run);
  };
  // The cap as E2 hands it to the loop, kept by the server across a raise (adapter-pi-cap-raise.test.mjs's closure).
  let capUsd = CAP;
  const runCap = { get capUsd() { return capUsd; }, park: (refusal) => cap.parkOf(refusal, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf };
  const run = await capRun(t, { script, specOf, cap: runCap, runCap: { capUsd: () => capUsd, modelOf: () => FREE } });
  /** A person's raise: the server keeps the new cap and writes the raise row. */
  const raise = (usd) => {
    capUsd = usd;
    return sendCommand(run.server, "run-1", { kind: "raise", body: { capUsd: usd } });
  };
  return { ...run, answered, raise };
}

test("an agent's ask refused at the cap parks the run at its next request with the cap's figures, and a raise resumes it", async (t) => {
  const { row, server, answered, raise } = await askRun(t, true);
  assert.match(answered[0] ?? "", /could cost up to \$0\.03/, `the ask was refused in the cap's words: ${JSON.stringify(answered)}`);
  assert.equal(row.state, "parked", `the run parked on the refused ask: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
  const budgets = await rootEntries(server, "agentrun.budget");
  assert.equal(budgets.length, 1, `one pause: ${JSON.stringify(budgets)}`);
  assert.equal(budgets[0].pending.cap_usd, CAP, "at the run's cap");
  assert.ok(budgets[0].pending.least_cap_usd >= 0.03, `the least cap that sends the ask: ${JSON.stringify(budgets[0])}`);
  assert.equal(row.summary, budgets[0].words, "the row says the cap's words");
  // A raise resumes it.
  await raise(1);
  const from = Date.now();
  let now = row;
  while (!(now.state !== "parked" && now.state !== "running" && now.runner === null)) {
    if (Date.now() - from > 20_000) throw new Error(`the raise did not resume the run: ${JSON.stringify(now)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    now = await server.runs.get("run-1");
  }
  assert.equal(now.state, "ended", `the raise resumed the run, and it ended: ${JSON.stringify({ state: now.state, summary: now.summary })}`);
});

test("an answer that passed the cap, then an ask refused at it: the run ends spend_cap_reached in the cap's words, never parked for a raise", async (t) => {
  // Each answer is booked at $0.02 (its model's hold was $0: free to the cap before it left), past the $0.01 cap; its ask
  // is then refused, which would pause the run at its next request. Passing the cap ends it first. The answer took the
  // run past its share of the cap (wrap-up.ts wrappingUp), so the ask's call is refused in the wrap-up's words before
  // it runs, and never reaches the cap's check of the ask itself.
  const { row, answered } = await askRun(t, true, { price: () => 0.02 });
  assert.deepEqual(answered, [], `the ask never ran: the wrap-up refused its call first: ${JSON.stringify(answered)}`);
  assert.deepEqual([row.state, row.summary], ["failed", "spend_cap_reached: The run cost $0.02, $0.01 over its cap of $0.01."], `the run ended over its cap, never parked: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
});

/** A run whose job's answer is free and whose end-of-run turn's answer is booked at `usd` (its model's hold was $0, so it
 *  was sent), against a $0.01 cap: what the end-of-run step's ask was told, the run's row and its requests. */
async function endOfRunPriced(t, usd) {
  const script = [{ say: "the job's answer" }, { say: "a note" }];
  let answers = 0;
  const price = () => (++answers === 1 ? 0 : usd);
  const specOf = (sent) => piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: scriptedOrigin(script, sent), price });
  const asked = [];
  const endOfRun = async (input) => {
    asked.push(await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 10_000 }));
    return undefined;
  };
  let capUsd = CAP;
  const runCap = { get capUsd() { return capUsd; }, park: (refusal) => cap.parkOf(refusal, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf };
  const { row, sent } = await capRun(t, { script, specOf, cap: runCap, runCap: { capUsd: () => capUsd, modelOf: () => FREE }, endOfRun });
  return { asked, row, sent };
}

test("an end-of-run answer past the cap but within learning's runaway bound is answered: the cap bounds the job, not its learning; the run ends completed", async (t) => {
  // $0.02 passes the $0.01 cap, inside its learning bound ($0.01 and max($2, 2x the cap) past it).
  const { asked, row, sent } = await endOfRunPriced(t, 0.02);
  assert.deepEqual(asked, [{ ended: true, answer: "a note" }], "the end-of-run turn was asked once and answered past the cap");
  assert.equal(row.state, "ended", `the run ends completed on its job's answer: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
  assert.equal(sent.length, 2, `both turns were sent: ${sent.length} requests`);
});

test("an end-of-run answer that passes learning's runaway bound fails that turn in the bound's words; the run keeps its job's end, completed, its spend booked", async (t) => {
  // $2.50 passes the $0.01 cap and its learning bound ($2.01): the turn's ask reads the run's spend once it settled, the
  // step is told the turn failed (its learning dropped at the bound), and the run's status is how its job's turn ended.
  const { asked, row, sent } = await endOfRunPriced(t, 2.5);
  // Said as learning's bound, never as "its cap" at the bound's figure: the cap the run's owner set is $0.01.
  assert.deepEqual(asked, [{ failed: { code: "refused", message: "spend_cap_reached: The run cost $2.50, past learning's safety bound of $2.01: its cap of $0.01 and $2 past it." } }], "the end-of-run turn was asked once; past the bound, it failed in the bound's words");
  assert.equal(row.state, "ended", `the run ends completed on its job's answer, never failed for the end-of-run turn's spend: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
  assert.equal(sent.length, 2, `both turns were sent: ${sent.length} requests`);
});

test("a person's take-over refused at the cap never pauses the run: the agent goes on and the run ends", async (t) => {
  const { row, answered } = await askRun(t, false);
  assert.match(answered[0] ?? "", /could cost up to \$0\.03/, `the take-over was refused in the cap's words: ${JSON.stringify(answered)}`);
  assert.equal(row.state, "ended", `a take-over's refusal pauses nothing: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
});

test("only the host's compile request can reserve learning room, and its authority expires", async t => {
  const script = [{ say: "done" }, { say: "compiled" }, { say: "look back" }];
  const specOf = sent => piAdapterSpec({ script, tools: {}, hooks: quiet },
    { fetch: scriptedOrigin(script, sent), price: () => 0.1 });
  const observed = [], checks = [];
  const runCap = { capUsd: () => 0.1, modelOf: () => ({ ...FREE, price: { input: 1, output: 1 } }),
    turnBudget: async () => ({ guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0,
      reserve: async (_, compiling) => {
        observed.push(compiling?.() ?? false);
        if (compiling) checks.push(compiling);
        return { id: String(observed.length), settle: async () => {} };
      } }) };
  const answers = [];
  const endOfRun = async input => {
    for (const step of ["compile-1", undefined]) {
      answers.push(await input.ask("Reflect", { origin: "reflect", step, deadlineMs: 10_000 }));
    }
  };
  const { sent } = await capRun(t, { script, specOf, runCap, endOfRun });
  assert.deepEqual(observed, [false, true]);
  assert.equal(checks[0](), false);
  assert.equal(sent.length, 2);
  assert.equal(answers[0].ended, true);
  assert.equal(answers[1].failed.code, "refused");
});
