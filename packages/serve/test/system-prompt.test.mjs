// A run's system prompt order (runner/system-prompt.ts): # Learned after the output contract, so an owner's "end your
// answer with X" is read as covering the whole answer, report files included, never as overruled by "end with the json
// block"; the json block's "nothing after it" stands, and the ending goes just before it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { outputContract } from "../dist/answer-json.js";
import { CORRECTIONS_REACH, learnedBlock } from "../dist/learning.js";
import { systemPrompt } from "../dist/runner/system-prompt.js";

const SCHEMA = { type: "object", properties: { headline: { type: "string" } } };
const PARTS = { environment: "ENV", note: "NOTE", instructions: "INSTRUCTIONS", outputSchema: SCHEMA, guidance: "GUIDANCE" };
const CORRECTION = "- Always end your answer with the word PINEAPPLE.";

test("a learning run with an output schema reads # Learned after the contract, then the effort guidance", () => {
  const system = systemPrompt({ ...PARTS, learned: { section: CORRECTION } });
  assert.deepEqual(system, ["ENV", "NOTE", "INSTRUCTIONS", outputContract(SCHEMA), learnedBlock(CORRECTION), "GUIDANCE"]);
  const learned = system[4];
  assert.ok(learned.startsWith("# Learned\n\n"), learned);
  assert.ok(learned.endsWith(`${CORRECTION}\n\n${CORRECTIONS_REACH}`), learned);
  assert.match(CORRECTIONS_REACH, /report/);
  assert.match(CORRECTIONS_REACH, /just before that block/);
});

test("a run whose owner corrected nothing yet is told so, with no word of corrections it does not have", () => {
  const system = systemPrompt({ ...PARTS, learned: { section: undefined } });
  assert.equal(system[4], "# Learned\n\nNothing learned yet.");
  assert.ok(!system.join("\n").includes(CORRECTIONS_REACH));
});

test("a run that does not learn gets no # Learned, and one with no schema no contract", () => {
  assert.deepEqual(systemPrompt(PARTS), ["ENV", "NOTE", "INSTRUCTIONS", outputContract(SCHEMA), "GUIDANCE"]);
  assert.deepEqual(systemPrompt({ environment: "ENV", instructions: "INSTRUCTIONS", learned: { section: CORRECTION } }), ["ENV", "INSTRUCTIONS", learnedBlock(CORRECTION)]);
});

// A run that can reach the web (its built-in web tools or the browser) is told its code runs only in its own tools: a
// model with no way to run a language reached for an online compiler and pasted the run's code there.
test("a run with the web or the browser is told its code and data never go to a website to be run; one with neither is told nothing of it", async () => {
  const { CODE_STAYS } = await import("../dist/runner/system-prompt.js");
  assert.match(CODE_STAYS, /^# Running code\n/);
  assert.match(CODE_STAYS, /online compiler/);
  for (const parts of [{ web: ["web_search"] }, { web: ["web_fetch"] }, { browser: { section: undefined } }, { browser: { section: "BROWSER" } }, { web: ["web_search", "web_fetch"], browser: { section: "BROWSER" } }]) {
    const system = systemPrompt({ ...PARTS, ...parts });
    assert.equal(system.filter((line) => line === CODE_STAYS).length, 1, JSON.stringify(parts));
    assert.ok(system.indexOf(CODE_STAYS) < system.indexOf(outputContract(SCHEMA)), `before the output contract: ${JSON.stringify(parts)}`);
    assert.ok(system.indexOf(CODE_STAYS) > system.indexOf("INSTRUCTIONS"), `after the instructions and the web and browser sections: ${JSON.stringify(parts)}`);
  }
  for (const parts of [{}, { web: [] }]) assert.ok(!systemPrompt({ ...PARTS, ...parts }).includes(CODE_STAYS), JSON.stringify(parts));
});

test("a run whose only web is the harness's own search (no web tool named, no browser) is told it too", async () => {
  const { CODE_STAYS } = await import("../dist/runner/system-prompt.js");
  const system = systemPrompt({ ...PARTS, web: [], reachesWeb: true });
  assert.equal(system.filter((line) => line === CODE_STAYS).length, 1, JSON.stringify(system));
  assert.ok(!system.some((line) => line.startsWith("# Web")), "no # Web section: it names no tool");
  assert.ok(!systemPrompt({ ...PARTS, reachesWeb: false }).includes(CODE_STAYS));
});
