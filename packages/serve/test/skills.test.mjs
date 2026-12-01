// A revision's skills on a harness that loads skills itself (claude-agent's Skill tool): each skill's files, the
// revision's own texts (never the run folder's, which the run can write), grouped by skill, then split by the adapter's
// own check. A skill the adapter takes is loaded by the model on its own and is not in the system prompt; one it would
// refuse (no front matter, a front matter naming another skill or no description, a name or a file path it does not take)
// stays inlined there, as on every other harness. A set the adapter takes skill by skill but refuses as a whole (its size
// cap) is inlined whole.
import assert from "node:assert/strict";
import { test } from "node:test";
import { skillProblems } from "@parcha/agentrun-harness-claude";
import { ON_DEMAND, promptOf, readsFiles, readsSkills, skillsOf, splitSkills, systemOf } from "../dist/skills.js";

const CANARY = `not-a-secret-canary-${process.pid}`;

/** A SKILL.md with front matter naming `name`, described. */
const md = (name, body = "Body.", description = "What it does.") => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

test("skills are grouped by name from the revision's files: a skill's nested files go with it, a file goes to the nearest skill above it, and a file under no skill is no skill's", () => {
  const files = {
    "cite/SKILL.md": md("cite"),
    "cite/reference/sources.md": "Primary sources first.\n",
    "cite/reference/deep/notes.md": "Deep notes.\n",
    "team/SKILL.md": md("team"),
    "team/notes.md": "Team notes.\n",
    "team/review/SKILL.md": md("review"),
    "team/review/checklist.md": "Check twice.\n",
    "loose/readme.md": "No skill here.\n",
  };
  assert.deepEqual(skillsOf(Object.keys(files), files), [
    { name: "cite", files: { "SKILL.md": md("cite"), "reference/deep/notes.md": "Deep notes.\n", "reference/sources.md": "Primary sources first.\n" } },
    { name: "team", files: { "SKILL.md": md("team"), "notes.md": "Team notes.\n" } },
    { name: "team/review", files: { "SKILL.md": md("review"), "checklist.md": "Check twice.\n" } },
  ], "by name, sorted");
  assert.deepEqual(skillsOf([], files), []);
});

