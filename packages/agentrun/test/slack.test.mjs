// agentrun slack bridge (slack.mjs): the Slack bridge from PATH, handed the AgentRun this command talks to. Its address
// and token are filled only when not set, the token only with the address it came with; with no bridge installed, it
// says how to get one. The server's own slack commands stay as they are beside it.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { cli, scratch } from "./support.mjs";

/** A folder with an agentrun-slack that prints the two settings this command fills, and its arguments. */
function bridgeOn(dir) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "agentrun-slack"), '#!/bin/sh\nprintf "url=%s key=%s args=%s\\n" "$AGENTRUN_BASE_URL" "${AGENTRUN_API_KEY:+set}" "$*"\nexit 3\n');
  chmodSync(join(bin, "agentrun-slack"), 0o755);
  return bin;
}

test("agentrun slack bridge with no agentrun-slack on PATH says how to get it (exit 2)", async () => {
  const { env } = scratch("slack");
  const run = await cli({ ...env, PATH: "/nonexistent" }, ["slack", "bridge"]);
  assert.equal(run.code, 2, run.err);
  assert.match(run.err, /agentrun-slack command, and none is on PATH/);
  assert.match(run.err, /npx @parcha\/agentrun-slack/);
});

test("agentrun slack bridge runs agentrun-slack with AgentRun's address and key filled, its exit code passed on; an address with no token for it does not start the bridge", async () => {
  const { dir, env } = scratch("slack");
  const path = { ...env, PATH: `${bridgeOn(dir)}${delimiter}${env.PATH}` };
  const filled = await cli({ ...path, AGENTRUN_API_KEY: "not-a-secret" }, ["slack", "bridge", "--base-url", "https://agentrun.example/prefix"]);
  assert.equal(filled.code, 3, filled.err);
  assert.equal(filled.out, "url=https://agentrun.example/prefix key=set args=\n");
  const own = await cli({ ...path, AGENTRUN_BASE_URL: "https://elsewhere.example/v2", AGENTRUN_API_KEY: "not-a-secret" }, ["slack", "bridge"]);
  assert.equal(own.code, 3, own.err);
  assert.equal(own.out, "url=https://elsewhere.example key=set args=\n");
  const keyless = await cli({ ...path, AGENTRUN_BASE_URL: "https://elsewhere.example" }, ["slack", "bridge"]);
  assert.equal(keyless.code, 4, keyless.err);
  assert.match(keyless.err, /No token for https:\/\/elsewhere\.example/);
  assert.equal(keyless.out, "", "no token goes to an address this command did not find, and the bridge does not start");
  const help = await cli(path, ["slack", "bridge", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /Usage: agentrun slack bridge/);
  assert.match(help.out, /SLACK_BOT_TOKEN/);
  // The server's Slack notification commands are still theirs.
  const settings = await cli(path, ["slack", "get", "--help"]);
  assert.equal(settings.code, 0, settings.err);
  assert.match(settings.out, /Usage: agentrun slack get/);
});
