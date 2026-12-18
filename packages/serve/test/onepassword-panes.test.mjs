// A pane's keys from 1Password: the owner's grants (src/onepassword/grants.ts), `agentrun-secret` as the pane's tool
// bridge finds it in a command's text (secret-command.ts), the values a command gets (pane-secrets.ts, through a claim's
// lease over the fake at the SDK's boundary), and the bridge running it with them in its own process's environment in the
// sandbox (runner/pane-bridge.ts), the CLI's never. The sandbox is the stand-in whose process calls run real programs on
// this machine (workspace-fake-processes.mjs).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeMaker } from "../dist/onepassword/fake.js";
import { checkGrants, grantedTo, readGrants, SECRET_GRANTS_KEY } from "../dist/onepassword/grants.js";
import { VaultLease } from "../dist/onepassword/lease.js";
import { paneSecrets } from "../dist/onepassword/pane-secrets.js";
import { lineMask } from "../dist/onepassword/screen-mask.js";
import { SECRET_USAGE, secretAsk } from "../dist/onepassword/secret-command.js";
import { sealColumn, sealedAt } from "../dist/store/seal.js";
import { encodedOutput, onePasswordFixture, savedPaneConnection } from "./fixtures/onepassword.mjs";
import { scratch, serve, withEnv } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const { startPaneBridge } = await import("../dist/runner/pane-bridge.js");
const { runInBox } = await import("../dist/runner/pane-sh.js");
const { sharedBox } = await import("../dist/runner/codex-attach.js");
const { activityClock } = await import("../dist/runner/activity-clock.js");

/** Claude Code's whole invocation around the model's command, as its shell prefix is handed it. */
const claudeWrapped = (command) => `source ~/.claude/shell-snapshots/snapshot-bash-1.sh 2>/dev/null || true && { shopt -u extglob; } >/dev/null 2>&1 || true && eval '${command.replace(/'/g, `'\\''`)}' < /dev/null && pwd -P >| claude-cwd`;

test("agentrun-secret is found in a command's text as pi sends it and inside Claude Code's wrapped invocation; any other use is refused with the usage", () => {
  assert.equal(secretAsk("gh api user"), undefined);
  assert.equal(secretAsk("echo my-agentrun-secret-notes agentrun-secrets"), undefined, "a longer word is not the command");
  assert.deepEqual(secretAsk("agentrun-secret exec --keys GH_TOKEN -- gh api user"), { keys: ["GH_TOKEN"], ls: false });
  assert.deepEqual(secretAsk("agentrun-secret exec --keys=A,B_2 -- curl -s x | jq . && agentrun-secret exec --keys B_2,C -- true"), { keys: ["A", "B_2", "C"], ls: false });
  assert.deepEqual(secretAsk("agentrun-secret ls"), { keys: [], ls: true });
  for (const listing of ["agentrun-secret ls | wc -l", "agentrun-secret ls > names.txt", "agentrun-secret ls 2>/dev/null; true", "agentrun-secret ls\nls", claudeWrapped("agentrun-secret ls"), "agentrun-secret ls        # the names granted to this agent"]) {
    assert.deepEqual(secretAsk(listing), { keys: [], ls: true }, listing);
  }
  assert.deepEqual(secretAsk(claudeWrapped("agentrun-secret exec --keys GH_TOKEN -- gh api user --jq '.login'")), { keys: ["GH_TOKEN"], ls: false });
  for (const wrong of ["agentrun-secret", "agentrun-secret exec gh", "agentrun-secret exec --keys GH_TOKEN gh", "agentrun-secret exec --keys 1BAD -- x", "agentrun-secret get GH_TOKEN", "x=$(agentrun-secret exec --keys A --)", "agentrun-secret ls --keys OPS_KEY; touch ran", "agentrun-secret ls GH_TOKEN", "agentrun-secret lsx", "agentrun-secret ls#x"]) {
    assert.deepEqual(secretAsk(wrong), { refused: SECRET_USAGE }, wrong);
  }
});

test("grants: each {agent, name, reference} checked in words; an agent's own grant of a name wins over one to every agent", () => {
  const grants = checkGrants({ grants: [
    { agent: "*", name: "GH_TOKEN", reference: "op://Shared/Sentry/credential" },
    { agent: "triage", name: "GH_TOKEN", reference: "op://Panes/GitHub Token/password" },
    { agent: "triage", name: "LINEAR_API_KEY", reference: "op-env://envpanes01/LINEAR_API_KEY" },
  ] });
  assert.deepEqual([...grantedTo(grants, "triage")], [["GH_TOKEN", "op://Panes/GitHub Token/password"], ["LINEAR_API_KEY", "op-env://envpanes01/LINEAR_API_KEY"]]);
  assert.deepEqual([...grantedTo(grants, "other")], [["GH_TOKEN", "op://Shared/Sentry/credential"]]);
  const refused = (body) => {
    try {
      checkGrants(body);
    } catch (error) {
      return error.extra?.fields?.map((issue) => [issue.field, issue.reason]) ?? String(error);
    }
    return "accepted";
  };
  assert.deepEqual(refused({ grants: [{ agent: "a", name: "1X", reference: "op://V/I/f" }] }), [["grants[0].name", "invalid"]]);
  assert.deepEqual(refused({ grants: [{ agent: "a b", name: "X", reference: "op://V/I/f" }] }), [["grants[0].agent", "invalid"]]);
  assert.deepEqual(refused({ grants: [{ agent: "a", name: "X", reference: "ghp_literal_value" }] }), [["grants[0].reference", "invalid"]], "a value is never a grant");
  assert.deepEqual(refused({ grants: [{ agent: "a", name: "X", reference: "op://V/I/f" }, { agent: "a", name: "X", reference: "op://V/I/g" }] }), [["grants[1].name", "duplicate"]]);
  assert.deepEqual(refused({}), [["grants", "missing"]]);
});

/** A bridge over a sandbox of real processes, with `secrets`. */
async function bridged(t, secrets, wrap = (client) => client, github, claim) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "op-pane-"));
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "op-pane-private-"));
  t.after(() => (rmSync(root, { recursive: true, force: true }), rmSync(dir, { recursive: true, force: true })));
  const computer = realProcesses(fakeComputer(root), root);
  let made = 0;
  const clock = activityClock();
  const box = sharedBox(async () => ((made += 1), { client: await wrap(computer.client), release: async () => undefined }), 60_000, clock);
  const bridge = await startPaneBridge({ box, dir, clock, secrets, github, claim });
  t.after(async () => (await bridge.close(), await box.drop("the test's end")));
  const sh = async (command) => {
    const out = [];
    const code = await runInBox(command, bridge.env, (data) => out.push(data), () => undefined, new AbortController().signal);
    return { code, out: Buffer.concat(out).toString("utf8") };
  };
  /** One call of the bridge's, its streamed output pieces and its answer. */
  const call = async (path, body) => {
    const token = readFileSync(bridge.env.AGENTRUN_PANE_BRIDGE_TOKEN_FILE, "utf8").trim();
    const response = await fetch(`${bridge.env.AGENTRUN_PANE_BRIDGE}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const output = [];
    let done;
    for (const line of (await response.text()).split("\n").filter(Boolean)) {
      const message = JSON.parse(line);
      if (message.output) output.push(Buffer.from(message.output, "base64"));
      if (message.done) done = message.done;
      if (message.failed) throw new Error(message.failed);
    }
    return { output, done };
  };
  return { sh, made: () => made, root, call, env: bridge.env, clock };
}