test("a skill file the revision's texts do not hold is refused, never looked for elsewhere", () => {
  const files = { "cite/SKILL.md": md("cite") };
  assert.throws(() => skillsOf(["cite/SKILL.md", "cite/reference/sources.md"], files), /"cite\/reference\/sources\.md" is not one of the revision's/);
  assert.throws(() => promptOf("Answer.", ["other/SKILL.md"], files), /not one of the revision's/);
  assert.throws(() => skillsOf(["cite/SKILL.md", "cite/constructor"], files), /not one of the revision's/, "an inherited name is not a file");
});

test("a skill's file named __proto__ is kept as its own file in a plain object, and the adapter takes it", () => {
  const files = { "cite/SKILL.md": md("cite") };
  Object.defineProperty(files, "cite/__proto__", { value: "Not a prototype.\n", enumerable: true });
  const [cite] = skillsOf(Object.keys(files), files);
  assert.deepEqual(Object.keys(cite.files), ["SKILL.md", "__proto__"]);
  assert.equal(Object.getOwnPropertyDescriptor(cite.files, "__proto__")?.value, "Not a prototype.\n");
  assert.equal(Object.getPrototypeOf(cite.files), Object.prototype, "a plain object, as the adapter reads it");
  assert.deepEqual(splitSkills([cite], skillProblems).native, [cite]);
});

test("a skill with many files gets all of them, in order, and many skills are each inlined", () => {
  const refs = Array.from({ length: 41 }, (_, i) => `ref/f-${String(i).padStart(2, "0")}.md`);
  const files = { "cite/SKILL.md": md("cite"), ...Object.fromEntries(refs.map((ref) => [`cite/${ref}`, `Text of ${ref}.\n`])) };
  const names = Array.from({ length: 19 }, (_, i) => `s-${String(i).padStart(2, "0")}`);
  const texts = { ...files, ...Object.fromEntries(names.map((name) => [`${name}/SKILL.md`, md(name)])) };
  const [cite] = skillsOf(Object.keys(files), texts);
  assert.deepEqual(Object.keys(cite.files), ["SKILL.md", ...refs]);
  for (const ref of refs) assert.equal(cite.files[ref], `Text of ${ref}.\n`);
  const prompt = promptOf("Do it.", names.map((name) => `${name}/SKILL.md`), texts);
  assert.deepEqual([...prompt.matchAll(/<skill name="([^"]+)">/g)].map((m) => m[1]), names);
});

test("each skill is judged on its own by the adapter's check: one it takes goes native, one it would refuse stays inlined", () => {
  const good = { name: "cite", files: { "SKILL.md": md("cite"), "reference/sources.md": "Primary sources first.\n" } };
  const quoted = { name: "quoted", files: { "SKILL.md": `---\nname: "quoted"\ndescription: Quoted.\n---\nBody.\n` } };
  const refused = {
    plain: { name: "plain", files: { "SKILL.md": "# Plain\n" } },
    misnamed: { name: "misnamed", files: { "SKILL.md": md("other") } },
    undescribed: { name: "undescribed", files: { "SKILL.md": "---\nname: undescribed\n---\nBody.\n" } },
    upper: { name: "Cite", files: { "SKILL.md": md("Cite") } },
    nested: { name: "team/review", files: { "SKILL.md": md("team/review") } },
    spaced: { name: "spaced", files: { "SKILL.md": md("spaced"), "my notes.md": "Notes.\n" } },
    deep: { name: "deep", files: { "SKILL.md": md("deep"), "a/b/c/d/e/f.md": "Too deep.\n" } },
  };
  for (const [why, skill] of Object.entries(refused)) assert.notDeepEqual(skillProblems([skill]), [], `the adapter refuses ${why}`);
  const all = [refused.plain, good, refused.misnamed, refused.undescribed, quoted, refused.upper, refused.nested, refused.spaced, refused.deep];
  const { native, inlined } = splitSkills(all, skillProblems);
  assert.deepEqual(native, [good, quoted], "the skills the adapter takes, in order, with all their files");
  assert.deepEqual(inlined, [refused.plain, refused.misnamed, refused.undescribed, refused.upper, refused.nested, refused.spaced, refused.deep], "the rest, in order");
  assert.deepEqual(splitSkills([], skillProblems), { native: [], inlined: [] });
});

test("skills the adapter takes one by one but refuses as a set (more than its size cap) are all inlined", () => {
  const big = (name) => ({ name, files: { "SKILL.md": md(name), "data.txt": "x".repeat(600 * 1024) } });
  const good = { name: "cite", files: { "SKILL.md": md("cite") } };
  const plain = { name: "plain", files: { "SKILL.md": "# Plain\n" } };
  for (const skill of [big("a-big"), big("b-big"), good]) assert.deepEqual(skillProblems([skill]), [], `${skill.name} alone is taken`);
  assert.notDeepEqual(skillProblems([big("a-big"), big("b-big"), good]), [], "the set is not");
  const all = [big("a-big"), good, plain, big("b-big")];
  assert.deepEqual(splitSkills(all, skillProblems), { native: [], inlined: all });
});

test("the system prompt: with the adapter's check, the skills it takes leave the prompt and come back native, the rest stay inlined; with none, every SKILL.md is inlined as promptOf has it", () => {
  const files = {
    "cite/SKILL.md": md("cite", `${CANARY} cite every source.`),
    "cite/reference/sources.md": "Primary sources first.\n",
    "legacy/SKILL.md": "# Legacy\nThe old way.\n",
  };
  const paths = Object.keys(files);
  const inlinedAll = systemOf("Answer.", paths, files);
  assert.deepEqual(inlinedAll, { system: promptOf("Answer.", paths, files), native: [] }, "no check: as every other harness has it");
  assert.match(inlinedAll.system, /<skill name="cite">/);
  assert.match(inlinedAll.system, /<skill name="legacy">/);

  const split = systemOf("Answer.", paths, files, skillProblems);
  assert.deepEqual(split.native, [{ name: "cite", files: { "SKILL.md": files["cite/SKILL.md"], "reference/sources.md": "Primary sources first.\n" } }]);
  assert.ok(split.system.startsWith("Answer.\n\n"), split.system);
  assert.doesNotMatch(split.system, /<skill name="cite">/, "cite is the Skill tool's, not the prompt's");
  assert.ok(!split.system.includes(CANARY), "none of cite's text is in the prompt");
  assert.match(split.system, /<skill name="legacy">\n# Legacy\nThe old way.\n<\/skill>/, "legacy, which the adapter refuses, stays inlined");

  const nativeOnly = { "cite/SKILL.md": md("cite") };
  assert.deepEqual(systemOf("Answer.", ["cite/SKILL.md"], nativeOnly, skillProblems), { system: "Answer.", native: [{ name: "cite", files: { "SKILL.md": md("cite") } }] }, "every skill native: the instructions alone");
  assert.deepEqual(systemOf("  Answer.\n", [], nativeOnly, skillProblems), { system: "Answer.", native: [] }, "no skills: the instructions alone");
});

/** A claim's listing of its skills, as the specs pass it (skill-listing.ts). */
const LISTING = "/data/scratch/agent/run/harness/2/listed-skills";

test("on demand: a run that reads its files is told each skill's name, what it is for and its SKILL.md's path in the claim's listing, never its text; one that cannot read gets each SKILL.md whole", () => {
  const files = {
    "cite/SKILL.md": md("cite", `${CANARY} cite every source.`, "Cite each source by its title."),
    "cite/reference/sources.md": "Primary sources first.\n",
    "legacy/SKILL.md": "# Legacy way\nThe old way.\n",
  };
  const paths = Object.keys(files);
  const listed = promptOf("Answer.", paths, files, { onDemand: LISTING });
  assert.equal(listed, `Answer.\n\n${ON_DEMAND}\n\n- cite: Cite each source by its title. (${LISTING}/cite/SKILL.md)\n- legacy: Legacy way (${LISTING}/legacy/SKILL.md)`);
  assert.ok(!listed.includes(CANARY), "no skill's text is in the prompt");
  assert.doesNotMatch(listed, /<skill name=/);
  assert.doesNotMatch(listed, /\.agents\/skills/, "no path in the run's folder is listed");
  // A run that cannot read its files: every SKILL.md whole, as before.
  assert.match(promptOf("Answer.", paths, files), /<skill name="cite">\n---\nname: cite/);
  // systemOf with no harness check is promptOf's; with claude-agent's check, its Skill tool's as before, on demand or not.
  assert.deepEqual(systemOf("Answer.", paths, files, undefined, { onDemand: LISTING }), { system: listed, native: [] });
  assert.deepEqual(systemOf("Answer.", paths, files, skillProblems, { onDemand: LISTING }), systemOf("Answer.", paths, files, skillProblems));
  assert.equal(promptOf("Answer.", [], files, { onDemand: LISTING }), "Answer.", "no skills: the instructions alone");
});

test("a run reads its files when it has the read or the bash tool", () => {
  assert.equal(readsFiles(["read"]), true);
  assert.equal(readsFiles(["web_fetch", "bash"]), true);
  assert.equal(readsFiles(["web_fetch", "write"]), false);
  assert.equal(readsFiles([]), false);
});

test("a run reads its skills on demand only with the read tool, whose answers under .agents/skills/ come from the claim's skills; bash alone would cat the folder", () => {
  assert.equal(readsSkills(["read"]), true);
  assert.equal(readsSkills(["bash", "read"]), true);
  assert.equal(readsSkills(["web_fetch", "bash"]), false);
  assert.equal(readsSkills([]), false);
  assert.match(ON_DEMAND, /with the read tool/);
});

test("on demand: a skill's description is read whole as YAML folds it: a plain one that wraps onto indented lines, and one written entirely on the next indented line", () => {
  const files = {
    "wrapped/SKILL.md": "---\nname: wrapped\ndescription: Find refund policies\n  and shipping policies\n---\nThe body.\n",
    "below/SKILL.md": "---\nname: below\ndescription:\n  Answer a question\n  about a store's returns\n---\nThe body.\n",
    "folded/SKILL.md": "---\nname: folded\ndescription: >\n  Folded words\n  on two lines\n---\nThe body.\n",
  };
  const listed = promptOf("Answer.", Object.keys(files), files, { onDemand: LISTING });
  assert.match(listed, /- wrapped: Find refund policies and shipping policies \(/, listed);
  assert.match(listed, /- below: Answer a question about a store's returns \(/, listed);
  assert.match(listed, /- folded: Folded words on two lines \(/, listed);
});

test("on demand: an indented comment after a plain name or description is no part of it", () => {
  const files = { "cite/SKILL.md": "---\nname: cite\n  # Citation helper\ndescription: Cite each source\n  # a note to self\n  by its title\n---\nThe body.\n" };
  const listed = promptOf("Answer.", Object.keys(files), files, { onDemand: LISTING });
  assert.ok(listed.endsWith(`- cite: Cite each source by its title (${LISTING}/cite/SKILL.md)`), listed);
});
