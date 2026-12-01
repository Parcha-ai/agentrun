#!/usr/bin/env node
// Mutation check for the runner API (packages/serve/src/runner-api, docs/design/runner-holds-no-tenant-secrets.md section
// 9): each mutant drops one guard a remote runner's custody rests on, in serve's built output, and the test named here
// must fail on it. A guard no test fails without is a guard the suite does not hold; a test no mutant fails proves less
// than its name says. Each mutant runs on a copy of serve's dist and tests (under packages/serve/.mutants, so the copy
// resolves the workspace's node_modules as the original does), never on the build in place. CI's checks shard runs it
// after the build; every mutant must be killed by its named test.
//
//   node scripts/runner-api-mutants.mjs            (after pnpm run build; openssl on PATH, as the tests need)
//   node scripts/runner-api-mutants.mjs M3 M7      (only these)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./is-main.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serve = path.join(root, "packages/serve");

/** Each mutant: the built file it edits (under dist/), its edits (each `from` must be there exactly once), the test files
 *  that run against it, and the test (by a piece of its name) that must fail. */
export const MUTANTS = [
  {
    id: "M1", name: "a claim's store call of runs.get reads any run, its run no longer checked",
    file: "runner-api/claim-scope.js",
    edits: [['["runs.get", ownRunOrShadow],', '["runs.get", always],']],
    tests: ["runner-api-scope.test.mjs"],
    killedBy: "a claim's store call reaches its own run, claim and agent",
  },
  {
    id: "M2", name: "a claim token is taken at the run's current epoch, whatever epoch the call names",
    file: "runner-api/routes.js",
    edits: [["if (!(await deps.store.runs.claimTokenHeld(claim, sha256Hex(token))))", "if (!(await deps.store.runs.claimTokenHeld({ ...claim, epoch: (await deps.store.runs.get(runId)).epoch }, sha256Hex(token))))"]],
    tests: ["runner-api-custody.test.mjs", "runner-remote-lease.test.mjs"],
    killedBy: "a claim route refuses the runner key alone, another run's token, a stale epoch",
  },
  {
    id: "M3", name: "a claim token is held past its claim's lease (claimed_until is not read)",
    file: "store/sqlite/store.js",
    edits: [['const fence = claimFence(claim, clock(), revive ? "revive" : "held");', 'const fence = claimFence(claim, clock(), "revive");']],
    tests: ["runner-api-custody.test.mjs"],
    killedBy: "a claim route refuses the runner key alone, another run's token, a stale epoch",
  },
  {
    id: "M4", name: "a claim route takes the runner key alone when no claim token is sent",
    file: "runner-api/routes.js",
    edits: [
      ["if (!isClaimToken(token) || !Number.isSafeInteger(epoch) || epoch < 0)\n                    throw", "if (false)\n                    throw"],
      ["if (!(await deps.store.runs.claimTokenHeld(claim, sha256Hex(token))))", "if (isClaimToken(token) && !(await deps.store.runs.claimTokenHeld(claim, sha256Hex(token))))"],
    ],
    tests: ["runner-api-custody.test.mjs"],
    killedBy: "a claim route refuses the runner key alone, another run's token, a stale epoch",
  },
  {
    id: "M5", name: "a claim's envelope is built from every tenant's sealed rows (the store's whole secret set)",
    file: "runner-api/envelope.js",
    edits: [["const redaction = [...new Set([...Object.values(secrets), ...(gatewayKey ? [gatewayKey] : [])])];", "const redaction = [...new Set([...Object.values(secrets), ...(await (await import(\"../runner/store-secrets.js\")).storeSecrets(deps.store, deps.sealKey))])];"]],
    tests: ["runner-api-envelope.test.mjs"],
    killedBy: "T3:",
  },
  {
    id: "M6", name: "a sealed write of a claim is made without its owner check (a hand-on of another run's launch)",
    file: "runner/run-child-host.js",
    edits: [['if (from !== claim.runId || typeof id !== "string")', 'if (typeof id !== "string")']],
    tests: ["runner-api-envelope.test.mjs"],
    killedBy: "T7:",
  },
  {
    id: "M7", name: "the source check takes every source",
    file: "runner-api/auth.js",
    edits: [["async allows(remoteAddress) {", "async allows(remoteAddress) {\n            return true;"]],
    tests: ["runner-api-custody.test.mjs"],
    killedBy: "a source outside AGENTRUN_RUNNER_HOSTS is refused",
  },
  {
    id: "M8", name: "the claim cap is ignored: a runner is handed as many claims as it asks for",
    file: "runner-api/routes.js",
    edits: [["const k = Math.min(free, caps.maxClaims - held);", "const k = free;"]],
    tests: ["runner-api-custody.test.mjs"],
    killedBy: "the claim cap",
  },
  {
    id: "M9", name: "a claim's Archil call naming another run's disk is made instead of refused (the disk-ownership check dropped)",
    file: "runner-api/archil.js",
    edits: [["if (disk !== made.disk.id) {", "if (false) {"]],
    tests: ["runner-api-archil.test.mjs"],
    killedBy: "D3a: another run's disk is refused",
  },
  {
    id: "M10", name: "an MCP request reaches a server the claim's agent is not granted (the grant check dropped)",
    file: "runner-api/mcp-proxy.js",
    edits: [["if (!served?.step.pin || !Object.hasOwn(served.step.pin, server)) {", "if (!served?.step.pin) {"]],
    tests: ["runner-api-mcp.test.mjs"],
    killedBy: "D5: a server the claim's agent is not granted is refused",
  },
  {
    id: "M11", name: "an MCP request is sent with its credential before its claim token is checked (another run's token taken)",
    file: "runner-api/routes.js",
    edits: [["if (!(await deps.store.runs.claimTokenHeld(claim, sha256Hex(token))))", "if (!found.route.path.endsWith(\"/mcp/{call}\") && !(await deps.store.runs.claimTokenHeld(claim, sha256Hex(token))))"]],
    tests: ["runner-api-mcp.test.mjs"],
    killedBy: "D5: another run's claim token is refused at the MCP routes",
  },
  {
    id: "M12", name: "an MCP server's answer goes back to the runner uncut (a credential it echoes crosses)",
    file: "runner-api/mcp-proxy.js",
    edits: [["const cut = (text) => (values.length > 0 ? scrub(text, values) : text);", "const cut = (text) => text;"]],
    tests: ["runner-api-mcp.test.mjs"],
    killedBy: "D5: a server that echoes its credential",
  },
  {
    id: "M13", name: "an MCP request of a granted server may call a tool its pin does not hold (the method check dropped)",
    file: "runner-api/mcp-proxy.js",
    edits: [["if (refused !== undefined) {", "if (false) {"]],
    tests: ["runner-api-mcp.test.mjs"],
    killedBy: "D5: a server the claim's agent is not granted is refused, and so is a tool its pin does not hold",
  },
  {
    id: "M14", name: "an MCP request is sent on the credential the claim opened, unchecked since (a server removed mid-claim still reached)",
    file: "runner-api/mcp-proxy.js",
    edits: [["await served.step.beforeCall(server, signal);\n        const entry", "const entry"]],
    tests: ["runner-api-mcp.test.mjs"],
    killedBy: "D5: a server removed while the claim is held",
  },
];