/** Pane keys over the fake 1Password and a settings row of grants: the values carried, the audit lines written. */
async function paneKeys(t, grants, events = [], { distinctEncodings, ...more } = {}) {
  const fx = onePasswordFixture(await scratch(t), { distinctEncodings });
  const rows = new Map([[SECRET_GRANTS_KEY, { grants }]]);
  const carried = [];
  const audit = [];
  const lease = new VaultLease({ store: { sealedKeys: { get: async () => undefined } }, sealKey: undefined, env: { OP_SERVICE_ACCOUNT_TOKEN: fx.token }, maker: fakeMaker(fx.path) });
  const secrets = paneSecrets({ agentId: "triage", settings: { get: async (key) => rows.get(key) }, lease: () => lease, carry: (values) => (events.push({ carried: [...values] }), carried.push(...values)), audit: (lines) => audit.push(...lines), ...more });
  return { fx, secrets, carried, audit, rows };
}

const GRANTS = [
  { agent: "triage", name: "GH_TOKEN", reference: "op://Panes/GitHub Token/password" },
  { agent: "*", name: "LINEAR_API_KEY", reference: "op-env://envpanes01/LINEAR_API_KEY" },
  { agent: "someone-else", name: "OPS_KEY", reference: "op://Ops/Deploy Host/credential" },
];

function savedConnection(fx, beforeRead) {
  const sealKey = randomBytes(32);
  const row = sealColumn(sealKey, sealedAt.sealedKey("OP_SERVICE_ACCOUNT_TOKEN"), fx.token);
  let reads = 0;
  const store = { sealedKeys: { async get() { await beforeRead?.(++reads); return row; } } };
  return { store, sealKey, env: {}, maker: fakeMaker(fx.path) };
}

for (const source of ["saved", "environment"]) {
  test(`a later default pane masks the ${source} connection left in the workspace by an opted-in command`, async (t) => {
    const fx = onePasswordFixture(await scratch(t));
    const deps = source === "saved" ? savedConnection(fx) : { env: { OP_SERVICE_ACCOUNT_TOKEN: fx.token }, maker: fakeMaker(fx.path) };
    const lease = () => new VaultLease(deps);
    const earlier = lease(), end = new AbortController();
    const { secrets: opted } = await paneKeys(t, [], [], { lease: () => earlier, tokenInBox: end.signal });
    const { sh, root } = await bridged(t, opted);
    await opted.prime();
    assert.deepEqual(await sh("printenv OP_SERVICE_ACCOUNT_TOKEN > saved.env"), { code: 0, out: "" });
    assert.ok(readFileSync(join(root, "saved.env"), "utf8") === fx.token + "\n");
    end.abort();
    earlier.drop();

    const later = lease();
    const { secrets, audit, carried } = await paneKeys(t, [], [], { lease: () => later });
    assert.deepEqual(await secrets.prime(), { held: [], unread: [] });
    const next = await bridged(t, secrets, () => realProcesses(fakeComputer(root), root).client);
    const masked = "*".repeat(fx.token.length) + "\n";
    assert.deepEqual(await next.sh("cat saved.env"), { code: 0, out: masked });
    const read = await next.call("/read", { path: "/workspace/saved.env", shown: true });
    assert.equal(Buffer.concat(read.output).toString(), masked);
    assert.ok(readFileSync(join(root, "saved.env"), "utf8") === fx.token + "\n");
    assert.deepEqual(await next.sh("printenv OP_SERVICE_ACCOUNT_TOKEN"), { code: 1, out: "" });
    assert.deepEqual(await secrets.names(), []);
    assert.ok(secrets.shown().includes(fx.token) && carried.includes(fx.token));
    assert.deepEqual(audit, []);
  });
}

test("a default pane uses masks from named reads during a slow token lookup and ignores late results after drop", async (t) => {
  for (const outcome of ["late", "dropped", "unavailable", "expired", "named"]) {
    const named = outcome === "named";
    const failed = outcome === "unavailable" || outcome === "expired";
    const { secrets, fx, carried, audit } = await paneKeys(t, named ? [GRANTS[0]] : [], [], { lease: () => lease });
    const pending = Promise.withResolvers();
    const lease = new VaultLease(savedConnection(fx, (read) => read === 1 || outcome === "unavailable" ? pending.promise : undefined));
    const priming = secrets.prime(outcome === "expired" ? 0 : undefined);
    await new Promise(setImmediate);
    assert.equal(secrets.shown().includes(fx.values.github), named);
    assert.equal(secrets.shown().includes(fx.token), named);
    if (outcome === "dropped") lease.drop();
    if (failed || named) pending.reject(new Error("store unavailable"));
    else pending.resolve();
    assert.deepEqual(await priming, { held: named ? ["GH_TOKEN"] : [], unread: failed ? ["(the 1Password connection, to mask)"] : [] });
    assert.equal(secrets.shown().includes(fx.token), named || outcome === "late");
    assert.equal(carried.includes(fx.token), named || outcome === "late");
    assert.deepEqual(audit, []);
  }
});

test("the connection stays out of default pane commands, including those that request a named key", async (t) => {
  const { fx, secrets, carried, audit } = await paneKeys(t, GRANTS);
  const { sh } = await bridged(t, secrets);
  assert.ok(!carried.includes(fx.token) && !secrets.shown().includes(fx.token));
  await secrets.prime();
  for (const prefix of ["", "agentrun-secret exec --keys GH_TOKEN -- "]) {
    assert.deepEqual(await sh(prefix + "printenv OP_SERVICE_ACCOUNT_TOKEN"), { code: 1, out: "" });
  }
  assert.ok(carried.includes(fx.token) && secrets.shown().includes(fx.token));
  assert.deepEqual(audit.map((line) => line.name), ["GH_TOKEN"]);
});

test("a bridge grant survives failed sandbox acquisition without auditing an undispatched command", async (t) => {
  const { fx, secrets, audit } = await paneKeys(t, GRANTS, [], { tokenInBox: new AbortController().signal });
  let attempts = 0;
  const starts = [];
  const { call } = await bridged(t, secrets, (client) => {
    if (++attempts === 1) throw new Error("box unavailable");
    return {
      ...client,
      call(method, params) {
        if (method === "process.start") starts.push({ env: params.env, audited: audit.length });
        return client.call(method, params);
      },
    };
  });
  const body = { command: "agentrun-secret exec --keys GH_TOKEN -- true" };
  await assert.rejects(call("/exec", body), /box unavailable/);
  assert.deepEqual(starts, []);
  assert.deepEqual(audit, []);
  assert.equal((await call("/exec", body)).done.exitCode, 0);
  assert.deepEqual(starts, [{ env: { GH_TOKEN: fx.values.github, OP_SERVICE_ACCOUNT_TOKEN: fx.token }, audited: 0 }]);
  assert.deepEqual(audit.map(({ name, outcome }) => [name, outcome]), [["GH_TOKEN", "granted"], ["OP_SERVICE_ACCOUNT_TOKEN", "granted"]]);
});

for (const wait of ["sandbox acquisition", "GitHub preparation"]) for (const change of ["disconnect", "rotation", "no change"]) {
  test(`the pane bridge checks the connection at handoff after ${change} during ${wait}`, async (t) => {
    const { secrets, token, audit, change: update, readKey } = await savedPaneConnection();
    const starts = [];
    let held = false;
    const claim = {
      signal: new AbortController().signal,
      async underClaim(operation) {
        held = true;
        try { return await operation(readKey, async () => {}); }
        finally { held = false; }
      },
    };
    const github = wait === "GitHub preparation" ? {
      shown: () => [],
      async commandEnv(env) {
        assert.ok(secrets.shown().includes(token));
        await update(change);
        return env;
      },
    } : undefined;
    const { call, made } = await bridged(t, secrets, async (client) => {
      assert.ok(secrets.shown().includes(token));
      if (!github) await update(change);
      return { ...client, call(method, params) {
        if (method === "process.start") starts.push([held, params.env.OP_SERVICE_ACCOUNT_TOKEN]);
        return client.call(method, params);
      } };
    }, github, claim);
    const { done, output } = await call("/exec", { command: "true" });
    const current = change === "no change";
    assert.equal(done.exitCode, current ? 0 : 2);
    assert.deepEqual(starts, current ? [[true, token]] : []);
    assert.equal(made(), github && !current ? 0 : 1);
    assert.deepEqual(audit.map((line) => line.outcome), [current ? "granted" : "refused"]);
    if (!current) assert.match(Buffer.concat(output).toString(), /1Password connection/);
  });
}

