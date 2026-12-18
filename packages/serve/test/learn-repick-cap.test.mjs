// The size cap on a learned workflow.json (check.ts CAPS.file) and learning.repick's rewrite (learn/repick.ts). Every
// size here is read from CAPS.file, so the tests hold at any cap.
// The rewrite copies the answer step a second time (the pass marker keeps pass 1; the clone reads the run's pages), so
// a compiled draft near the cap comes out past it. The cap bounds what the compile model wrote, so:
//   - a draft within the cap whose rewrite is past it is committed rewritten, and a revision that sends the marked
//     text back passes as well;
//   - a draft the model wrote past the cap is refused as before, re-pick on or off, marked or not;
//   - a rewrite the checks still refuse is said on the compile record (`repick`), which the run's learning read shows,
//     beside the server log.
// Every draft here is made up.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as dsl from "@parcha/agentrun-dsl";
import { added, DRAFT_PATH, README_PATH, readme } from "./learn-format-support.mjs";

const { CAPS, checkDraft, MARKED_CAP, repickSiteOf, revisedText } = await import("../dist/learn/check.js");
const { seedOf } = await import("../dist/learning.js");
const { checkDraftOf } = await import("../dist/runner/learning-end.js");
const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { workflowDigest } = await import("../dist/runner/workflow-first.js");
const { compilePrompt, compileReference, compileTurn } = await import("../dist/learn/compile.js");
const { runLearningBody } = await import("../dist/learning-routes.js");
const { secretsShown } = await import("../dist/learning.js");
const { runLearningEnd } = await import("../dist/store-reads/learning.js");
const repick = await import("../dist/learn/repick.js");
const rewrite = (doc, maxChars = 150_000) => repick.repickRewrite(doc, repickSiteOf(doc), maxChars);
const bytes = (doc) => Buffer.byteLength(JSON.stringify(doc));

/** Long, plain guidance for a made-up returns question: `n` numbered rules. */
const guidance = (n) => Array.from({ length: n }, (_, i) => `Rule ${i + 1}: when the facts describe return window variant ${i + 1} (items bought in person, online, on sale or as a gift), say whether a refund is offered, to what payment method, within how many days, and whether a receipt or the original packaging is required; quote the sentence that says it, word for word, and never infer a rule the facts do not state.`).join("\n");

const QUOTES = { predicate: "quote_missing", path: "answer.evidence", field: "quote", pages: ["page"] };
const answerStep = (rules) => ({ node: "decide", label: "answer", instructions: `Decide whether the shop's pages state a returns policy, and what it is.\n${guidance(rules)}\nA draft in your state that is not null failed the quote check: write it again.`, state: { facts: "{facts}", draft: "{answer?}" }, out: "Answer", as: "answer" });
/** A compiled draft as the checks pass it: a fetch, a fast extract of facts, the answer step in its re-pick loop, the
 *  quote check after it. `rules` sets the answer step's length; `factRules` the extract's. */
const draftOf = ({ rules, factRules = 6 }) => ({
  v: 2, name: "check-returns",
  schemas: {
    Shop: { type: "object", properties: { url: { type: "string", description: "The shop's returns page, as the run was given it." } }, required: ["url"] },
    Page: { type: "object" },
    Facts: { type: "object", properties: { summary: { type: "string", description: "Each sentence of the page about returns, refunds or exchanges, copied as it is." } }, required: ["summary"] },
    Evidence: { type: "object", properties: { quote: { type: "string", description: "A sentence copied from the page." }, url: { type: "string" } }, required: ["quote", "url"] },
    Answer: { type: "object", properties: { refunds: { type: "boolean" }, window_days: { type: ["integer", "null"] }, evidence: { type: "array", items: { $ref: "#/definitions/Evidence" } } }, required: ["refunds", "window_days", "evidence"] },
  },
  input: { schemaId: "Shop" }, output: { schemaId: "Answer", path: "answer" },
  root: { node: "chain", steps: [
    { node: "call", label: "fetch", via: "tool", tool: "web_fetch", args: { url: "{url}" }, out: "Page", as: "page", deadline_s: 30 },
    { node: "extract", label: "facts", instructions: `Copy every sentence of {page} about returns.\n${guidance(factRules)}`, out: "Facts", as: "facts", tier: "fast" },
    { node: "loop", label: "repick", maxIters: 2, until: { predicate: "not", of: QUOTES }, body: answerStep(rules) },
    { node: "escalate", label: "quotes", when: QUOTES, kind: "quote_missing", stage: "answer", summary: "a quote is in no page the workflow fetched" },
  ] },
});

/** The fewest answer-step rules whose draft (its text a line) is at least `bytes`. */
const rulesFor = (bytes) => {
  let rules = 1;
  while (Buffer.byteLength(`${JSON.stringify(draftOf({ rules }))}\n`) < bytes) rules++;
  return rules;
};
/** A realistic compiled draft near the cap: at least 80% of it. */
const NEAR = rulesFor(0.8 * CAPS.file);
/** A draft the model wrote past the cap. */
const OVER = rulesFor(CAPS.file + 1);

