import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CLAUDE } from "../lib/claude.mjs";
import { runLocal } from "../lib/cli.mjs";
import { CODEX } from "../lib/codex.mjs";
import { GROK } from "../lib/grok.mjs";
import { MUSE } from "../lib/muse.mjs";
import { PI } from "../lib/pi.mjs";
import { runTui } from "../lib/run-tui.mjs";

const TOKEN = "test-token-missing-id";

function scratch(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "fake-tui");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  return {
    dir,
    bin,
    env: {
      HOME: dir,
      XDG_CONFIG_HOME: join(dir, "xdg"),
      XDG_CACHE_HOME: join(dir, "cache"),
      AGENTRUN_API_KEY: TOKEN,
      PATH: process.env.PATH ?? "",
    },
  };
}

/** A stand-in server whose every HTTP request and WebSocket upgrade gets the same status, content-type and body. */
async function standIn(t, { status, body, type = "application/json" }) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(status, { "content-type": type }).end(body);
  });
  server.on("upgrade", (req, socket) => {
    requests.push(`UPGRADE ${req.url}`);
    const payload = Buffer.from(body);
    socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Type: ${type}\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n${body}`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}/v2`, requests };
}

function terminals(bin) {
  const fakeTui = (entry, name, label, harness, variable) => ({
    ...entry,
    run: (given) => runTui({ name, label, harness, variable, program: async () => bin, helper: () => {}, launch: () => {} }, given),
  });
  return [
    { name: "claude", entry: CLAUDE, extra: ["--claude", bin] },
    { name: "codex", entry: CODEX, extra: ["--codex", bin] },
    { name: "pi", entry: { ...PI, loadTui: async () => ({ inertPlain: (s) => String(s), parkOf: () => undefined, runPiTui: () => { throw new Error("unexpected TUI"); } }) }, extra: [] },
    { name: "grok", entry: fakeTui(GROK, "grok", "Grok Build", "grok", "AGENTRUN_GROK_AGENT"), extra: [] },
    { name: "muse", entry: fakeTui(MUSE, "muse", "Muse Code", "muse", "AGENTRUN_MUSE_AGENT"), extra: [] },
  ];
}

async function runTerminal({ entry, name, extra }, argv, env) {
  const out = [];
  const err = [];
  const io = {
    stdin: { isTTY: true },
    stdout: { isTTY: true, write: (text) => (out.push(String(text)), true) },
    stderr: { isTTY: false, write: (text) => (err.push(String(text)), true) },
  };
  const code = await runLocal(entry, [name, ...extra, ...argv], env, io);
  return { code, out: out.join(""), err: err.join("") };
}

test("wrong run id in all five terminals, with and without --base-url, names the server and where to list runs", { timeout: 30_000 }, async (t) => {
  const { bin, env } = scratch(t, "wrong-run-id");
  const { base } = await standIn(t, { status: 404, body: JSON.stringify({ error: { code: "not_found", message: "Run hello not found." } }) });

  for (const terminal of terminals(bin)) {
    const withFlag = await runTerminal(terminal, ["--run", "hello", "--base-url", base], env);
    assert.equal(withFlag.code, 1, `${terminal.name} with --base-url: ${withFlag.err}`);
    assert.equal(
      withFlag.err,
      `agentrun ${terminal.name}: there is no run hello on ${base}, or it isn't yours to see. \`agentrun runs list --base-url ${base}\` shows your runs.\n`,
    );

    const withoutFlag = await runTerminal(terminal, ["--run", "hello"], { ...env, AGENTRUN_BASE_URL: base });
    assert.equal(withoutFlag.code, 1, `${terminal.name} without --base-url: ${withoutFlag.err}`);
    assert.equal(
      withoutFlag.err,
      `agentrun ${terminal.name}: there is no run hello on ${base}, or it isn't yours to see. \`agentrun runs list\` shows your runs.\n`,
    );
  }
});