test("the bridge stops a command whose dispatch loses the claim and reports its uncertain outcome", { timeout: 10_000 }, async (t) => {
  const { secrets, audit, readKey } = await savedPaneConnection();
  const calls = [];
  const drained = Promise.withResolvers();
  const { call } = await bridged(t, secrets, () => ({
    async call(method) {
      calls.push(method);
      if (method === "process.start") return { ok: true, value: { id: "command" } };
      if (method === "process.read") return drained.promise;
      if (method === "process.signal") drained.resolve({ ok: true, value: { data: "", nextOffset: 0, exited: true } });
      return { ok: true, value: { running: false, exitCode: 0 } };
    },
  }), undefined, {
    signal: new AbortController().signal,
    async underClaim(operation) {
      await operation(readKey, async () => {});
      throw new Error("claim lost");
    },
  });
  await assert.rejects(call("/exec", { command: "true" }), /may have run.*before retrying/);
  assert.equal(calls.filter((method) => method === "process.start").length, 1);
  assert.ok(calls.includes("process.signal"));
  assert.deepEqual(audit.map((line) => line.outcome), ["granted"]);
});

for (const access of ["opted in", "named only"]) {
  for (const stall of ["process.start", "process.read"]) {
    test(`failed dispatch releases the bridge while ${stall} is unanswered: ${access}`, { timeout: 8_000 }, async (t) => {
      const opted = access === "opted in";
      const { secrets } = await paneKeys(t, GRANTS, [], opted ? { tokenInBox: new AbortController().signal } : {});
      const stalled = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const kills = [];
      let starts = 0;
      const { call, clock } = await bridged(t, secrets, () => ({
        async call(method, params) {
          if (method === "process.start") starts++;
          if (method === stall) {
            stalled.resolve();
            await resume.promise;
          }
          if (method === "process.start") return { ok: true, value: { id: "command" } };
          if (method === "process.signal") kills.push(params);
          return { ok: true, value: { data: "", nextOffset: 0, exited: true, running: false, exitCode: 0 } };
        },
      }), undefined, {
        signal: new AbortController().signal,
        async underClaim(operation) {
          await operation();
          await stalled.promise;
          throw new Error("claim lost");
        },
      });
      const answer = call("/exec", { command: opted ? "true" : "agentrun-secret exec --keys GH_TOKEN -- true" }).catch((error) => error.message);
      await stalled.promise;
      let timer;
      try {
        const result = await Promise.race([answer, new Promise((resolve) => { timer = setTimeout(() => resolve("bridge still busy"), 1_500); })]);
        assert.match(result, /may have run.*before retrying/);
        assert.equal(clock.busy(), false);
        if (stall === "process.read") assert.deepEqual(kills, [{ id: "command", signal: "KILL" }]);
      } finally {
        clearTimeout(timer);
        resume.resolve();
        await answer;
      }
      await new Promise(setImmediate);
      assert.equal(starts, 1);
      assert.deepEqual(kills, [{ id: "command", signal: "KILL" }], "even a late start reply gets one stop");
    });
  }

  test(`Claude's shell prefix preserves an uncertain dispatch outcome: ${access}`, async (t) => {
    const opted = access === "opted in";
    const { secrets } = await paneKeys(t, GRANTS, [], opted ? { tokenInBox: new AbortController().signal } : {});
    let starts = 0;
    const { env } = await bridged(t, secrets, () => ({
      async call(method) {
        if (method === "process.start") {
          starts++;
          return { ok: true, value: { id: "command" } };
        }
        return { ok: true, value: { data: "", nextOffset: 0, exited: true, running: false, exitCode: 0 } };
      },
    }), undefined, {
      signal: new AbortController().signal,
      async underClaim(operation) {
        await operation();
        throw new Error("claim lost");
      },
    });
    const warnings = [];
    const code = await runInBox(opted ? "true" : "agentrun-secret exec --keys GH_TOKEN -- true", env, () => {}, (line) => warnings.push(line), new AbortController().signal);
    assert.equal(starts, 1);
    assert.equal(code, 126);
    assert.match(warnings.join(""), /may have run.*before retrying/i);
    assert.doesNotMatch(warnings.join(""), /did not run|claim lost/);
  });
}

test("the bridge audits only values in the dispatched environment after preparation succeeds", async (t) => {
  const { secrets, audit } = await paneKeys(t, GRANTS, [], { tokenInBox: new AbortController().signal });
  const replacement = randomBytes(16).toString("hex");
  let preparations = 0;
  const { call, made } = await bridged(t, secrets, undefined, {
    shown: () => [replacement],
    commandEnv: async (env) => {
      if (++preparations === 1) throw new Error("environment unavailable");
      return preparations === 2 ? { ...env, GH_TOKEN: replacement } : env;
    },
  });
  const body = { command: "agentrun-secret exec --keys GH_TOKEN -- true" };
  await assert.rejects(call("/exec", body), /environment unavailable/);
  assert.equal(made(), 0);
  assert.deepEqual(audit, []);
  assert.equal((await call("/exec", body)).done.exitCode, 0);
  assert.deepEqual(audit.map((line) => line.name), ["OP_SERVICE_ACCOUNT_TOKEN"]);
  assert.equal((await call("/exec", body)).done.exitCode, 0);
  assert.deepEqual(audit.map((line) => line.name), ["OP_SERVICE_ACCOUNT_TOKEN", "GH_TOKEN"]);
});

test("the bridge drops a grant cancelled during sandbox acquisition before process start", async (t) => {
  const end = new AbortController();
  const { secrets, audit } = await paneKeys(t, [], [], { tokenInBox: end.signal });
  let starts = 0;
  const { call } = await bridged(t, secrets, (client) => {
    end.abort(new Error("pane closed"));
    return { ...client, call(method, params) {
      if (method === "process.start") starts++;
      return client.call(method, params);
    } };
  });
  await assert.rejects(call("/exec", { command: "true" }), /pane closed/);
  assert.equal(starts, 0);
  assert.deepEqual(audit, []);
});

test("opted-in pi, Claude and bash commands get the connection only in env, masked before dispatch and through split output", async (t) => {
  const end = new AbortController();
  const { fx, secrets, carried, audit } = await paneKeys(t, GRANTS, [], { tokenInBox: end.signal });
  const starts = [];
  const { sh, call } = await bridged(t, secrets, (client) => ({
    ...client,
    call(method, params) {
      if (method === "process.start") {
        const { env, ...rest } = params;
        starts.push({ env, rest, protected: carried.includes(fx.token) && secrets.shown().includes(fx.token) });
      }
      return client.call(method, params);
    },
  }));
  const stars = "*".repeat(fx.token.length);
  const print = "printenv OP_SERVICE_ACCOUNT_TOKEN";
  assert.deepEqual(await sh(print), { code: 0, out: stars + "\n" });
  assert.deepEqual(await sh(claudeWrapped(print + " >&2")), { code: 0, out: stars + "\n" });
  const split = await call("/exec", { command: 'printf %s "${OP_SERVICE_ACCOUNT_TOKEN:0:12}"; sleep 0.3; printf %s "${OP_SERVICE_ACCOUNT_TOKEN:12}"' });
  assert.ok(split.output.length >= 2);
  assert.equal(Buffer.concat(split.output).toString(), stars);
  const both = await sh("agentrun-secret exec --keys GH_TOKEN -- printenv OP_SERVICE_ACCOUNT_TOKEN GH_TOKEN");
  assert.deepEqual(both, { code: 0, out: stars + "\n" + "*".repeat(fx.values.github.length) + "\n" });
  assert.equal(starts.length, 4);
  for (const start of starts) {
    assert.equal(start.env.OP_SERVICE_ACCOUNT_TOKEN, fx.token);
    assert.ok(start.protected);
    assert.ok(!JSON.stringify(start.rest).includes(fx.token));
  }
  assert.deepEqual(audit.filter((line) => line.name === "OP_SERVICE_ACCOUNT_TOKEN"),
    [{ name: "OP_SERVICE_ACCOUNT_TOKEN", to: "pane", source: "1password", outcome: "granted" }]);
  assert.ok(!JSON.stringify(audit).includes(fx.token));
  assert.equal((await sh("agentrun-secret exec --keys NOT_GRANTED -- true")).code, 2);
  end.abort();
  assert.equal((await sh(print)).code, 2);
  assert.equal(starts.length, 4, "a refused grant and an ended pane send no command");
});

