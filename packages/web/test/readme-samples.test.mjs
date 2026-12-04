// Every ```js sample in the README runs as written against this package's build, on fakes: each runs on its own in a
// child process with no network (fixtures/readme-preload.mjs), its `@parcha/agentrun-web` pointed at the build with
// createWeb and jevWebDecider on fakes (fixtures/readme-fakes.mjs), and every key it reads from the environment a fake
// one. Each search and fetch a sample makes must answer: a search its results, a fetch its page, and none fails unless
// the sample shows the words it fails with. The README shows the setup AgentRun's server ships (Jev ranking search
// results, a fetch that finds an objective), and the receipt it shows must have a real receipt's shape.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CANARY } from "./fixtures/faux-parallel.mjs";

const README_FILE = new URL("../README.md", import.meta.url);
/** None in a copy of the package without its README: every test here is then skipped. */
const README = existsSync(README_FILE) ? readFileSync(README_FILE, "utf8") : undefined;
const NO_README = README === undefined && "no README beside this copy of the package";
const PRELOAD = new URL("./fixtures/readme-preload.mjs", import.meta.url).href;
const FAKES = new URL("./fixtures/readme-fakes.mjs", import.meta.url).href;
const blocks = (lang) => [...(README ?? "").matchAll(new RegExp(`^\`\`\`${lang}\\n([\\s\\S]*?)^\`\`\`$`, "gm"))].map((match) => match[1]);
const samples = blocks("js");
/** Keys no one holds, for each key a sample may read; nothing a sample sends leaves the machine. */
const KEYS = { TYPESAFE_API_KEY: "fake-test-key", PARALLEL_API_KEY: CANARY, EXA_API_KEY: "fake-test-key", FIRECRAWL_API_KEY: "fake-test-key" };

/** The searches and fetches sample `code` made, run as a child process. */
function run(code, name) {
  const dir = mkdtempSync(join(tmpdir(), "web-readme-samples-"));
  try {
    const file = join(dir, `${name}.mjs`);
    const out = join(dir, "calls.json");
    writeFileSync(file, code.replaceAll('from "@parcha/agentrun-web"', `from ${JSON.stringify(FAKES)}`));
    const child = spawnSync(process.execPath, ["--import", PRELOAD, file], { encoding: "utf8", timeout: 100_000, env: { ...process.env, ...KEYS, README_SAMPLE_CALLS: out } });
    assert.equal(child.status, 0, `${name} exited ${child.status} (${child.signal ?? "no signal"}):\n${child.stderr}\n--- sample ---\n${code}`);
    return JSON.parse(readFileSync(out, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ran = [];
for (const [i, code] of samples.entries()) {
  test(`README sample ${i + 1} runs as written, and each search and fetch it makes answers`, { timeout: 120_000 }, () => {
    const calls = run(code, `sample-${i + 1}`);
    assert.ok(calls.length > 0, `sample ${i + 1} makes no search or fetch:\n${code}`);
    for (const { op, args, answer } of calls) {
      const what = `sample ${i + 1}: ${op}(${JSON.stringify(args[0])})`;
      // A failed fetch says why in `refused` (the guard's) or `error`; a failed search in `error`.
      const failed = answer.error ?? (op === "fetch" && answer.ok === false ? answer.refused ?? "a fetch that read no page" : undefined);
      if (failed !== undefined) {
        assert.ok(code.includes(failed.slice(0, 60)), `${what} failed, and the sample does not show its words: ${failed}`);
        continue;
      }
      if (op === "search") assert.ok(answer.results.length > 0, `${what} found no results`);
      else assert.ok(answer.text || answer.found?.length, `${what} read no page: ${JSON.stringify(answer).slice(0, 300)}`);
    }
    ran.push(...calls);
  });
}

test("the README has a search and a fetch, and shows the shipped setup: Jev ranking search results, a fetch that finds an objective", { skip: NO_README }, () => {
  assert.ok(samples.some((code) => /\.search\(/.test(code)), "a search sample");
  assert.ok(samples.some((code) => /\.fetch\(/.test(code)), "a fetch sample");
  assert.ok(samples.some((code) => /jevWebDecider\(/.test(code) && /judge: \{ decider: jev\.decider \}/.test(code)), "a sample builds Jev's web decider and judges with it");
  assert.ok(samples.some((code) => /\.fetch\([^)]*find:/s.test(code)), "a sample fetches to find an objective");
  assert.doesNotMatch(README, /"drop"`?,? (?:is )?the default/i, "ranking, not drop, is the default");
});

/** Where `shown` (the README's) has a key `real` lacks, or a shape `real` does not have: its path; none when it fits. */
function misfits(shown, real, path = "receipt") {
  if (Array.isArray(shown)) {
    if (!Array.isArray(real)) return [`${path} is ${typeof real} in a real receipt, a list in the README`];
    return shown.flatMap((one, i) => (real.some((each) => misfits(one, each).length === 0) ? [] : [`${path}[${i}] fits no entry of the real ${path}: ${misfits(one, real[0] ?? {}, `${path}[${i}]`).join("; ")}`]));
  }
  if (shown === null || typeof shown !== "object") return [];
  if (real === null || typeof real !== "object" || Array.isArray(real)) return [`${path} is ${JSON.stringify(real)} in a real receipt, an object in the README`];
  return Object.keys(shown).flatMap((key) => (key in real ? misfits(shown[key], real[key], `${path}.${key}`) : [`${path}.${key} is in no real receipt`]));
}

test("the receipt the README shows is a real receipt's shape: the same fields, each where a real one has it", { skip: NO_README }, () => {
  const shown = blocks("json").map((text) => JSON.parse(text)).filter((one) => one && typeof one === "object" && "op" in one && "tries" in one);
  assert.equal(shown.length, 1, "the README shows one receipt");
  const [receipt] = shown;
  const real = ran.map((call) => call.receipt).filter((one) => one.op === receipt.op);
  assert.ok(real.length > 0, `the samples made no ${receipt.op} to hold the README's receipt to (run the whole file)`);
  const fits = real.filter((one) => misfits(receipt, one).length === 0 && Object.keys(one).every((key) => key in receipt));
  assert.ok(fits.length > 0, `no ${receipt.op} a sample made has the README receipt's fields. Against the closest:\n${misfits(receipt, real.at(-1)).join("\n")}\nfields it lacks: ${Object.keys(real.at(-1)).filter((key) => !(key in receipt)).join(", ")}`);
});
