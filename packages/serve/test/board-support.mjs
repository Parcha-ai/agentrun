// Start a fresh local CLI, attach one virtual board and save an agent with an explicit grant.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { agent, client, launchFor, printed, scratch } from "./support.mjs";
import { until } from "./trigger-support.mjs";
import { startVirtualBoard } from "../../../examples/board/virtual.mjs";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const MODEL = new URL("./fixtures/faux-board-dance.mjs", import.meta.url).pathname;

export async function pairedBoard(t) {
  const data = join(await scratch(t), "agents");
  const token = "ar_test_" + randomBytes(20).toString("hex");
  const child = spawn(process.execPath, [CLI, "--data", data, "--port", "0", "--faux", MODEL], {
    env: { ...process.env, AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: token, AGENTRUN_TELEMETRY: "0" }, stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
  });
  const banner = await printed(child, /^Open /m);
  const launch = new URL(/^Open (http:\/\/127\.0\.0\.1:\d+\/\?launch=\S+)/m.exec(banner)[1]);
  const baseUrl = launch.origin + "/v2";
  launchFor({ baseUrl, launchCode: launch.searchParams.get("launch") });
  const api = client(baseUrl, token);
  const issued = await api("POST", "/computers/pairings", {});
  assert.equal(issued.status, 201);
  const board = await startVirtualBoard({ server: launch.origin, code: issued.body.code });
  t.after(() => board.close());
  await until(async () => (await api("GET", "/computers")).body.paired.find((p) => p.id === board.computer && p.online));
  const saved = await api("POST", "/agents", agent("responder", {
    computer: { kind: "embedded", provider: board.computer }, tool_settings: { embedded: { permission: "allow" } },
  }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  return { api, baseUrl, board };
}