test("Claude's bridge masks a seven-byte split across stdout and stderr and a split inside stdout", async (t) => {
  const { secrets, fx } = await paneKeys(t, [], [], { tokenInBox: new AbortController().signal });
  const { call } = await bridged(t, secrets);
  const split = 'printf %s "${OP_SERVICE_ACCOUNT_TOKEN:0:7}"; printf %s "${OP_SERVICE_ACCOUNT_TOKEN:7}" >&2';
  const run = (command) => call("/exec", { command: claudeWrapped(command) });
  const both = await run(split);
  assert.equal(Buffer.concat(both.output).toString(), fx.token.slice(0, 7) + "*".repeat(fx.token.length - 7));
  const one = await run('printf %s "${OP_SERVICE_ACCOUNT_TOKEN:0:12}"; sleep 0.3; printf %s "${OP_SERVICE_ACCOUNT_TOKEN:12}"');
  assert.ok(one.output.length >= 2);
  assert.equal(Buffer.concat(one.output).toString(), "*".repeat(fx.token.length));
});

test("Claude's bridge masks encoded tokens and named grants before the CLI keeps its thread", async (t) => {
  const { secrets, fx } = await paneKeys(t, GRANTS, [], { tokenInBox: new AbortController().signal, distinctEncodings: true });
  const { sh } = await bridged(t, secrets);
  const { command, masked } = encodedOutput(fx);
  const { code, out } = await sh(claudeWrapped(command));
  const thread = join(await scratch(t), "conversation.txt");
  writeFileSync(thread, out);
  assert.equal(code, 0);
  assert.equal(readFileSync(thread, "utf8"), masked);
});

test("a bridge masks the token across interleaved stdout and stderr, and in sandbox failures", async (t) => {
  const { secrets, fx } = await paneKeys(t, [], [], { tokenInBox: new AbortController().signal });
  const stars = "*".repeat(fx.token.length);
  let failed = false;
  const { call } = await bridged(t, secrets, () => ({
    async call(method, params) {
      if (method === "process.start") {
        if (failed) return { ok: false, error: { message: `start refused ${params.env.OP_SERVICE_ACCOUNT_TOKEN}` } };
        return { ok: true, value: { id: "job" } };
      }
      if (method === "process.read") {
        // The two streams are drained concurrently. stderr answers between stdout's first and second reads.
        const part = params.stream === "stderr" ? "note" : params.offset ? fx.token.slice(12) : fx.token.slice(0, 12);
        return { ok: true, value: { data: Buffer.from(part).toString("base64"), nextOffset: params.offset + part.length, exited: params.stream === "stderr" || params.offset > 0 } };
      }
      assert.equal(method, "process.wait");
      return { ok: true, value: { exitCode: 0, running: false } };
    },
  }));
  const { output } = await call("/exec", { command: "true" });
  assert.equal(Buffer.concat(output).toString(), stars.slice(0, 12) + "note" + stars.slice(12));
  failed = true;
  await assert.rejects(call("/exec", { command: "true" }), { message: `the sandbox's process.start: start refused ${stars}` });
});

test("the runner rechecks its connection at each command, keeps masking rotated tokens, and stops at lease release", async (t) => {
  const before = randomBytes(34).toString("hex");
  const after = randomBytes(30).toString("hex");
  const env = { OP_SERVICE_ACCOUNT_TOKEN: before };
  const lease = new VaultLease({ env, store: { sealedKeys: { get: async () => undefined } }, sealKey: undefined });
  const { secrets } = await paneKeys(t, [], [], { lease: () => lease, tokenInBox: new AbortController().signal });
  const { sh } = await bridged(t, secrets);
  const command = "printenv OP_SERVICE_ACCOUNT_TOKEN";
  assert.equal((await sh(command)).out, "*".repeat(before.length) + "\n");
  delete env.OP_SERVICE_ACCOUNT_TOKEN;
  assert.equal((await sh(command)).code, 2);
  env.OP_SERVICE_ACCOUNT_TOKEN = after;
  assert.equal((await sh(command)).out, "*".repeat(after.length) + "\n");
  assert.deepEqual(new Set(secrets.shown()), new Set([before, after]));
  lease.drop();
  assert.equal((await sh(command)).code, 2);
});

test("a connection read that finishes after pane or claim release can no longer dispatch a command", async (t) => {
  for (const release of ["pane", "claim"]) {
    const end = new AbortController();
    const started = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const { secrets, fx, carried } = await paneKeys(t, [], [], { lease: () => lease, tokenInBox: end.signal });
    const lease = new VaultLease(savedConnection(fx, () => { started.resolve(); return answer.promise; }));
    const { sh, made } = await bridged(t, secrets);
    const pending = sh("true");
    await started.promise;
    if (release === "pane") end.abort();
    else lease.drop();
    answer.resolve();
    assert.equal((await pending).code, 2);
    assert.deepEqual(carried, []);
    assert.equal(made(), 0);
  }
});

for (const change of ["rotation", "second rotation", "lease swap", "disconnect", "new account lacks access", "no change"]) {
  test(`a pane command gets named keys and its token from one account: ${change}`, { timeout: 15_000 }, async (t) => {
    const { putSealedKey } = await import("../dist/server-keys.js");
    const { secrets, fx, audit } = await paneKeys(t, GRANTS, [], { lease: () => lease, tokenInBox: new AbortController().signal });
    const next = onePasswordFixture(await scratch(t));
    if (change === "new account lacks access") next.edit((fixture, token) => { fixture.tokens[token].vaults = []; });
    const sealKey = randomBytes(32);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    let row, reads = 0;
    const store = { sealedKeys: {
      get: async () => {
        // The named key has resolved. Hold the token lookup before it samples the saved connection.
        if (++reads === 2) {
          started.resolve();
          await release.promise;
        } else if (reads === 4 && change === "second rotation") await save(fx.token);
        return row;
      },
      put: async (_name, value) => { row = value; },
    } };
    const save = (token) => putSealedKey(store, sealKey, "OP_SERVICE_ACCOUNT_TOKEN", token);
    const named = [], environments = [];
    const maker = async (token) => {
      const client = await fakeMaker(token === fx.token ? fx.path : next.path)(token);
      return {
        ...client,
        secrets: { resolveAll: (refs) => (named.push(token), client.secrets.resolveAll(refs)) },
        environments: { getVariables: (id) => (environments.push(token), client.environments.getVariables(id)) },
      };
    };
    let lease = new VaultLease({ env: {}, store, sealKey, maker });
    await save(fx.token);
    const starts = [];
    // Count the locked revision check separately from reads to resolve the named values and token.
    const checks = [];
    const { sh } = await bridged(t, secrets, (client) => ({
      ...client,
      call(method, params) {
        if (method === "process.start") starts.push(params.env);
        return client.call(method, params);
      },
    }), undefined, {
      signal: new AbortController().signal,
      underClaim: (operation) => operation(async (name) => (checks.push(name), row), async () => {}),
    });
    const keys = ["GH_TOKEN", "LINEAR_API_KEY"];
    const pending = sh(`agentrun-secret exec --keys ${keys.join(",")} -- true`);
    await started.promise;
    if (change === "disconnect") row = undefined;
    else if (change !== "no change") await save(next.token);
    if (change === "lease swap") {
      // The replacement lease reaches the same generation independently, with a rotation of its own.
      const env = { OP_SERVICE_ACCOUNT_TOKEN: fx.token };
      lease = new VaultLease({ env, store, sealKey, maker: (token) => {
        env.OP_SERVICE_ACCOUNT_TOKEN = next.token;
        return maker(token);
      } });
    }
    release.resolve();
    const { code } = await pending;
    // The original lease still retries once, but a different lease at handoff invalidates its result.
    const runs = change === "rotation" || change === "no change";
    assert.deepEqual(checks, runs || change === "lease swap" ? ["OP_SERVICE_ACCOUNT_TOKEN"] : []);
    if (runs) {
      const account = change === "no change" ? fx : next;
      assert.equal(code, 0);
      assert.equal(starts.length, 1);
      assert.equal(starts[0].OP_SERVICE_ACCOUNT_TOKEN, account.token);
      assert.equal(starts[0].GH_TOKEN, account.values.github);
      assert.equal(starts[0].LINEAR_API_KEY, account.values.envLinear);
    } else {
      assert.equal(code, 2);
      assert.equal(starts.length, 0);
    }
    // A partial refusal stops the whole grant, even for the Environment the new account can still read.
    const audited = change === "new account lacks access" ? keys : [...keys, "OP_SERVICE_ACCOUNT_TOKEN"];
    assert.deepEqual(audit.map(({ name, outcome }) => [name, outcome]), audited.map((name) => [name, runs ? "granted" : "refused"]));
    const retry = change !== "disconnect" && change !== "no change";
    assert.deepEqual(named, retry ? [fx.token, next.token] : [fx.token]);
    assert.deepEqual(environments, named);
    assert.equal(reads, !retry ? 2 : change === "new account lacks access" ? 3 : 4);
  });
}

