// A run's own process is handed the claim's keys over descriptor 3 (run-child-host.ts), and secrets.ts takes them off its
// environment as it loads: the process carries the run's carried keys from what its pipe handed it, never from its
// environment. Here a real process is started as a runner starts one (`node --import dist/secrets.js`, the keys on
// descriptor 3, the carried names on AGENTRUN_CARRIED_KEYS), builds its redactor as run-child.ts does, and writes a
// rollout line over 32 KiB holding the key through a native journal: it reads back cut, with no halt.
// Keys are made at run time, never real.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

const { encode, SECRETS_FD_ENV, SECRETS_LEN_ENV } = await import("../dist/secrets.js");
const { CARRIED_NAMES_ENV } = await import("../dist/runner/redact.js");
const SERVE = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const FIXTURE = new URL("./fixtures/child-carried-journal.mjs", import.meta.url).pathname;

/** What the fixture saw, run as a run's own process handed `pairs` and told to carry `names`. */
function runChild(pairs, names) {
  const bytes = encode(pairs);
  const env = { PATH: process.env.PATH ?? "", [SECRETS_FD_ENV]: "3", [SECRETS_LEN_ENV]: String(bytes.length), [CARRIED_NAMES_ENV]: names.join(",") };
  const child = spawn(process.execPath, ["--import", `${SERVE}/dist/secrets.js`, FIXTURE, SERVE, names[0]], { env, stdio: ["ignore", "pipe", "inherit", "pipe"] });
  child.stdio[3].end(bytes);
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`the process ended ${code}: ${out}`))));
  });
}

test("a run's own process carries a key its pipe handed it: a native journal line over 32 KiB holding it reads back cut, with no halt", async () => {
  const key = `fc-${randomBytes(16).toString("hex")}`;
  const seen = await runChild([["FIRECRAWL_API_KEY", key]], ["FIRECRAWL_API_KEY"]);
  assert.equal(seen.envHolds, false, "the key is not on the process's environment (secrets.ts took it off)");
  assert.equal(seen.handed, true, "the pipe handed it");
  assert.deepEqual(seen.unhanded, [], "every carried name found");
  assert.equal(seen.halted, undefined, `no halt: ${seen.halted}`);
  assert.equal(seen.error, undefined, `no error: ${seen.error}`);
  assert.equal(seen.blobs, 1);
  assert.equal(seen.readsBackCut, true, "the line reads back with the key cut in place");
  assert.equal(seen.storeHoldsKey, false, "the store holds no key");
});

test("a run's own process told to carry a name its pipe did not hand refuses the write: halted, nothing of the record stored", async () => {
  const seen = await runChild([["OPENAI_API_KEY", `sk-${randomBytes(16).toString("hex")}`]], ["FIRECRAWL_API_KEY"]);
  assert.deepEqual(seen.unhanded, ["FIRECRAWL_API_KEY"]);
  assert.match(seen.halted ?? "", /carries FIRECRAWL_API_KEY, which its process was not handed/);
  assert.match(seen.error ?? "", /was not handed/);
});