test("wrong run id with --task in all five terminals says --task was not sent, names the server, and where to list runs", { timeout: 30_000 }, async (t) => {
  const { bin, env } = scratch(t, "wrong-run-id-task");
  const { base } = await standIn(t, { status: 404, body: JSON.stringify({ error: { code: "not_found", message: "Run hello not found." } }) });

  for (const terminal of terminals(bin)) {
    const withFlag = await runTerminal(terminal, ["--run", "hello", "--task", "continue", "--base-url", base], env);
    assert.equal(withFlag.code, 1, `${terminal.name} with --base-url: ${withFlag.err}`);
    assert.equal(
      withFlag.err,
      `agentrun ${terminal.name}: --task was not sent: there is no run hello on ${base}, or it isn't yours to see. \`agentrun runs list --base-url ${base}\` shows your runs.\n`,
    );

    const withoutFlag = await runTerminal(terminal, ["--run", "hello", "--task", "continue"], { ...env, AGENTRUN_BASE_URL: base });
    assert.equal(withoutFlag.code, 1, `${terminal.name} without --base-url: ${withoutFlag.err}`);
    assert.equal(
      withoutFlag.err,
      `agentrun ${terminal.name}: --task was not sent: there is no run hello on ${base}, or it isn't yours to see. \`agentrun runs list\` shows your runs.\n`,
    );
  }
});

test("wrong agent id in all five terminals has no server code (not_found:) behind the sentence", { timeout: 30_000 }, async (t) => {
  const { bin, env } = scratch(t, "wrong-agent-id");
  const { base } = await standIn(t, { status: 404, body: JSON.stringify({ error: { code: "not_found", message: "Nothing is at this path." } }) });

  for (const terminal of terminals(bin)) {
    const result = await runTerminal(terminal, ["--agent", "wrong-id", "--base-url", base], env);
    assert.equal(result.code, 1, `${terminal.name}: ${result.err}`);
    assert.doesNotMatch(result.err, /not_found:/);
    assert.equal(
      result.err,
      `agentrun ${terminal.name}: creating a run\nagentrun ${terminal.name}: there is no agent wrong-id on this server, so no run was started. \`agentrun agents list --base-url ${base}\` shows the ids, or name another with --agent AGENT_ID.\n`,
    );
  }
});

test("401, 403, 410, no route, and a proxy 404 keep their answers and do not send the reader to runs list", { timeout: 30_000 }, async (t) => {
  const { bin, env } = scratch(t, "run-other-refusals");
  const claude = terminals(bin)[0];

  const cases = [
    {
      label: "401",
      response: { status: 401, body: JSON.stringify({ error: { code: "unauthorized", message: "Invalid key." } }) },
      exit: 1,
      match: /Invalid key\./,
    },
    {
      label: "403",
      response: { status: 403, body: JSON.stringify({ error: { code: "forbidden", message: "Only its owner may attach." } }) },
      exit: 1,
      match: /Only its owner may attach\./,
    },
    {
      label: "410",
      response: { status: 410, body: JSON.stringify({ error: { code: "gone", message: "Run is gone." } }) },
      exit: 1,
      match: /Run is gone\./,
    },
    {
      label: "no route",
      response: { status: 404, body: JSON.stringify({ error: { code: "not_found", message: "no route /typo/runs/hello" } }) },
      exit: 1,
      exact: "Run hello was not found.\n",
    },
    {
      label: "proxy 404",
      response: { status: 404, body: "<html>404 Not Found</html>", type: "text/html" },
      exit: 1,
      exact: "Run hello was not found.\n",
    },
  ];

  for (const item of cases) {
    const { base } = await standIn(t, item.response);
    const result = await runTerminal(claude, ["--run", "hello", "--base-url", base], env);
    assert.equal(result.code, item.exit, `${item.label}: ${result.err}`);
    assert.doesNotMatch(result.err, /runs list/, `${item.label}: should not send to runs list`);
    if (item.exact !== undefined) assert.equal(result.err, item.exact, item.label);
    else assert.match(result.err, item.match, item.label);
  }
});