for (const change of ["rotation", "named key alone", "old read fails", "unchanged refusal", "disconnect", "disconnect and reconnect", "abort", "second rotation", "two rotations during one read"]) {
  test(`a concurrent command changes the connection during a named lookup: ${change}`, { timeout: 10_000 }, async (t) => {
    const stop = new AbortController();
    const withToken = change !== "named key alone";
    const tokenInBox = withToken ? new AbortController().signal : undefined;
    const { secrets, fx, audit } = await paneKeys(t, GRANTS, [], { lease: () => lease, tokenInBox });
    const next = onePasswordFixture(await scratch(t));
    if (change === "unchanged refusal") fx.edit((fixture, token) => { fixture.tokens[token].vaults = []; });
    const env = { OP_SERVICE_ACCOUNT_TOKEN: fx.token };
    const reads = [];
    // A second, token-only command samples the replacement while the first command awaits the SDK.
    const replace = async (token) => {
      env.OP_SERVICE_ACCOUNT_TOKEN = token;
      await lease.paneToken();
    };
    const maker = async (token) => {
      const account = token === fx.token ? fx : next;
      const client = await fakeMaker(account.path)(token);
      return { ...client, secrets: { async resolveAll(refs) {
        reads.push(account === fx ? "first" : "replacement");
        const answer = await client.secrets.resolveAll(refs);
        if (reads.length === 1 && change !== "unchanged refusal") {
          if (change === "disconnect and reconnect") await replace(undefined);
          await replace(change === "disconnect" ? undefined : next.token);
          if (change === "abort") stop.abort();
          if (change === "old read fails") throw new Error("old connection unavailable");
          if (change === "two rotations during one read") await replace(fx.token);
        } else if (reads.length === 2 && change === "second rotation") {
          await replace(fx.token);
        }
        return answer;
      } } };
    };
    const lease = new VaultLease({ env, store: { sealedKeys: { get: async () => undefined } }, maker });
    const got = await secrets.grant(["GH_TOKEN"], stop.signal);
    const succeeds = change === "rotation" || change === "old read fails" || !withToken;
    if (succeeds) {
      assert.ok("env" in got);
      assert.equal(got.env.GH_TOKEN, next.values.github);
      assert.equal(got.env.OP_SERVICE_ACCOUNT_TOKEN, withToken ? next.token : undefined);
      assert.ok((await got.recheck())());
      assert.deepEqual(audit, []);
      got.audit(got.env);
      const granted = withToken ? ["GH_TOKEN", "OP_SERVICE_ACCOUNT_TOKEN"] : ["GH_TOKEN"];
      assert.deepEqual(audit.map(({ name, outcome }) => [name, outcome]), granted.map((name) => [name, "granted"]));
    } else {
      assert.ok("refused" in got);
      assert.ok(audit.some((line) => line.name === "GH_TOKEN"));
      assert.ok(audit.every((line) => line.outcome === "refused"));
    }
    assert.deepEqual(reads, succeeds || change === "second rotation" ? ["first", "replacement"] : ["first"]);
  });
}

test("a connection withdrawn while named keys resolve leaves no grant on the timeline for an unsent command", async (t) => {
  const env = {};
  const { secrets, fx, audit } = await paneKeys(t, GRANTS, [], {
    lease: () => lease, tokenInBox: new AbortController().signal,
    carry: () => { delete env.OP_SERVICE_ACCOUNT_TOKEN; },
  });
  env.OP_SERVICE_ACCOUNT_TOKEN = fx.token;
  const lease = new VaultLease({ env, store: { sealedKeys: { get: async () => undefined } }, sealKey: undefined, maker: fakeMaker(fx.path) });
  const { sh, made } = await bridged(t, secrets);
  assert.equal((await sh("agentrun-secret exec --keys GH_TOKEN -- true")).code, 2);
  assert.equal(made(), 0);
  assert.deepEqual(audit.map(({ name, outcome }) => [name, outcome]), [["GH_TOKEN", "refused"], ["OP_SERVICE_ACCOUNT_TOKEN", "refused"]]);
});

test("a missing, unreadable or unmaskable connection refuses commands without repeating the storage error", async (t) => {
  const detail = "fixture-private-storage-message";
  const store = { sealedKeys: { get: async () => { throw new Error(detail); } } };
  for (const value of [undefined, "x", "fixture\nvalue"]) {
    const lease = new VaultLease({ env: { OP_SERVICE_ACCOUNT_TOKEN: value }, store, sealKey: undefined });
    const { secrets, carried } = await paneKeys(t, [], [], { lease: () => lease, tokenInBox: new AbortController().signal });
    const { sh, made } = await bridged(t, secrets);
    const { code, out } = await sh("true");
    assert.equal(code, 2);
    assert.match(out, /1Password refused OP_SERVICE_ACCOUNT_TOKEN/);
    assert.ok(!out.includes(detail));
    assert.equal(made(), 0);
    assert.deepEqual(carried, []);
  }
});