// The compile (runner/learning-end.ts checkDraftOf), over a store holding the run of an agent whose `learning` is given.
const AGENT = "agent-1";
const block = (flow) => `---\ndescription: Says whether a shop gives refunds, quoting its page; use for returns questions\n---\n${JSON.stringify(flow)}\n`;
async function compiled(t, learning, flow, { log, refuse = [] } = {}) {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learn-repick-cap-"));
  const store = await openSqliteStore({ dataDir: data, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(data, { recursive: true, force: true });
  });
  await store.agents.create({ id: AGENT, name: "Learns" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["web_fetch"], learning } });
  await store.runs.create({ id: "run-1", agentId: AGENT, revisionId: "rev-1" }, { body: { input: { content: "Refunds?" }, title: "t", place: { mode: "runner" } } });
  await store.flush?.();
  const { sha } = await seedOf(data, store, AGENT);
  return checkDraftOf({ store, data, ...(log ? { log } : {}) }, { runId: "run-1", agentId: AGENT, seed: sha, draft: { name: flow.name, text: block(flow) }, refuse });
}
const keptJson = (result) => result.kept?.files.find(({ path }) => path.endsWith("workflow.json"))?.text;
const checked = (text, repickOn = true) => checkDraft({ changes: [added(DRAFT_PATH, text), added(README_PATH, readme)], tools: ["web_fetch"], dsl, ...(repickOn ? { repick: true } : {}) });

test("a compiled draft within the cap whose re-pick rewrite is past it is committed rewritten; the committed text and a revision that sends it back pass the checks", async (t) => {
  const draft = draftOf({ rules: NEAR });
  const size = bytes(draft) + 1;
  assert.ok(size >= 0.8 * CAPS.file && size <= 0.95 * CAPS.file, `a compiled draft near the cap: ${size} of ${CAPS.file}`);
  const marked = rewrite(draft);
  assert.ok(bytes(marked) > CAPS.file, `its rewrite is past the cap even on one line: ${bytes(marked)}`);
  const lines = [];
  const on = await compiled(t, { repick: true }, draft, { log: (line) => lines.push(line) });
  assert.deepEqual(on.errors, [], JSON.stringify(on.errors));
  assert.deepEqual(lines, [], "nothing kept as compiled");
  assert.deepEqual(JSON.parse(keptJson(on)), marked, "committed rewritten");
  assert.equal(keptJson(on), `${JSON.stringify(marked)}\n`, "on one line: indented, it would not fit the cap");
  assert.equal(on.digest, workflowDigest({ workflow: keptJson(on) }));
  assert.deepEqual(on.repick, { outcome: "rewritten" });
  // What main then holds passes the checks as it is, and a revision that sends it back (cap and all) is taken again.
  assert.deepEqual(checked(keptJson(on)), []);
  const again = await compiled(t, { repick: true }, marked);
  assert.deepEqual(again.errors, [], JSON.stringify(again.errors));
  assert.deepEqual(JSON.parse(keptJson(again)), marked);
  // Off, the draft is committed as written.
  const off = await compiled(t, true, draft);
  assert.equal(keptJson(off), `${JSON.stringify(draft)}\n`);
  assert.equal(off.repick, undefined, "no re-pick asked: nothing said");
});

test("a draft the compile model wrote past the cap is still refused too_large, re-pick on or off, and so is a marked one whose own part is past it", async (t) => {
  const big = draftOf({ rules: OVER });
  assert.ok(bytes(big) + 1 > CAPS.file, `${bytes(big)}`);
  const tooLarge = (result) => result.errors.filter((error) => error.includes("bytes") && error.endsWith(`the cap is ${CAPS.file}`));
  for (const learning of [true, { repick: true }]) {
    const result = await compiled(t, learning, big);
    assert.equal(result.kept, undefined, JSON.stringify(learning));
    assert.equal(tooLarge(result).length, 1, JSON.stringify(result.errors));
  }
  // The host's marker does not buy room: a marked draft is measured without the host's copy, and this one is still over.
  const markedBig = rewrite(big);
  const result = await compiled(t, { repick: true }, markedBig);
  assert.equal(result.kept, undefined);
  assert.equal(tooLarge(result).length, 1, JSON.stringify(result.errors));
  const [problem] = checked(JSON.stringify(markedBig));
  assert.equal(problem.rule, "too_large");
  // Off, a marker is no host's: its bytes all count.
  const fits = rewrite(draftOf({ rules: NEAR }));
  assert.equal(checked(JSON.stringify(fits), false)[0].rule, "too_large");
  // A file past MARKED_CAP, three times the cap, is refused unread, marker or not.
  assert.equal(MARKED_CAP, 3 * CAPS.file);
  const huge = JSON.stringify({ ...fits, pad: "x".repeat(MARKED_CAP) });
  assert.deepEqual(checked(huge), [{ rule: "too_large", path: DRAFT_PATH, detail: `${Buffer.byteLength(huge)} bytes; the cap is ${MARKED_CAP}` }]);
});

