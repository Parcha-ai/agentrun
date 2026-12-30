// A run whose computer is a desktop or a phone gets that kind's skill (desktop-computer, phone-computer: how to look, act,
// check and recover on it) in its .agents/skills/, laid at the claim with the agent's own skills through the run's
// Workspace (layOwnSkills, the one writer). An agent skill of the same name is the agent's and stays as it is; at a later
// claim the folder is made these exactly again (a skill the run added goes, a rewritten kind skill is written back);
// another kind, or none, gets no kind skill.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { COMPUTER_TOOLS } from "@parcha/agentrun-kernel/kernel";
import { KIND_SKILLS, layOwnSkills, localWorkspace } from "../dist/workspace/index.js";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-kind-skills-"));
  dirs.push(dir);
  mkdirSync(join(dir, "work"));
  return join(dir, "work");
}
const source = (kind) => readFileSync(fileURLToPath(new URL(`../src/workspace/kind-skills/${kind}/SKILL.md`, import.meta.url)), "utf8");
const skillsIn = (work) => readdirSync(join(work, ".agents", "skills")).sort();

test("the kind skills are the repo's own SKILL.md files, by the names their front matter gives", () => {
  assert.deepEqual(Object.keys(KIND_SKILLS).sort(), ["desktop", "phone"]);
  assert.equal(KIND_SKILLS.desktop.name, "desktop-computer");
  assert.equal(KIND_SKILLS.phone.name, "phone-computer");
  assert.equal(KIND_SKILLS.desktop.text, source("desktop"));
  assert.equal(KIND_SKILLS.phone.text, source("phone"));
  for (const skill of Object.values(KIND_SKILLS)) assert.match(skill.text, new RegExp(`^---\\nname: ${skill.name}\\ndescription: `));
});

/** How a kind skill opens its part for a session whose tools have no codemode: Codex on a model it runs its own code mode for,
 *  or a run whose codemode is set to deny. */
const NO_CODEMODE = "**When your tools have no `codemode`**";

test("a kind skill sends a session to computer_op only when its tools have no codemode: Codex on a model it runs its own code mode for, never Codex on another model", () => {
  for (const skill of Object.values(KIND_SKILLS)) {
    const parts = skill.text.split("\n\n");
    const opParts = parts.filter((part) => /\bcomputer_op\b/.test(part));
    assert.ok(opParts.length > 0, `${skill.name} names computer_op`);
    for (const part of opParts) assert.ok(part.startsWith(NO_CODEMODE), `${skill.name}: computer_op is named only in the part for a session with no codemode: ${part.slice(0, 80)}`);
    assert.doesNotMatch(skill.text, /On Codex\*\* there is no `codemode`/, `${skill.name} does not tell every Codex session it has no codemode`);
    // Codex on a model whose scripts it does not run (the ChatGPT plan's default, say) is offered the host's codemode.
    assert.match(skill.text.replace(/\s+/g, " "), /Codex on any other model has `codemode`/, `${skill.name} tells Codex on another model it has codemode`);
  }
});

