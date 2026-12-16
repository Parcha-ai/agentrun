// The browser's prompt, one text (pi-browser's browserSection) on every harness the browser is bound on. pi renders it
// from its durable extension (runner-browser-native.test.mjs counts it in the model's request); Codex and Claude Agents
// render no extension's section, so the CLI spec's system prompt carries it, keyed off the browser's tools being in the
// session, never off the revision naming it. The section and the browser's skill name only tools the browser's contract
// has. A run the browser is bound to gets the browser skill beside its own, whatever its computer.
//
// The reproduction this guards: a Codex agent granted the browser, asked to check a site's design, read the page as text
// with web_fetch, called the design unverified and asked the person for a screenshot: its prompt never said the browser
// was there or how to use it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { answerOffMachine } from "./fixtures/off-machine.mjs";
import { specFor } from "./runner-spec-support.mjs";
import { linkHarnesses } from "./support.mjs";

const { BROWSER_TOOLS, browserSection } = await import("@parcha/pi-browser");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { FAUX_BROWSER_ENV, toolOf } = await import("../dist/tools.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { BROWSER_SKILL } = await import("../dist/workspace/index.js");

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
/** Test keys, no real ones. */
const BROWSERBASE = { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project" };
/** The run's one ledger as the adapter loop hands it: its booking (`paid`) is what binds the browser (browserListed). */
const LEDGER = { paid: { admit: async () => {}, settle: async () => {} }, pause: async () => {} };
/** The section's first line, as browserSection writes it. */
const OPENS = "You control one remote browser:";
/** The claim's sweep of older sessions asks Browserbase's API on the test keys: answered here as unreachable, never sent. */
const offMachine = answerOffMachine(["api.browserbase.com"]);

// Each CLI harness's model on a dead loopback port: the spec is built, never run, so no model request is made.
const DEAD = "http://127.0.0.1:9";
const linked = async (_server, _seal, dir) => linkHarnesses(dir);
const PLANE = { plane: { browser: "browserbase" } };
const PI = { build: adapterRunSpecFromLaunch, body: {}, launch: PLANE, env: { [FAUX_ENV]: "faux", [FAUX_BROWSER_ENV]: FAUX_BROWSER } };
const CODEX = { before: linked, build: cliRunSpecFromLaunch, body: { harness: "codex" }, launch: { harness: "codex", model: { provider: "openai", modelId: "gpt-6.1-sol" }, ...PLANE }, env: { AGENT_MODEL_BASE_URL: `${DEAD}/v1`, AGENT_MODEL: "gpt-6.1-sol", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL_PRICE: "1,2,0.5", [FAUX_BROWSER_ENV]: FAUX_BROWSER } };
const CLAUDE = { before: linked, build: cliRunSpecFromLaunch, body: { harness: "claude-agent" }, launch: { harness: "claude-agent", model: { provider: "anthropic", modelId: "claude-opus-5-5" }, ...PLANE }, env: { ANTHROPIC_API_KEY: "not-a-secret", ANTHROPIC_BASE_URL: DEAD, [FAUX_BROWSER_ENV]: FAUX_BROWSER } };

const systemText = (spec) => [spec.session.system].flat().join("\n");
const count = (text, part) => text.split(part).length - 1;
const browserNames = new Set(BROWSER_TOOLS.map((tool) => tool.name));
const sessionNames = (spec) => spec.session.tools.map((tool) => tool.name);
const skillsIn = (folder) => readdirSync(join(folder, ".agents", "skills")).sort();

/** A spec on harness `given`, its revision granting `tools`, with the run's ledger booking unless `ledger` is false. */
const specOn = (t, given, tools, { ledger = true, skills } = {}) =>
  specFor(t, { ...(given.before ? { before: given.before } : {}), build: given.build, body: { ...given.body, tools }, launch: given.launch, env: given.env, keys: BROWSERBASE, ...(ledger ? { ledger: LEDGER } : {}), ...(skills ? { skills } : {}) });

for (const [name, given] of [["Codex", CODEX], ["Claude Agents", CLAUDE]]) {
  test(`${name}: a run with the browser bound carries the browser's section in its system prompt, once, the text pi renders`, { timeout: 120_000 }, async (t) => {
    const { spec } = await specOn(t, given, ["read", "web_fetch", "browser"]);
    assert.ok(sessionNames(spec).some((tool) => browserNames.has(tool)), `the browser's tools are in the session: ${sessionNames(spec)}`);
    const text = systemText(spec);
    assert.equal(count(text, OPENS), 1, `the section once: ${text.slice(0, 800)}`);
    // The same text pi's extension renders for these tools (its idle release, its downloads and uploads as offered, its
    // driver's run).
    const offered = sessionNames(spec);
    const own = (actionsOnly) => browserSection({ idleReleaseS: 180 }, { downloads: offered.includes("browser_downloads"), upload: offered.includes("browser_upload"), signedIn: false, driver: { actionsOnly } });
    assert.ok(text.includes(`# Browser\n${own(true)}`) || text.includes(`# Browser\n${own(false)}`), `the section is browserSection's own text:\n${text}`);
    assert.match(text, /Never ask the user for a screenshot or a description of a page you can open yourself/);
    // # Web points at the browser for a page's look, and the browser's section follows it.
    assert.match(text, /# Web\n[^\n]*web_fetch reads a page's text and keeps no session: use the browser when the page's look, layout, images or behavior matter, or when it needs a sign-in or an earlier page\./);
    assert.ok(text.indexOf("# Web") < text.indexOf("# Browser"), "after # Web");
  });

  test(`${name}: a run without the browser bound carries none of the section`, { timeout: 120_000 }, async (t) => {
    for (const [why, tools, options] of [["not granted", ["read", "web_fetch"], {}], ["granted, with no ledger booking (never bound)", ["read", "web_fetch", "browser"], { ledger: false }]]) {
      const { spec } = await specOn(t, given, tools, options);
      assert.deepEqual(sessionNames(spec).filter((tool) => browserNames.has(tool)), [], `${why}: no browser tool`);
      const text = systemText(spec);
      assert.equal(count(text, OPENS), 0, `${why}: no section`);
      assert.doesNotMatch(text, /# Browser/, why);
      assert.match(text, /web_fetch keeps no session: a page behind a sign-in, or one that needs an earlier page, goes through the browser where you have one\./, `${why}: # Web as before`);
    }
  });
}

test("pi: the spec's system prompt carries none of the browser's section (its extension renders it, once), and # Web points at the browser", { timeout: 120_000 }, async (t) => {
  const { spec } = await specOn(t, PI, ["read", "web_fetch", "browser"]);
  const text = systemText(spec);
  assert.equal(count(text, OPENS), 0, "the extension's section is pi's to render");
  assert.match(text, /web_fetch reads a page's text and keeps no session: use the browser when the page's look/);
});

/** Every name in `text` that reads as a tool's: a tool list's `- name:` bullets and the snake_case words. */
function toolishNames(text) {
  const names = new Set();
  for (const match of text.matchAll(/^- ([a-z_]+):/gm)) names.add(match[1]);
  for (const match of text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)) names.add(match[0]);
  return [...names];
}
/** The names the browser's contract has: its tools and every parameter of them. */
const contractNames = (() => {
  const names = new Set(BROWSER_TOOLS.map((tool) => tool.name));
  const walk = (schema) => {
    if (!schema || typeof schema !== "object") return;
    for (const [key, value] of Object.entries(schema.properties ?? {})) { names.add(key); walk(value); }
    walk(schema.items);
  };
  for (const tool of BROWSER_TOOLS) walk(tool.parameters);
  return names;
})();
/** A name the text may use: the contract's, or another tool this server has (web_fetch, read). */
const known = (name) => contractNames.has(name) || toolOf(name) !== undefined;

test("the check below catches a tool the contract does not have", () => {
  assert.deepEqual(toolishNames("- navigate: open a page.\nCall browser_extract, then web_fetch.").filter((name) => !known(name)).sort(), ["browser_extract", "navigate"]);
});

test("the browser's section, every way it renders, and its skill name only tools the browser's contract has (or another of this server's tools)", () => {
  const sections = [
    browserSection({ idleReleaseS: 180 }),
    browserSection({ idleReleaseS: 180 }, { downloads: true, upload: true, signedIn: true }),
    browserSection({ idleReleaseS: 180 }, { downloads: true, upload: true, signedIn: true, driver: { actionsOnly: true } }),
  ];
  for (const text of [...sections, BROWSER_SKILL.text]) {
    assert.deepEqual(toolishNames(text).filter((name) => !known(name)), [], `names no tool the contract lacks:\n${text}`);
    const words = text.replace(/\s+/g, " ");
    for (const tool of ["run", "snapshot", "screenshot", "browser_read", "browser_release", "goto", "save_as"]) assert.match(words, new RegExp(`\\b${tool}\\b`), `names ${tool}`);
    assert.match(words, /never ask the user for a screenshot or a description of a page you can open/i);
    assert.match(words, /no navigate or extract tool/);
  }
  // A file the run delivers is save_as's: without it a capture is kept only as evidence, and what was saved is the
  // answer's saved: line to read.
  for (const text of sections) {
    assert.match(text, /To deliver an image as a file, call screenshot with save_as \("save_as":"<name>\.png"\); without save_as the image is kept only as evidence\./);
    assert.match(text, /read the answer's saved: line and report what it actually saved/);
  }
});

// The browser's skill (kind-skills.ts), laid beside the agent's own wherever the browser is bound to the run.
for (const [name, given] of [["pi", PI], ["Codex", CODEX], ["Claude Agents", CLAUDE]]) {
  test(`${name}: a run the browser is bound to gets the browser skill beside its own; one without the browser, or with it granted and never bound, gets none`, { timeout: 120_000 }, async (t) => {
    const CITE = { "cite/SKILL.md": "---\nname: cite\ndescription: Cite.\n---\nCite.\n" };
    const bound = await specOn(t, given, ["read", "browser"], { skills: CITE });
    assert.deepEqual(skillsIn(bound.workFolder), ["browser", "cite"]);
    assert.equal(readFileSync(join(bound.workFolder, ".agents", "skills", "browser", "SKILL.md"), "utf8"), BROWSER_SKILL.text);
    if (given === PI) assert.match(systemText(bound.spec), /^- browser: .*\.agents\/skills\/browser\/SKILL\.md/m, "listed in pi's prompt as the agent's own are");
    for (const [why, tools, options] of [["not granted", ["read"], {}], ["never bound (no ledger booking)", ["read", "browser"], { ledger: false }]]) {
      const { spec, workFolder } = await specOn(t, given, tools, { ...options, skills: CITE });
      assert.deepEqual(skillsIn(workFolder), ["cite"], why);
      assert.doesNotMatch(systemText(spec), /^- browser: |<skill name="browser">/m, why);
    }
  });
}

// Last: every fetch above to a vendor's API was answered here (answerOffMachine), so the rows ran with no network and
// no real key, and none went anywhere else.
test("no test here leaves this machine", () => {
  assert.deepEqual(offMachine.refused, [], "every fetch off this machine is one answered here");
});