/** Copies what a mutant's tests read (serve's package.json, launcher, dist and test) into `dir`. */
function copyServe(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const entry of ["package.json", "launcher", "dist", "test"]) fs.cpSync(path.join(serve, entry), path.join(dir, entry), { recursive: true });
}

/** Runs `mutant` in a copy of its own: its edits, then its tests, and whether its named test failed. */
export function runMutant(mutant, { keep = false } = {}) {
  const dir = path.join(serve, ".mutants", mutant.id);
  fs.rmSync(dir, { recursive: true, force: true });
  copyServe(dir);
  try {
    const file = path.join(dir, "dist", mutant.file);
    let text = fs.readFileSync(file, "utf8");
    for (const [from, to] of mutant.edits) {
      if (text.split(from).length !== 2) return { ok: false, why: `its edit no longer matches dist/${mutant.file} exactly once; update the mutant (${JSON.stringify(from.slice(0, 80))})` };
      text = text.replace(from, to);
    }
    fs.writeFileSync(file, text);
    const run = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "--test-force-exit", "--import=./test/fixtures/sqlite-guard-register.mjs", ...mutant.tests.map((one) => path.join("test", one))], { cwd: dir, encoding: "utf8", env: { ...process.env, AGENTRUN_TEST_PG_URL: "" }, maxBuffer: 64 * 1024 * 1024, timeout: 600_000 });
    const out = `${run.stdout}${run.stderr}`;
    const failed = out.split("\n").filter((line) => /^\s*✖ /.test(line)).map((line) => line.replace(/^\s*✖ /, "").replace(/ \(\d+(\.\d+)?m?s\)$/, ""));
    if (run.status === 0) return { ok: false, why: "every test passed: no test holds this guard" };
    if (!failed.some((name) => name.includes(mutant.killedBy))) return { ok: false, why: `its named test (${mutant.killedBy}) passed; the failures were: ${failed.join(" | ") || out.slice(-2000)}` };
    return { ok: true };
  } finally {
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (isMain(import.meta)) {
  const only = process.argv.slice(2);
  const chosen = only.length ? MUTANTS.filter((mutant) => only.includes(mutant.id)) : MUTANTS;
  if (chosen.length === 0) {
    console.error(`runner-api-mutants: no mutant named ${only.join(", ")}; they are ${MUTANTS.map((mutant) => mutant.id).join(", ")}`);
    process.exit(2);
  }
  if (!fs.existsSync(path.join(serve, "dist/runner-api/routes.js"))) {
    console.error("runner-api-mutants: packages/serve/dist has no runner API: build first (pnpm run build)");
    process.exit(2);
  }
  let failed = 0;
  for (const mutant of chosen) {
    const began = Date.now();
    const result = runMutant(mutant);
    const seconds = Math.round((Date.now() - began) / 1000);
    if (result.ok) console.log(`ok   ${mutant.id} ${mutant.name}: killed by "${mutant.killedBy}" in ${seconds}s`);
    else {
      failed++;
      console.error(`FAIL ${mutant.id} ${mutant.name}: ${result.why}`);
    }
  }
  fs.rmSync(path.join(serve, ".mutants"), { recursive: true, force: true });
  console.log(`${chosen.length - failed} of ${chosen.length} mutants killed by their named test`);
  process.exit(failed ? 1 : 0);
}
