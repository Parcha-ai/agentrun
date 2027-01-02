// scripts/capabilities-diff.mjs on real servers: each started once from a names file (fake names, placeholder values, the
// faux model, loopback), then compared through the script's CLI. A TypeSafe key on one side alone is named as Jev's
// decision line and fails; the same names on both sides pass; an allowlist entry lets a named difference through, and an
// entry that matches no difference fails as stale. A Parallel key shows in what web_search resolves to. A key in the
// shell's environment never reaches a started server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_ALLOW, parseAllow, parseNames, project, startServer } from "../../scripts/capabilities-diff.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/capabilities-diff.mjs", import.meta.url));
const A_NAMES = fileURLToPath(new URL("./a-names.txt", import.meta.url));
const B_NAMES = fileURLToPath(new URL("./b-names.txt", import.meta.url));
const JEV_LINE = "decisions.jev.available: a=false b=true";

/** The script's CLI with `args`: its exit code and its stdout and stderr lines. */
const cli = (args) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, AGENTRUN_TELEMETRY: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out: out.split("\n").filter(Boolean), err: err.split("\n").filter(Boolean) }));
  });

let dir;
let servers;
let envRun;
const allowFile = async (name, entries) => {
  const file = join(dir, `${name}.json`);
  await writeFile(file, JSON.stringify(entries));
  return file;
};

before(async () => {
  dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "capabilities-diff-test-"));
  const base = parseNames(await readFile(A_NAMES, "utf8"));
  const typesafe = join(dir, "typesafe-names.txt");
  await writeFile(typesafe, [...base, "TYPESAFE_API_KEY"].join("\n"));
  const empty = await allowFile("empty", []);
  // The names-file mode end to end, beside the servers this file reuses for the rest.
  envRun = cli(["--a-env", A_NAMES, "--b-env", typesafe, "--allow", empty]);
  const [a, same, jev, parallel] = await Promise.all([startServer(base), startServer(parseNames(await readFile(B_NAMES, "utf8"))), startServer([...base, "TYPESAFE_API_KEY"]), startServer([...base, "PARALLEL_API_KEY"])]);
  servers = { a, same, jev, parallel };
}, { timeout: 120_000 });

after(async () => {
  await envRun?.catch(() => undefined);
  await Promise.all(Object.values(servers ?? {}).map((server) => server.stop()));
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("a TypeSafe key on one side alone, every other name the same, fails on Jev's decision line alone (started from names files)", async (t) => {
  const { code, out, err } = await envRun;
  t.diagnostic(out.join("\n"));
  assert.equal(code, 1, [...out, ...err].join("\n"));
  // The one deploy-relevant key that differs is the one line: nothing else the two servers offer differs.
  assert.deepEqual(out, [JEV_LINE], out.join("\n"));
  assert.deepEqual(err.filter((line) => line.includes("refused a connection")), [], "no started server reached past loopback");
});

test("the same names on both sides: no difference, exit 0, one summary line", async () => {
  const { code, out, err } = await cli(["--a", servers.a.base, "--b", `${servers.same.base}/v2/`, "--allow", await allowFile("none", [])]);
  assert.equal(code, 0, [...out, ...err].join("\n"));
  assert.equal(out.length, 1, out.join("\n"));
  assert.match(out[0], /^capabilities-diff: no difference in \d+ keys$/);
});

test("an allowlist entry for the difference lets it through, by its key or a glob", async () => {
  for (const key of ["decisions.jev.available", "decisions.jev.*"]) {
    const { code, out, err } = await cli(["--a", servers.a.base, "--b", servers.jev.base, "--allow", await allowFile("jev", [{ key, why: "the test's intended difference" }])]);
    assert.equal(code, 0, [...out, ...err].join("\n"));
    assert.match(out[0], /\(1 allowed\)$/);
    assert.ok(err.includes(`allowed ${JEV_LINE}`), err.join("\n"));
  }
});

test("an entry that matches no difference fails as stale, and lets nothing else through", async () => {
  const stale = await cli(["--a", servers.a.base, "--b", servers.jev.base, "--allow", await allowFile("stale", [{ key: "decisions.jev.available", why: "intended" }, { key: "harnesses.codex.available", why: "gone" }])]);
  assert.equal(stale.code, 1, [...stale.out, ...stale.err].join("\n"));
  assert.deepEqual(stale.out, ["stale allow entry: harnesses.codex.available: it matches no difference (gone)"]);
  const other = await cli(["--a", servers.a.base, "--b", servers.jev.base, "--allow", await allowFile("other", [{ key: "web.*", why: "another part" }])]);
  assert.equal(other.code, 1);
  assert.deepEqual(other.out, [JEV_LINE, "stale allow entry: web.*: it matches no difference (another part)"]);
});

test("an allowlist entry with no why is refused", async () => {
  const { code, err } = await cli(["--a", servers.a.base, "--b", servers.jev.base, "--allow", await allowFile("bare", [{ key: "decisions.jev.available" }])]);
  assert.equal(code, 2);
  assert.match(err.join("\n"), /entry 0 \(decisions\.jev\.available\) has no why/);
});

test("a Parallel key shows in what the web tools resolve to, and in Parallel's decision line", async () => {
  const { code, out } = await cli(["--a", servers.a.base, "--b", servers.parallel.base, "--allow", await allowFile("none", [])]);
  assert.equal(code, 1);
  for (const line of ["web.web_search.pi: a=firecrawl-keyless b=parallel", "web.web_fetch.pi: a=firecrawl-keyless b=parallel", "decisions.parallel.available: a=false b=true", "decisions.parallel.route: a=absent b=parallel"]) assert.ok(out.includes(line), `${line}\n${out.join("\n")}`);
});

test("the projection holds the five parts alone, and no started server reached past loopback", async () => {
  const caps = await (await fetch(`${servers.a.base}/v2/capabilities`)).json();
  const keys = Object.keys(project(caps));
  assert.deepEqual(keys.filter((key) => !/^(decisions|harnesses|tools|web)\.|^features\.browser$/.test(key)), []);
  for (const part of ["decisions.jev.available", "harnesses.pi.available", "tools.web_search.available", "web.web_search.pi", "features.browser"]) assert.ok(keys.includes(part), part);
  for (const server of Object.values(servers)) assert.deepEqual(server.refused(), []);
});

test("a started server reads its names file alone: a key in this shell's environment does not reach it", async () => {
  const before = process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY = "fake-test-key";
  let server;
  try {
    server = await startServer(parseNames(await readFile(A_NAMES, "utf8")));
  } finally {
    if (before === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = before;
  }
  try {
    const caps = await (await fetch(`${server.base}/v2/capabilities`)).json();
    assert.equal(project(caps)["decisions.jev.available"], false);
  } finally {
    await server.stop();
  }
});

test("the checked-in allowlist parses, each entry with its why; a names file holds names alone", async () => {
  parseAllow(await readFile(DEFAULT_ALLOW, "utf8"), DEFAULT_ALLOW);
  assert.throws(() => parseNames("TYPESAFE_API_KEY=x\n"), /holds a value/);
  assert.deepEqual(parseNames("# a comment\nA_KEY\n\nB_KEY # trailing\nA_KEY\n"), ["A_KEY", "B_KEY"]);
});