test("a pane's command gets its granted keys in its own process's environment, bare or in Claude Code's invocation, pipes included; ls lists the names", async (t) => {
  const { fx, secrets, carried, audit } = await paneKeys(t, GRANTS);
  const { sh, root } = await bridged(t, secrets);
  const bare = await sh("agentrun-secret exec --keys GH_TOKEN -- printenv GH_TOKEN | tr -d '\\n' | wc -c");
  assert.deepEqual(bare, { code: 0, out: `${fx.values.github.length}\n` });
  const piped = await sh(claudeWrapped("agentrun-secret exec --keys GH_TOKEN,LINEAR_API_KEY -- printenv LINEAR_API_KEY | tr -d '\\n' | wc -c"));
  assert.deepEqual(piped, { code: 0, out: `${fx.values.envLinear.length}\n` });
  const listed = await sh("agentrun-secret ls");
  assert.deepEqual(listed, { code: 0, out: "GH_TOKEN\nLINEAR_API_KEY\n" }, "the names granted to this agent, never another agent's");
  assert.deepEqual(await sh("agentrun-secret ls        # the names granted to this agent"), listed, "the README's line, its comment and all");
  const nested = await sh("agentrun-secret exec --keys GH_TOKEN -- bash -c 'agentrun-secret ls'");
  assert.equal(nested.out, "GH_TOKEN\nLINEAR_API_KEY\n", "a bash under it has the function too");
  // A list with arguments is refused whole, and what follows it never runs: by the bridge, and by the function itself.
  const listArgs = await sh("agentrun-secret ls --keys OPS_KEY; touch ran");
  assert.deepEqual(listArgs, { code: 2, out: `agentrun-secret: ${SECRET_USAGE}\n` });
  assert.equal(existsSync(join(root, "ran")), false);
  const inner = await sh("agentrun-secret exec --keys GH_TOKEN -- bash -c 'agentrun-secret ls \"$0\"' extra");
  assert.equal(inner.code, 2, "the function refuses a list with arguments that only the shell sees");
  assert.deepEqual([...new Set(carried)].sort(), [fx.values.github, fx.values.envLinear].sort(), "each value carried into the run's redactor before the command ran");
  assert.deepEqual(audit.map((line) => [line.name, line.to, line.outcome]), [["GH_TOKEN", "pane", "granted"], ["LINEAR_API_KEY", "pane", "granted"]], "one line each, the first time");
  assert.equal(process.env.GH_TOKEN === fx.values.github, false, "never in the runner's own environment");
});

test("the syntax inside a quoted string or a heredoc still asks: each name through the grant check, the union of every use in one command, granted names only, and the keys in that one command's environment alone", async (t) => {
  const grants = [...GRANTS, { agent: "triage", name: "SENTRY_TOKEN", reference: "op-env://envpanes01/SENTRY_TOKEN" }];
  const { fx, secrets } = await paneKeys(t, grants);
  const { sh, made, root } = await bridged(t, secrets);
  // Text that only names the command (an echo's quoted argument, a heredoc's body) is a use of it: a name not granted
  // refuses the whole command, and nothing runs.
  const quoted = await sh(`echo "agentrun-secret exec --keys OPS_KEY -- x" > quoted.txt`);
  assert.deepEqual(quoted, { code: 2, out: "agentrun-secret: OPS_KEY is not granted to this agent: its owner grants keys in Settings → API Keys → 1Password\n" });
  const heredoc = await sh("cat > heredoc.txt <<'EOF'\nagentrun-secret exec --keys OPS_KEY -- x\nEOF");
  assert.equal(heredoc.code, 2);
  assert.match(heredoc.out, /^agentrun-secret: OPS_KEY is not granted/);
  assert.equal(made(), 0, "neither ran: no sandbox was asked for");
  assert.equal(existsSync(join(root, "quoted.txt")) || existsSync(join(root, "heredoc.txt")), false);
  // Granted, the quoted text asks for the key as a use would: the command runs with it, and the text is written as is.
  const granted = await sh(`echo "agentrun-secret exec --keys GH_TOKEN -- x" > quoted.txt && printenv GH_TOKEN | tr -d '\\n' | wc -c`);
  assert.deepEqual(granted, { code: 0, out: `${fx.values.github.length}\n` });
  assert.equal(readFileSync(join(root, "quoted.txt"), "utf8"), "agentrun-secret exec --keys GH_TOKEN -- x\n");
  // Two uses with different keys: the command's environment holds the union of the names asked, and only those: not
  // SENTRY_TOKEN, granted but not asked, nor another agent's OPS_KEY.
  const names = "env | grep -E '^(GH_TOKEN|LINEAR_API_KEY|SENTRY_TOKEN|OPS_KEY)=' | cut -d= -f1 | sort";
  const union = await sh(`agentrun-secret exec --keys GH_TOKEN -- true && agentrun-secret exec --keys LINEAR_API_KEY -- ${names}`);
  assert.deepEqual(union, { code: 0, out: "GH_TOKEN\nLINEAR_API_KEY\n" });
  // One name in the union not granted refuses all of it, by that name alone.
  const mixed = await sh("agentrun-secret exec --keys GH_TOKEN -- true; agentrun-secret exec --keys OPS_KEY,LINEAR_API_KEY -- touch mixed");
  assert.deepEqual([mixed.code, mixed.out], [2, "agentrun-secret: OPS_KEY is not granted to this agent: its owner grants keys in Settings → API Keys → 1Password\n"]);
  assert.equal(existsSync(join(root, "mixed")), false);
  // The next command, which does not ask, has none of them: each command's environment is its own process's.
  assert.deepEqual(await sh(names), { code: 0, out: "" });
});

test("a command's values go into the run's redactor before the sandbox is asked to start it; a refused one starts nothing", async (t) => {
  const events = [];
  const { fx, secrets } = await paneKeys(t, GRANTS, events);
  const wrap = (client) => ({
    ...client,
    call: (method, params) => {
      if (method === "process.start") events.push({ started: Object.keys(params.env ?? {}).sort() });
      return client.call(method, params);
    },
  });
  const { sh } = await bridged(t, secrets, wrap);
  assert.equal((await sh("agentrun-secret exec --keys GH_TOKEN,LINEAR_API_KEY -- true")).code, 0);
  assert.deepEqual(events, [{ carried: [fx.values.github, fx.values.envLinear] }, { started: ["GH_TOKEN", "LINEAR_API_KEY"] }], "carried first, then started with them");
  events.length = 0;
  assert.equal((await sh("agentrun-secret exec --keys OPS_KEY -- true")).code, 2);
  assert.deepEqual(events, [], "nothing carried, nothing started");
});

test("what the CLI is sent of the sandbox is cut of every value the pane was given: a command that prints one, a later one that reads it back from a file, split across the output's chunks, each *s of its length", async (t) => {
  const { fx, secrets } = await paneKeys(t, GRANTS);
  const { sh, root } = await bridged(t, secrets);
  const value = fx.values.github;
  const stars = "*".repeat(value.length);
  assert.deepEqual(await sh("agentrun-secret exec --keys GH_TOKEN -- printenv GH_TOKEN"), { code: 0, out: `${stars}\n` });
  assert.deepEqual(await sh("agentrun-secret exec --keys GH_TOKEN -- sh -c 'printenv GH_TOKEN > held.txt'"), { code: 0, out: "" });
  assert.equal(readFileSync(join(root, "held.txt"), "utf8"), `${value}\n`, "the sandbox's file holds the value: only what the CLI is sent is cut");
  assert.deepEqual(await sh("cat held.txt"), { code: 0, out: `${stars}\n` }, "a later command without keys is cut too");
  // Written in two pieces, a pause between: two chunks of the stream.
  const split = await sh(`head -c 12 held.txt; sleep 0.3; tail -c +13 held.txt`);
  assert.deepEqual(split, { code: 0, out: `${stars}\n` });
  assert.deepEqual(await sh("echo nothing secret"), { code: 0, out: "nothing secret\n" });
});

test("pi recognises a GIF from its original header while the probe and displayed read mask the granted bytes", async (t) => {
  const { sandboxOperations } = await import("../dist/runner/pi-pane-extension.js");
  const value = "GIF89aAA";
  const { root, call, env } = await bridged(t, { shown: () => [value] });
  const path = "/workspace/picture";
  const content = value + "\x01\x00" + Buffer.from(value).toString("base64");
  writeFileSync(join(root, "picture"), content);
  const ops = sandboxOperations(undefined, "r", env);
  assert.equal(await ops.detectImageMimeType(path), "image/gif");
  const masked = "*".repeat(value.length) + "\x01\x00" + "*".repeat(Buffer.from(value).toString("base64").length);
  assert.equal(Buffer.from((await call("/probe", { path })).done.head, "base64").toString(), masked);
  assert.equal((await ops.readFile(path)).toString(), masked);
});

