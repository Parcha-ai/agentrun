// The pane routes with a local stand-in for the sandbox provider. No runner starts a computer.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agent, scratch, serve, withEnv } from "./support.mjs";

const FAKE_DOCKER = new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname;

export async function paneServer(t) {
  const dir = await scratch(t);
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  await mkdir(bin);
  await mkdir(state);
  await writeFile(join(bin, "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${state}'\nexec '${process.execPath}' '${FAKE_DOCKER}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state, AGENTRUN_BOXES: "docker", AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1" }, ["AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW", "DAYTONA_API_KEY"]);
  const server = await serve(t, { runner: false });
  const made = await server.api("POST", "/agents", agent("coder", { computer: { kind: "sandbox", provider: "docker" } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const pane = (options = {}) => server.api("POST", "/agents/coder/runs", { input: { content: "" }, pane: "codex", ...options });
  const live = async () => (await server.store.runs.list({ agentId: "coder" })).filter((row) => !["ended", "stopped", "failed"].includes(row.state)).map((row) => row.id);
  return { server, pane, live };
}