// A run whose codemode is set to deny has computer_op and the step tools listed (codemode-computer's test of it), and no
// scripts at all but on Codex on a model it runs its own code mode for, whose exec no codemode setting turns off: the part
// tells such a run to call computer_op as a tool, and gives Codex's exec its rules by name, never as the rules of every
// session with no codemode.
test("a kind skill's part for a session with no codemode tells a run whose codemode is set to deny to call computer_op as a tool, and gives Codex's exec rules to Codex alone", () => {
  for (const skill of Object.values(KIND_SKILLS)) {
    const part = (skill.text.split(NO_CODEMODE)[1]?.split("\n\n")[0] ?? "").replace(/\s+/g, " ");
    assert.doesNotMatch(part, /^ \(Codex/, `${skill.name}: a session with no codemode is not Codex alone`);
    assert.match(part, /A run whose `codemode` is set to deny, on any harness but Codex on a model it runs its own code mode for, has no scripts: call `computer_op` as a tool/, `${skill.name} tells a run whose codemode is set to deny to call computer_op`);
    const codex = part.indexOf("Codex on a model it runs its own code mode for");
    assert.ok(codex >= 0, `${skill.name} names Codex on a model it runs its own code mode for`);
    for (const rule of ["exec", "top-level `return`", "`text(...)`"]) assert.ok(part.indexOf(rule) > codex, `${skill.name}: ${rule} is said of Codex, after the part names it`);
  }
});

test("the API's description of a desktop's code surface hands the step tools to a run whose codemode is set to deny, and to Codex only on a model it runs its own code mode for", async () => {
  const { openapiDocument } = await import("../dist/openapi.js");
  const text = JSON.stringify(openapiDocument(() => undefined));
  assert.doesNotMatch(text, /a harness with its own code mode, Codex, is still handed them/, "not every Codex run keeps the step tools");
  assert.match(text, /a run whose `codemode` is set to deny, and a harness that runs its own code mode for the run's model \(Codex on such a model\), are still handed them/, "a run with codemode set to deny and Codex on a code-mode model keep them");
});

test("the kind skills teach the registry's computer tools by name and scripting through codemode's `computer`, with no other tool and no computer_script", () => {
  for (const skill of Object.values(KIND_SKILLS)) {
    const named = new Set(skill.text.match(/\b(?:computer|desktop|phone)_[a-z_]+\b/g));
    assert.deepEqual([...named].filter((name) => !COMPUTER_TOOLS.includes(name)), [], skill.name);
    for (const tool of ["computer_observe", "computer_act", "computer_screenshot"]) assert.ok(named.has(tool), `${skill.name} teaches ${tool}`);
    assert.ok(!named.has("computer_script"), `${skill.name} names no computer_script`);
    // computer_op is how a script reaches the computer's other ops: codemode's `computer` calls it, and Codex's own code
    // mode, which has no `computer`, calls it by name. The skill names it in that part alone.
    const codex = skill.text.split(NO_CODEMODE)[1]?.split("\n\n")[0] ?? "";
    assert.match(codex, /\bcomputer_op\(\{op: "apps\.open"/, `${skill.name} tells Codex how to reach the apps`);
    // Live (11-15): a model wrote a top-level `return` in 5 of 9 Codex scripts, a SyntaxError that ran nothing; told this, it did not.
    assert.match(codex.replace(/\s+/g, " "), /has no top-level `return`.*a script's output goes through `text\(\.\.\.\)`/, `${skill.name} tells Codex a script's output goes through text()`);
    assert.equal(skill.text.replace(codex, "").match(/\bcomputer_op\b/g), null, `${skill.name} names computer_op only for a session with no codemode`);
    assert.match(skill.text, /\bcodemode\b/, `${skill.name} teaches codemode`);
    assert.equal((skill.text.match(/```(?:js|javascript)\n/g) ?? []).length, 1, `${skill.name} has one short script example`);
    assert.match(skill.text, /observe again before you act/, `${skill.name} says what the hand-back's refusal says`);
  }
});

// What a live phone run proved (the phone after-run, 11-15): a scroll is a swipe, the phone's own input, refused unless
// its call passes foreground: true; and About phone's "Android version" is below the fold, so an expect on it stays
// unmet. The skill teaches the forms that worked.
test("the phone skill's scrolls pass foreground: true, and its script expects nothing below the fold", () => {
  const phone = KIND_SKILLS.phone.text;
  const scrolls = phone.split("\n").filter((line) => /\bscroll\b/.test(line) && /\{scroll:|\.scroll\(/.test(line));
  assert.ok(scrolls.length >= 2, `the step table and the script both scroll: ${JSON.stringify(scrolls)}`);
  for (const line of scrolls) assert.match(line, /foreground: true/, `a scroll passes foreground: true: ${line}`);
  assert.doesNotMatch(phone, /expect: \{ ?text: "Android version" ?\}/, "no expect on a row below the fold");
});

// Beta.58 QA (E2B desktop, Archil): the run's folder was mounted at /workspace, but the desktop's terminal opens in the
// desktop user's home, and the skill never named the folder, so what was saved from the terminal never reached the run.
// A mounted folder is at /workspace on every computer (the mount conformance case); a desktop without one gets the
// server's files note instead (computerFilesNote).
test("the desktop skill names /workspace as the run's folder where it is mounted, and says the terminal opens elsewhere", () => {
  const desktop = KIND_SKILLS.desktop.text.replace(/\s+/g, " ");
  assert.match(desktop, /the run's folder is mounted on the desktop, it is `\/workspace`/);
  assert.match(desktop, /terminal opens in the desktop user's home, not in `\/workspace`/);
});

test("a desktop or phone run's claim lays its kind's skill beside the agent's own", async () => {
  for (const kind of ["desktop", "phone"]) {
    const work = scratch();
    await layOwnSkills(localWorkspace(work), { "cite/SKILL.md": "# Cite\n" }, { computer: kind });
    const name = `${kind}-computer`;
    assert.deepEqual(skillsIn(work), ["cite", name].sort(), kind);
    assert.equal(readFileSync(join(work, ".agents", "skills", name, "SKILL.md"), "utf8"), source(kind));
    assert.equal(readFileSync(join(work, ".agents", "skills", "cite", "SKILL.md"), "utf8"), "# Cite\n");
  }
});

test("a desktop run with no skills of its own still gets its kind's skill", async () => {
  const work = scratch();
  await layOwnSkills(localWorkspace(work), {}, { computer: "desktop" });
  assert.deepEqual(skillsIn(work), ["desktop-computer"]);
});

test("an agent skill of the kind skill's name is the agent's: it stays, and the kind's is not laid", async () => {
  const work = scratch();
  await layOwnSkills(localWorkspace(work), { "phone-computer/SKILL.md": "# Our own phone notes\n" }, { computer: "phone" });
  assert.deepEqual(skillsIn(work), ["phone-computer"]);
  assert.equal(readFileSync(join(work, ".agents", "skills", "phone-computer", "SKILL.md"), "utf8"), "# Our own phone notes\n");
});

test("at a later claim, a skill folder the run added goes and the kind's skill the run rewrote is the kind's again", async () => {
  const work = scratch();
  const ws = localWorkspace(work);
  await layOwnSkills(ws, { "cite/SKILL.md": "# Cite\n" }, { computer: "desktop" });
  const kind = readFileSync(join(work, ".agents", "skills", "desktop-computer", "SKILL.md"), "utf8");
  mkdirSync(join(work, ".agents", "skills", "added-by-the-run"), { recursive: true });
  writeFileSync(join(work, ".agents", "skills", "added-by-the-run", "SKILL.md"), "# Added\n");
  writeFileSync(join(work, ".agents", "skills", "desktop-computer", "SKILL.md"), "# Desktop, as the run left it\n");
  await layOwnSkills(ws, { "cite/SKILL.md": "# Cite\n" }, { computer: "desktop" });
  assert.deepEqual(skillsIn(work), ["cite", "desktop-computer"], "the run's added skill is gone");
  assert.equal(readFileSync(join(work, ".agents", "skills", "desktop-computer", "SKILL.md"), "utf8"), kind, "the kind's text, written back");
});

test("any other computer, or none, gets no kind skill", async () => {
  for (const computer of [undefined, "none", "sandbox", "browser"]) {
    const work = scratch();
    await layOwnSkills(localWorkspace(work), { "cite/SKILL.md": "# Cite\n" }, computer === undefined ? undefined : { computer });
    assert.deepEqual(skillsIn(work), ["cite"], String(computer));
  }
});
// Played once more on this commit.