test("a file read to be shown is cut; one read to be written back (an edit's) is not, so an edit of a file that holds a key keeps the key", async (t) => {
  const { fx, secrets } = await paneKeys(t, GRANTS);
  const { sh, root, call } = await bridged(t, secrets);
  const value = fx.values.github;
  assert.equal((await sh("agentrun-secret exec --keys GH_TOKEN -- sh -c 'printf \"token=%s\\nmode=old\\n\" \"$GH_TOKEN\" > app.env'")).code, 0);
  const read = async (body) => Buffer.concat((await call("/read", body)).output).toString("utf8");
  assert.equal(await read({ path: "/workspace/app.env", shown: true }), `token=${"*".repeat(value.length)}\nmode=old\n`, "pi's read: cut");
  const probe = await call("/probe", { path: "/workspace/app.env" });
  assert.equal(Buffer.from(probe.done.head, "base64").toString(), `token=${"*".repeat(value.length)}\nmode=old\n`);
  // An edit: read whole, change one line, write back.
  const whole = await read({ path: "/workspace/app.env" });
  assert.equal(whole, `token=${value}\nmode=old\n`, "an edit's read: as it is");
  await call("/write", { path: "/workspace/app.env", content: whole.replace("mode=old", "mode=new") });
  assert.equal(readFileSync(join(root, "app.env"), "utf8"), `token=${value}\nmode=new\n`, "the key is still in the file");
});

test("a key not granted, one 1Password refuses, a malformed use, or a pane with no keys: refused by name, and nothing runs in the sandbox", async (t) => {
  const { fx, secrets, audit } = await paneKeys(t, GRANTS);
  const { sh, made } = await bridged(t, secrets);
  const other = await sh("agentrun-secret exec --keys OPS_KEY -- touch ran");
  assert.equal(other.code, 2);
  assert.match(other.out, /^agentrun-secret: OPS_KEY is not granted to this agent/);
  const usage = await sh(claudeWrapped("agentrun-secret --keys GH_TOKEN gh api user"));
  assert.equal(usage.code, 2);
  assert.match(usage.out, /agentrun-secret exec --keys NAME\[,NAME\] -- cmd args/);
  fx.edit((fixture, token) => (fixture.tokens[token].revoked = true));
  const revoked = await sh("agentrun-secret exec --keys GH_TOKEN -- touch ran");
  assert.equal(revoked.code, 2);
  assert.match(revoked.out, /^agentrun-secret: 1Password refused GH_TOKEN \(1Password refused the connection \(.*revoked\)\): its owner checks the connection and each grant's reference in Settings → API Keys → 1Password\n$/);
  assert.deepEqual(audit.map((line) => [line.name, line.outcome]), [["GH_TOKEN", "refused"]]);
  assert.equal(made(), 0, "no sandbox was asked for");
  const { sh: bare, made: bareMade } = await bridged(t, undefined);
  const none = await bare("agentrun-secret ls");
  assert.deepEqual([none.code, none.out], [2, "agentrun-secret: this pane has no keys: its runner holds no seal key to read 1Password with, so run the agent on one that does\n"]);
  assert.equal(bareMade(), 0);
});

test("a pane that reads other agents' workspaces (a workspace disk's /ws) cuts every agent's granted value from its views, and still gives its commands this agent's alone", async (t) => {
  const grants = [...GRANTS, { agent: "someone-else", name: "GH_TOKEN", reference: "op://Shared/Sentry/credential" }];
  const events = [];
  const { fx, secrets, carried, audit } = await paneKeys(t, grants, events, { seesOtherAgents: true });
  const { sh, root } = await bridged(t, secrets);
  // What another agent's command saved in its own workspace, which this pane reads at /ws.
  writeFileSync(join(root, "other.env"), `SHARED=${fx.values.shared}\n`);
  const primed = await secrets.prime();
  // Another agent's grant of a name this agent has too is read under its own name; one the service account can't read is
  // named, as this agent's own are.
  assert.deepEqual(primed, { held: ["GH_TOKEN", "GH_TOKEN (agent someone-else)", "LINEAR_API_KEY"], unread: ["OPS_KEY (agent someone-else)"] });
  assert.deepEqual([...new Set(carried)].sort(), [fx.token, fx.values.github, fx.values.envLinear, fx.values.shared].sort());
  // This agent's own values are carried on their own, before any other agent's is read: a slow read of another agent's
  // never holds this agent's masks back past the pane's start.
  assert.deepEqual(events.map((e) => [...e.carried].sort()), [[fx.token], [fx.values.github, fx.values.envLinear].sort(), [fx.values.shared]]);
  assert.deepEqual(audit, [], "no command was given one: nothing on the timeline");
  const read = await sh("cat other.env");
  assert.equal(read.out, `SHARED=${"*".repeat(fx.values.shared.length)}\n`);
  // Masked, never granted: another agent's name is refused, and this agent's own GH_TOKEN is its own value.
  const asked = await sh("agentrun-secret exec --keys OPS_KEY -- printenv OPS_KEY");
  assert.equal(asked.code, 2);
  assert.match(asked.out, /OPS_KEY is not granted to this agent/);
  assert.deepEqual(await sh("agentrun-secret ls"), { code: 0, out: "GH_TOKEN\nLINEAR_API_KEY\n" });
  // Without it (the agent's own disk, no /ws), another agent's grant is not read.
  const { secrets: own } = await paneKeys(t, grants);
  assert.deepEqual(await own.prime(), { held: ["GH_TOKEN", "LINEAR_API_KEY"], unread: [] }, "another agent's grants are not read");
});

test("the owner's grants: saved and read whole through the API, 422 in words for a bad one, none by default", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { api, store } = await serve(t, { runner: false });
  assert.deepEqual((await api("GET", "/settings/secret-grants")).body, { grants: [] });
  const saved = await api("PUT", "/settings/secret-grants", { grants: GRANTS });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body, { grants: GRANTS });
  assert.deepEqual((await api("GET", "/settings/secret-grants")).body, { grants: GRANTS });
  assert.deepEqual(await readGrants(store.settings), GRANTS);
  const bad = await api("PUT", "/settings/secret-grants", { grants: [{ agent: "triage", name: "GH_TOKEN", reference: "a literal token" }] });
  assert.equal(bad.status, 422);
  assert.match(JSON.stringify(bad.body), /grants\[0\]\.reference is not a 1Password reference/);
  assert.deepEqual(await readGrants(store.settings), GRANTS, "a refused PUT changes nothing");
});

test("an opted-in pane requires both its connection mask and all named masks", async (t) => {
  const lease = new VaultLease({ env: {}, store: { sealedKeys: { get: async () => undefined } } });
  const { secrets, rows } = await paneKeys(t, [], [], { tokenInBox: new AbortController().signal, lease: () => lease });
  assert.deepEqual(await secrets.prime(), { held: [], unread: ["OP_SERVICE_ACCOUNT_TOKEN"], missingGrants: true });
  rows.set(SECRET_GRANTS_KEY, { grants: [GRANTS[0]] });
  assert.deepEqual(await secrets.prime(), { held: [], unread: ["GH_TOKEN", "OP_SERVICE_ACCOUNT_TOKEN"], missingGrants: true });
});

