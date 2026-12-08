// The server's own discover route (POST /native/discover) runs the local CLI (`claude --version`) on the source machine.
// It runs it with nativeEnvironment(), as every other local CLI call does: the person's environment, with no AgentRun
// setting and no secret the launcher holds. A stand-in `claude` on PATH writes the names it was started with and
// whether a fake value reached it; values are fake.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { SECRET_NAMES } from "../dist/secrets.js";
import { NATIVE_CLI_SIGN_IN_KEYS } from "../dist/native/environment.js";
import { serve, withEnv } from "./support.mjs";

test("the discover route runs the local CLI with no AgentRun setting and no secret the launcher holds", { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "agentrun-discover-env-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const canary = `not-a-secret-canary-discover-${process.pid}`, log = join(dir, "seen"), bin = join(dir, "bin");
  for (const sub of [bin, join(dir, "project"), join(dir, "claude-config")]) await mkdir(sub);
  await writeFile(join(bin, "claude"), [
    "#!/bin/sh",
    `env | cut -d= -f1 | sort > ${JSON.stringify(log)}`,
    `if env | grep -q ${JSON.stringify(canary)}; then echo canary-present-yes >> ${JSON.stringify(log)}; fi`,
    'echo "2.1.0 (Claude Code)"',
  ].join("\n") + "\n");
  await chmod(join(bin, "claude"), 0o755);
  const held = SECRET_NAMES.find((name) => !name.startsWith("AGENTRUN_") && !NATIVE_CLI_SIGN_IN_KEYS.includes(name));
  assert.ok(held, "the launcher holds a secret that is neither an AgentRun setting nor a local CLI's own sign-in key");
  withEnv(t, {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    CLAUDE_CONFIG_DIR: join(dir, "claude-config"),
    AGENTRUN_DISCOVER_PROBE_SETTING: canary,
    [held]: canary,
  });
  const { api } = await serve(t, { runner: false });
  const found = await api("POST", "/native/discover", { project: join(dir, "project"), runtime: "claude-code" });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  const seen = (await readFile(log, "utf8")).split("\n").filter(Boolean);
  assert.deepEqual(seen.filter((name) => name.startsWith("AGENTRUN_")), [], "an AgentRun setting reached the local CLI");
  assert.ok(!seen.includes(held), `${held}, a secret the launcher holds, reached the local CLI`);
  assert.ok(!seen.includes("canary-present-yes"), "a fake value set where serve started reached the local CLI");
});