test("a rewrite the checks still refuse, or one the rewrite does not reach, is said on the compile record and the run's learning read, not only in the log", async (t) => {
  const draft = draftOf({ rules: 4 });
  // A value the host holds as a secret that only the clone's note spells: the rewrite is refused, the draft kept.
  const lines = [];
  const refused = await compiled(t, { repick: true }, draft, { log: (line) => lines.push(line), refuse: ["character for character"] });
  assert.deepEqual(refused.errors, [], JSON.stringify(refused.errors));
  assert.equal(keptJson(refused), `${JSON.stringify(draft)}\n`, "kept as compiled");
  assert.deepEqual(refused.repick, { outcome: "refused", rules: ["secret_value"] });
  assert.deepEqual(lines, ["learning.repick: workflow check-returns is kept as compiled; its re-pick over the run's pages failed the checks (secret_value)"]);
  const chained = { ...draft, root: { ...draft.root, steps: draft.root.steps.map((step) => (step.node === "loop" ? { ...step, body: { node: "chain", steps: [step.body] } } : step)) } };
  const unreached = await compiled(t, { repick: true }, chained);
  assert.deepEqual(unreached.errors, [], JSON.stringify(unreached.errors));
  assert.deepEqual(unreached.repick, { outcome: "unreached" });

  // The compile turn keeps it on its record.
  const ask = { mode: "new", reference: compileReference(dsl, { tools: ["web_fetch"], judges: false }), traces: [], tools: ["web_fetch"], judges: false };
  const turn = await compileTurn({ ask: async () => ({ answer: `\`\`\`\`workflow check-returns\n${block(draft)}\`\`\`\`` }), compile: ask, check: async () => refused });
  assert.deepEqual(turn.record.repick, { outcome: "refused", rules: ["secret_value"] });
  assert.equal(turn.record.digest, refused.digest);

  // The run's learning read shows it as kept, an entry out of shape left out.
  const read = (record) => runLearningEnd({ learning: { proposal: async () => ({ createdAt: 0, proposal: { state: "merged", merged: "abc", compiled: { workflow: "check-returns", attempts: [{ ok: true, errors: [] }], digest: "0123456789abcdef", ...record } } }) } }, "run-1");
  assert.deepEqual((await read({ repick: { outcome: "refused", rules: ["secret_value"] } })).compiled.repick, { outcome: "refused", rules: ["secret_value"] });
  assert.deepEqual((await read({ repick: { outcome: "rewritten" } })).compiled.repick, { outcome: "rewritten" });
  assert.equal((await read({ repick: { outcome: "made_up" } })).compiled.repick, undefined);
  assert.equal((await read({})).compiled.repick, undefined);
  // And GET /runs/{id}/learning answers it: the body the route serves from that read.
  const served = async (record) => runLearningBody({ id: "run-1", learning: await read(record), seed: null, settled: true }, secretsShown([]), []).compiled;
  assert.deepEqual((await served({ repick: { outcome: "refused", rules: ["too_large"] } })).repick, { outcome: "refused", rules: ["too_large"] });
  assert.deepEqual((await served({ repick: { outcome: "unreached" } })).repick, { outcome: "unreached" });
  assert.equal(Object.hasOwn(await served({}), "repick"), false, "no re-pick asked: no field");
});

test("a held workflow the host marked is shown to its revision as its compiler wrote it, whole, and the revision is marked again on commit", async (t) => {
  const draft = draftOf({ rules: NEAR });
  const marked = `${JSON.stringify(rewrite(draft))}\n`;
  const own = revisedText(marked);
  assert.deepEqual(JSON.parse(own), draft, "the host's marker and clone left out");
  assert.ok(Buffer.byteLength(own) <= CAPS.file, `as a commit writes it: ${Buffer.byteLength(own)}`);
  const held = { workflow: "check-returns", digest: "0123456789abcdef", reason: "r" };
  const prompt = compilePrompt({ mode: "revise", workflow: "check-returns", current: marked, held, reference: compileReference(dsl, { tools: ["web_fetch"], judges: false }), traces: [], tools: ["web_fetch"], judges: false });
  assert.ok(prompt.includes(own.replace(/[^\S\n]+/g, " ")), "the whole draft (its runs of spaces one, as every prompt text), not cut");
  assert.ok(!prompt.includes(JSON.stringify(rewrite(draft).root)), "not the marked text");
  // Sent back as shown, it is committed as main holds it.
  const again = await compiled(t, { repick: true }, JSON.parse(own));
  assert.deepEqual(again.errors, [], JSON.stringify(again.errors));
  assert.equal(keptJson(again), marked);
  // Any other text is shown as it is.
  for (const text of [`${JSON.stringify(draft)}\n`, "{not json", "{\"v\":2}"]) assert.equal(revisedText(text), text);
});