for (const agent of ["triage", "other"]) test(`an opted-in pane masks the rotated connection used to prime a named grant for ${agent}`, async (t) => {
  const settings = Promise.withResolvers();
  const { secrets, fx, carried, audit } = await paneKeys(t, [], [], {
    tokenInBox: new AbortController().signal, seesOtherAgents: true,
    lease: () => lease, settings: { get: () => settings.promise },
  });
  const next = onePasswordFixture(await scratch(t));
  const { store, sealKey } = savedConnection(fx);
  let maskedAtRead = false;
  const lease = new VaultLease({ store, sealKey, env: {}, maker: (token) => {
    maskedAtRead = token === next.token && carried.includes(token);
    return fakeMaker(next.path)(token);
  } });
  const priming = secrets.prime();
  await new Promise(setImmediate);
  assert.ok(carried.includes(fx.token));
  const replacement = sealColumn(sealKey, sealedAt.sealedKey("OP_SERVICE_ACCOUNT_TOKEN"), next.token);
  store.sealedKeys.get = async () => replacement;
  settings.resolve({ grants: [{ ...GRANTS[0], agent }] });
  assert.deepEqual((await priming).unread, []);
  const values = [fx.token, next.token, next.values.github];
  const line = lineMask(secrets.shown)(JSON.stringify({ text: values.join(" ") }));
  assert.ok(JSON.parse(line).text === values.map((value) => "*".repeat(value.length)).join(" "), "the first line masks both connections and the named value");
  assert.ok(values.every((value) => carried.includes(value)), "the run masks the same values before the first command");
  assert.ok(maskedAtRead, "the account is masked even if it rotates again while the read is in flight");
  assert.deepEqual(audit, []);
});

test("an opted-in pane masks the replacement account picked after a queued named read", { timeout: 5_000 }, async (t) => {
  const { secrets, fx, carried, audit } = await paneKeys(t, [GRANTS[0]], [], {
    tokenInBox: new AbortController().signal, lease: () => lease,
  });
  const next = onePasswordFixture(await scratch(t));
  const env = { OP_SERVICE_ACCOUNT_TOKEN: fx.token };
  const reading = Promise.withResolvers(), resume = Promise.withResolvers();
  let maskedAtRead = false;
  const lease = new VaultLease({ env, maker: async (token) => {
    if (token === fx.token) {
      reading.resolve();
      await resume.promise;
      return fakeMaker(fx.path)(token);
    }
    maskedAtRead = [fx.token, next.token].every((value) => carried.includes(value) && secrets.shown().includes(value));
    return fakeMaker(next.path)(token);
  } });
  const prior = lease.grant([GRANTS[0].reference]);
  await reading.promise;
  const priming = secrets.prime();
  await new Promise(setImmediate);
  assert.ok(carried.includes(fx.token));
  env.OP_SERVICE_ACCOUNT_TOKEN = next.token;
  await lease.paneToken();
  resume.resolve();
  await prior;
  assert.deepEqual((await priming).unread, []);
  assert.ok(maskedAtRead && carried.includes(next.values.github));
  assert.deepEqual(audit, []);
});

test("an opted-in pane masks a saved key on its first line while the connection lookup is stalled", async (t) => {
  const pending = Promise.withResolvers();
  const { secrets, fx, carried, audit } = await paneKeys(t, GRANTS, [], {
    tokenInBox: new AbortController().signal, lease: () => lease,
  });
  const lease = new VaultLease({ env: { OP_SERVICE_ACCOUNT_TOKEN: fx.token }, maker: fakeMaker(fx.path) });
  const lookup = t.mock.method(lease, "paneToken", () => pending.promise);
  const priming = secrets.prime();
  await new Promise(setImmediate);
  assert.equal(lookup.mock.callCount(), 1);
  const line = lineMask(secrets.shown)(JSON.stringify({ text: fx.values.github }));
  assert.equal(JSON.parse(line).text, "*".repeat(fx.values.github.length));
  assert.ok(carried.includes(fx.values.github) && carried.includes(fx.token), "the named lookup already used this connection");
  pending.resolve({ value: fx.token });
  assert.deepEqual((await priming).unread, []);
  assert.ok(carried.includes(fx.token));
  assert.deepEqual(audit, []);
});

test("an opted-in pane masks a saved key on its first line when the connection and grants each take six seconds", async (t) => {
  const delay = () => new Promise((resolve) => setTimeout(resolve, 6_000));
  const { secrets, fx, carried, audit } = await paneKeys(t, GRANTS, [], {
    tokenInBox: new AbortController().signal, lease: () => lease,
    settings: { async get() { await delay(); return { grants: GRANTS }; } },
  });
  const lease = new VaultLease(savedConnection(fx, (read) => read === 1 ? delay() : undefined));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const priming = secrets.prime();
  t.mock.timers.tick(6_000);
  await new Promise(setImmediate);
  t.mock.timers.tick(4_000);
  await new Promise(setImmediate);
  // The first line can show what an earlier claim saved, before a command asks for any key.
  const line = lineMask(secrets.shown)(JSON.stringify({ text: fx.values.github }));
  assert.equal(JSON.parse(line).text, "*".repeat(fx.values.github.length));
  assert.ok(carried.includes(fx.values.github) && carried.includes(fx.token));
  assert.deepEqual((await priming).unread, []);
  assert.deepEqual(audit, []);
});

test("a new claim cuts every value granted to the agent from the start: a key an earlier claim's command saved in the workspace is masked on a plain read, given to no command that does not ask, and on no timeline", async (t) => {
  const grants = [...GRANTS, { agent: "triage", name: "BROKEN", reference: "op://Panes/No Such Item/password" }];
  const { fx, secrets, carried, audit } = await paneKeys(t, grants);
  const { sh, root } = await bridged(t, secrets);
  // What an earlier claim's command left in the agent's workspace, which outlives the claim.
  writeFileSync(join(root, "saved.env"), `GH_TOKEN=${fx.values.github}\nLINEAR=${fx.values.envLinear}\n`);
  assert.deepEqual(secrets.shown(), [], "nothing given yet in this claim");
  const primed = await secrets.prime();
  assert.deepEqual(primed, { held: ["GH_TOKEN", "LINEAR_API_KEY"], unread: ["BROKEN"] }, "another agent's OPS_KEY is not read");
  assert.deepEqual([...new Set(carried)].sort(), [fx.token, fx.values.github, fx.values.envLinear].sort(), "each carried into the run's redactor");
  assert.deepEqual(audit, [], "no command was given one: nothing on the timeline");
  const read = await sh("cat saved.env");
  assert.equal(read.out, `GH_TOKEN=${"*".repeat(fx.values.github.length)}\nLINEAR=${"*".repeat(fx.values.envLinear.length)}\n`);
  assert.deepEqual(await sh("printenv GH_TOKEN; echo end"), { code: 0, out: "end\n" }, "a command that does not ask has none");
  // The file keeps the value: only what leaves the sandbox toward the CLI is cut.
  assert.equal(readFileSync(join(root, "saved.env"), "utf8").includes(fx.values.github), true);
  // A claim with no named grants masks only the connection.
  const { fx: noGrants, secrets: none, carried: noneCarried } = await paneKeys(t, []);
  assert.deepEqual(await none.prime(), { held: [], unread: [] });
  assert.deepEqual(noneCarried, [noGrants.token]);
});

test("a grant taken back while the claim runs reads as refused on the timeline, once; given back, granted again; a name never granted here stays off it", async (t) => {
  const { secrets, audit, rows } = await paneKeys(t, GRANTS);
  const { sh } = await bridged(t, secrets);
  const command = "agentrun-secret exec --keys GH_TOKEN -- true";
  const lines = () => audit.map((line) => [line.name, line.outcome, line.reason ?? ""]);
  assert.equal((await sh(command)).code, 0);
  rows.set(SECRET_GRANTS_KEY, { grants: GRANTS.filter((grant) => grant.name !== "GH_TOKEN") });
  const refused = await secrets.grant(["GH_TOKEN"]);
  assert.match(refused.refused, /^GH_TOKEN is not granted to this agent/);
  await secrets.grant(["GH_TOKEN"]);
  assert.deepEqual(lines(), [["GH_TOKEN", "granted", ""], ["GH_TOKEN", "refused", "its grant was taken back"]], "the refusal once, not at each ask");
  rows.set(SECRET_GRANTS_KEY, { grants: GRANTS });
  assert.equal((await sh(command)).code, 0);
  assert.deepEqual(lines().at(-1), ["GH_TOKEN", "granted", ""], "given back, it shows as granted again");
  await secrets.grant(["OPS_KEY"]);
  assert.equal(audit.length, 3, "another agent's name, never granted here, writes nothing");
});
