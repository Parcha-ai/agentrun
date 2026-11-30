import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, utimesSync, writeFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { cli, scratch, server } from "./support.mjs";
import { deployCapturedSetup as runCaptured, deployConnected, localSetup as runLocal } from "../lib/deploy-local.mjs";

const BASE = "https://console.example/v2";
const OWNER = "owner-credential-never-print";
const ENROLL = "enrollment-credential-never-print";
const CONNECTOR = "connector-credential-never-print";
const NOW = Date.parse("2026-01-01T00:00:00Z");
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const excludedSkill = { kind: 'skill', name: '1b1cf777507a9850d6972a4c04a63221276b823d777952b400490b0185d5901f', source: '/skills/unportable' };
const deployCapturedSetup = (ctx, source, target, options) => runCaptured(ctx, source, target, { now: () => NOW, ...options });
const localSetup = (ctx, options) => runLocal(ctx, { now: () => NOW, ...options });
const snapshot = (digest = "a".repeat(64)) => ({ version: 1, scope: "setup", digest, complete: true,
  source: { runtime: "codex", machine_id: "machine", project: "/projects/example", selector: { kind: "project" } },
  entries: [{ path: "instructions/AGENTS.md", role: "instruction", type: "file", bytes: 4 }], project: { git: null }, blobs: {}, skills: [{ name: "test", source: "/skills/user/test" }],
  configuration: { tools: [] }, blockers: [] });
const captured = (digest) => ({ snapshot: snapshot(digest), target: { ...snapshot().source, skills: ["test"], capabilities: { launch: true } } });
const fail = (code, message) => Object.assign(new Error(message), { code });
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentrun-local-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let out = "", err = "";
  const ctx = { values: { yes: true }, args: [], env: { HOME: dir, XDG_CONFIG_HOME: join(dir, ".config") },
    io: { stdin: { isTTY: false }, stdout: { write: x => out += x }, stderr: { write: x => err += x } },
    cli: { fail, alive: pid => { try { process.kill(pid, 0); return true; } catch { return false; } }, privateFile: file => { try { return readFileSync(file, "utf8"); } catch (e) { if (e.code !== "ENOENT") throw e; } } } };
  return { dir, ctx, output: () => ({ out, err }), clear: () => { out = ""; err = ""; } };
}
function destination({ loseUpload = false, loseRegistration = false, blocker = false, capability = { version: 1, scopes: ["setup"], runtimes: ["claude-code", "codex", "pi"] }, staleCurrent = false, clock = { now: NOW } } = {}) {
  const seen = [], state = { generation: "generation", sequence: -1, enabled: true, agent_id: "remote-existing", source: snapshot().source };
  let moved = false, currentSnapshot, uploaded = false, registered = false;
  const call = async (path, init = {}) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    seen.push({ path: new URL(path).pathname, method: init.method, body, auth: new Headers(init.headers).get("authorization") });
    const route = new URL(path).pathname.slice(3);
    let value;
    if (route === "/capabilities") value = { source_deployment: capability };
    else if (route === "/connectors/enrollment") value = { enrollment_token: `${ENROLL}-${clock.now}`, expires_at: new Date(clock.now + 10 * MINUTE).toISOString() };
    else if (route === "/connectors") {
      if (loseRegistration && !registered) { registered = true; throw new Error("connection reset"); }
      value = { connector: { id: "connector", capabilities: { observe: true, native_execution: false, history_import: false, config_sync: true } }, credential: `${CONNECTOR}-${clock.now}`, credential_expires_at: new Date(clock.now + 30 * DAY).toISOString() };
    }
    else if (route.endsWith("/import")) { state.target_id = body.target_id; value = { agent_id: "remote-existing" }; }
    else if (route.endsWith("/sync/grant")) { if (moved && currentSnapshot !== state.snapshot) currentSnapshot = state.snapshot; value = state; }
    else if (route.endsWith("/sync")) {
      if (state.sequence === body.sequence) assert.equal(state.attempt.digest, body.snapshot.digest);
      Object.assign(state, { sequence: body.sequence, snapshot: body.snapshot.digest, exclusions: body.snapshot.exclusions ?? [], attempt: { digest: body.snapshot.digest, blockers: [] } });
      if (loseUpload && !uploaded) { uploaded = true; throw new Error("connection reset"); }
      value = state;
    } else if (route.endsWith("/source/move")) { moved = true; currentSnapshot = staleCurrent ? "b".repeat(64) : state.snapshot; value = { source: { moved: true }, agent: { agent_id: state.agent_id } }; }
    else if (route.endsWith("/source")) value = { scope: "setup", enabled: true, moved, exclusions: state.exclusions ?? [], state: blocker ? "needs_attention" : moved ? "moved" : "ready", snapshot: state.snapshot, current_snapshot: moved ? currentSnapshot : undefined,
      connection: { connector_id: "connector", target_id: state.target_id ?? "target" }, blockers: blocker ? [{ code: "model", message: "Choose a destination model." }] : [] };
    else if (route === "/agents/remote-existing") value = { agent_id: "remote-existing", console_url: "https://console.example/#/agents/remote-existing", revision: "revision" };
    else throw Error("Unexpected request " + route);
    return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: call, seen, state };
}
const target = { base: BASE, token: OWNER };

test("connect then deploy keeps its identity, source assets, least-privilege grant and private credential journal", async t => {
  const local = setup(t), peer = destination();
  assert.equal(await deployCapturedSetup(local.ctx, captured(), target, { fetch: peer.fetch, connectOnly: true }), 0);
  assert.equal(JSON.parse(local.output().out).status, "connected");
  assert.equal(JSON.parse(local.output().out).scope, "setup");
  assert.equal(JSON.parse(local.output().out).application_repository, "not_uploaded");
  assert.equal(peer.seen.some(x => x.path.endsWith("/move")), false);
  const sent = peer.seen.find(x => x.path.endsWith("/sync")).body.snapshot;
  assert.deepEqual(sent, snapshot());
  const enrolled = peer.seen.find(x => x.path.endsWith("/enrollment")).body.capabilities;
  assert.deepEqual(enrolled, { native_execution: false, history_import: false, config_sync: true });
  const journalRoot = join(local.dir, ".config/agentrun/deployments");
  const orphanedHold = join(journalRoot, readdirSync(journalRoot)[0], "held");
  mkdirSync(orphanedHold, { mode: 0o700 });
  utimesSync(orphanedHold, new Date(0), new Date(0));
  local.clear();
  assert.equal(await deployCapturedSetup(local.ctx, captured(), target, { fetch: peer.fetch }), 0);
  assert.deepEqual(JSON.parse(local.output().out).agent_id, "remote-existing");
  assert.equal(peer.seen.filter(x => x.path.endsWith("/import")).length, 1);
  const hostedRoutes = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).agentrun.hostedRoutes;
  const requiredRoutes = peer.seen.map(request => request.path.slice('/v2'.length)
      .replace('/connectors/connector', '/connectors/{connector_id}')
      .replace(`/targets/${peer.state.target_id}`, '/targets/{target_id}')
      .replace('/agents/remote-existing', '/agents/{agent_id}'));
  assert.deepEqual([...new Set(requiredRoutes.filter(route => !hostedRoutes.includes(route)))], [], 'every observed deployment request must be declared in hostedRoutes');
  assert.deepEqual(peer.seen.find(x => x.path.endsWith("/move")).body, { snapshot: snapshot().digest });
  assert.equal(peer.seen.filter(x => x.path.endsWith("/sync")).length, 1);
  assert.equal(JSON.parse(local.output().out).console_url, "https://console.example/#/agents/remote-existing");
  const root = join(local.dir, ".config", "agentrun", "deployments");
  const held = join(root, readdirSync(root)[0]);
  assert.equal(statSync(held).mode & 0o777, 0o700);
  assert.equal(statSync(join(held, "state.json")).mode & 0o777, 0o600);
  for (const secret of [OWNER, ENROLL, CONNECTOR]) assert.equal((local.output().out + local.output().err).includes(secret), false);
});

test("lost registration or upload response reuses its exact request and credential without a second agent", async t => {
  for (const boundary of ["registration", "upload"]) {
    const local = setup(t), peer = destination({ loseUpload: boundary === "upload", loseRegistration: boundary === "registration" });
    await assert.rejects(deployCapturedSetup(local.ctx, captured(), target, { fetch: peer.fetch }), e => e.code === 1);
    local.clear();
    assert.equal(await deployCapturedSetup(local.ctx, captured(), target, { fetch: peer.fetch }), 0);
    const retries = peer.seen.filter(x => boundary === "upload" ? x.path.endsWith("/sync") : x.path === "/v2/connectors");
    assert.equal(retries.length, 2);
    assert.deepEqual(retries[0], retries[1]);
    assert.equal(peer.seen.filter(x => x.path.endsWith("/enrollment")).length, 1);
    assert.equal(peer.seen.filter(x => x.path.endsWith("/import")).length, 1);
  }
});

test("expired enrollment and connector credentials recover without changing agent identity or pending snapshot bytes", async t => {
  for (const boundary of ["registration", "upload"]) {
    const local = setup(t), clock = { now: NOW }, peer = destination({ clock, loseRegistration: boundary === "registration", loseUpload: boundary === "upload" });
    let loseRenewal = false;
    const options = { fetch: async (url, init) => {
      const response = await peer.fetch(url, init);
      if (loseRenewal && new URL(url).pathname === "/v2/connectors") { loseRenewal = false; throw new Error("connection reset"); }
      return response;
    }, now: () => clock.now };
    await assert.rejects(deployCapturedSetup(local.ctx, captured(), target, options), e => e.code === 1);
    const root = join(local.dir, ".config/agentrun/deployments"), journal = join(root, readdirSync(root)[0]);
    const before = JSON.parse(readFileSync(join(journal, "state.json"), "utf8"));
    assert.equal(before[boundary === "registration" ? "enrollment_expires_at" : "credential_expires_at"], new Date(NOW + (boundary === "registration" ? 10 * MINUTE : 30 * DAY)).toISOString());
    clock.now += boundary === "registration" ? 11 * MINUTE : 31 * DAY;
    if (boundary === "upload") {
      loseRenewal = true;
      await assert.rejects(deployCapturedSetup(local.ctx, captured(), target, options), e => e.code === 1);
    }
    assert.equal(await deployCapturedSetup(local.ctx, captured(), target, options), 0);
    const after = JSON.parse(readFileSync(join(journal, "state.json"), "utf8"));
    assert.equal(after.installation_id, before.installation_id);
    assert.equal(after.target_id, before.target_id);
    assert.equal(after.agent_id, "remote-existing");
    assert.equal(after.connector_id, "connector");
    assert.equal(after.credential_expires_at, new Date(clock.now + 30 * DAY).toISOString());
    assert.equal(after.enrollment_token, undefined);
    const enrollments = peer.seen.filter(x => x.path.endsWith("/enrollment"));
    assert.equal(enrollments.length, 2);
    assert.equal(enrollments[1].body.connector_id, boundary === "upload" ? before.connector_id : undefined);
    assert.equal(peer.seen.filter(x => x.path.endsWith("/import")).length, 1);
    const registrations = peer.seen.filter(x => x.path === "/v2/connectors");
    assert.equal(registrations[0].body.installation_id, registrations[1].body.installation_id);
    assert.notEqual(registrations[0].body.operation_id, registrations[1].body.operation_id);
    if (boundary === "upload") {
      assert.equal(registrations.length, 3);
      assert.deepEqual(registrations[1], registrations[2]);
      const uploads = peer.seen.filter(x => x.path.endsWith("/sync"));
      assert.equal(uploads.length, 2);
      assert.deepEqual(uploads[0].body, uploads[1].body);
      assert.notEqual(uploads[0].auth, uploads[1].auth);
    }
  }
});

test("a rejected unexpired credential preserves the connection and pending snapshot instead of renewing authorization", async t => {
  const local = setup(t), peer = destination({ loseUpload: true });
  await assert.rejects(deployCapturedSetup(local.ctx, captured(), target, { fetch: peer.fetch }), e => e.code === 1);
  const root = join(local.dir, ".config/agentrun/deployments"), journal = join(root, readdirSync(root)[0]);
  const pending = readFileSync(join(journal, "pending.json"), "utf8"), saved = readFileSync(join(journal, "state.json"), "utf8");
  await assert.rejects(deployCapturedSetup(local.ctx, captured(), target, { fetch: async (url, init) => {
    if (new URL(url).pathname.endsWith("/sync/grant")) return Response.json({ error: { code: "unauthorized", message: "Credential revoked." } }, { status: 401 });
    return peer.fetch(url, init);
  } }), e => e.code === 4 && /revoked or replaced/.test(e.message));
  assert.equal(peer.seen.filter(x => x.path.endsWith("/enrollment")).length, 1);
  assert.equal(readFileSync(join(journal, "state.json"), "utf8"), saved);
  assert.equal(readFileSync(join(journal, "pending.json"), "utf8"), pending);
});

test("a changed exclusion selection cannot replay pending bytes, while reordered selections keep the same agent", async t => {
  for (const changed of [true, false]) {
    const local = setup(t), peer = destination({ loseUpload: true }), original = captured();
    original.snapshot.exclusions = [excludedSkill, { kind: 'tool', name: 'local-server' }];
    await assert.rejects(deployCapturedSetup(local.ctx, original, target, { fetch: peer.fetch }), e => e.code === 1);
    const root = join(local.dir, '.config/agentrun/deployments'), journal = join(root, readdirSync(root)[0]);
    const pending = readFileSync(join(journal, 'pending.json'), 'utf8'), saved = readFileSync(join(journal, 'state.json'), 'utf8'), calls = peer.seen.length;
    const next = captured('b'.repeat(64));
    next.snapshot.exclusions = changed ? [{ kind: 'tool', name: 'local-server' }] : [...original.snapshot.exclusions].reverse();
    if (changed) {
      await assert.rejects(deployCapturedSetup(local.ctx, next, target, { fetch: peer.fetch }), e => e.code === 2 && /different exclusions/.test(e.message));
      assert.equal(peer.seen.length, calls, 'selection refusal happens before any destination request');
      assert.equal(readFileSync(join(journal, 'pending.json'), 'utf8'), pending);
      assert.equal(readFileSync(join(journal, 'state.json'), 'utf8'), saved);
    } else {
      assert.equal(await deployCapturedSetup(local.ctx, next, target, { fetch: peer.fetch }), 0);
      assert.equal(peer.seen.filter(x => x.path.endsWith('/import')).length, 1);
      assert.deepEqual(peer.seen.filter(x => x.path.endsWith('/sync'))[1].body, JSON.parse(pending));
      assert.equal(JSON.parse(local.output().out).snapshot, next.snapshot.digest);
    }
  }
});

test("paused journal publication and release cannot interfere with a competing command's ownership", async t => {
  for (const phase of ["publish", "release"]) {
    const local = setup(t), peer = destination();
    await deployCapturedSetup(local.ctx, captured(), target, { fetch: peer.fetch, connectOnly: true });
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(`
      const fs = require("node:fs"), { basename, dirname } = require("node:path");
      const { parentPort, workerData } = require("node:worker_threads");
      const mkdir = fs.mkdirSync, rm = fs.rmSync, gate = new Int32Array(workerData.gate);
      const pause = () => { parentPort.postMessage({ paused: true }); Atomics.wait(gate, 0, 0); };
      fs.mkdirSync = function(path, ...args) {
        const result = mkdir(path, ...args), name = basename(path);
        if (workerData.phase === "publish" && (name === "held" || name.startsWith(".hold-"))) {
          fs.utimesSync(path, new Date(0), new Date(0));
          pause();
        }
        return result;
      };
      fs.rmSync = function(path, ...args) {
        const result = rm(path, ...args);
        if (workerData.phase === "release" && basename(dirname(path)) === "held" && basename(path).endsWith(".json")) pause();
        return result;
      };
      require("node:module").syncBuiltinESMExports();
      (async () => {
        const { deployCapturedSetup } = await import(workerData.module);
        let requests = 0;
        const ctx = { values: { yes: true }, env: workerData.env,
          io: { stdin: { isTTY: false }, stdout: { write() {} }, stderr: { write() {} } },
          cli: { fail: (code, message) => Object.assign(new Error(message), { code }), alive: () => true,
            privateFile: path => fs.readFileSync(path, "utf8") } };
        try {
          await deployCapturedSetup(ctx, workerData.captured, workerData.target, { connectOnly: true, now: () => workerData.now,
            fetch: async () => {
              const response = workerData.responses[requests++];
              if (!response) throw new Error("Unexpected network request");
              return Response.json(response);
            } });
          parentPort.postMessage({ code: 0, requests });
        } catch (error) { parentPort.postMessage({ code: error.code, requests }); }
      })().catch(error => { throw error; });
    `, { eval: true, workerData: { gate: gate.buffer, module: new URL("../lib/deploy-local.mjs", import.meta.url).href,
      env: local.ctx.env, captured: captured(), target, now: NOW, phase,
      responses: phase === "publish" ? [] : [peer.state, { scope: "setup", state: "ready", snapshot: snapshot().digest, blockers: [] }, { agent_id: "remote-existing" }] } });
    t.after(() => worker.terminate());
    assert.deepEqual((await once(worker, "message"))[0], { paused: true });
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const competing = deployCapturedSetup(local.ctx, captured(), target, { connectOnly: true, fetch: async (url, init) => {
      entered.resolve(); await release.promise; return peer.fetch(url, init);
    } });
    competing.catch(entered.reject);
    try {
      await entered.promise;
      const result = once(worker, "message");
      Atomics.store(gate, 0, 1); Atomics.notify(gate, 0);
      assert.deepEqual((await result)[0], phase === "publish" ? { code: 2, requests: 0 } : { code: 0, requests: 3 });
      const root = join(local.dir, ".config/agentrun/deployments");
      assert.equal(readdirSync(join(root, readdirSync(root)[0], "held")).length, 1);
    } finally { release.resolve(); await competing; }
  }
});

test("source blockers, destination blockers, paused sync and missing confirmation never cut over", async t => {
  for (const kind of ["source", "destination", "paused", "confirmation"]) {
    const local = setup(t), peer = destination({ blocker: kind === "destination" }), source = captured();
    if (kind === "source") { source.snapshot.complete = false; source.snapshot.blockers = [
      { code: "extension", message: "The extension needs an adapter.", path: "skills/build/scripts/check.sh" },
      { code: "secret_content", message: "A credential was withheld.", path: `project/${OWNER}.txt` },
    ]; }
    if (kind === "paused") { peer.state.enabled = false; source.snapshot.exclusions = [excludedSkill]; }
    if (kind === "confirmation") local.ctx.values.yes = false;
    assert.equal(await deployCapturedSetup(local.ctx, source, target, { fetch: peer.fetch }), kind === "confirmation" ? 2 : 3);
    assert.equal(peer.seen.some(x => x.path.endsWith("/move")), false);
    if (["source", "confirmation"].includes(kind)) assert.equal(peer.seen.length, 0);
    if (kind === "paused") {
      const report = JSON.parse(local.output().out);
      assert.equal(peer.seen.some(x => x.path.endsWith('/sync')), false);
      assert.equal(report.agent_id, 'remote-existing');
      assert.equal(report.resume, undefined, 'a connected resume must not claim a selection that was never uploaded');
      assert.deepEqual(report.exclusions, [excludedSkill]);
      assert.deepEqual(report.source_resume.args.slice(-2), ['--exclude-skill', excludedSkill.name]);
    }
    if (kind === "source") {
      const report = JSON.parse(local.output().out);
      assert.equal(report.blockers[0].path, "skills/build/scripts/check.sh");
      assert.equal(report.blockers[1].path, "project/[hidden].txt");
      assert.deepEqual({ runtime: report.runtime, files: report.files, bytes: report.bytes, skills: report.skills, tools: report.tools },
        { runtime: "codex", files: 1, bytes: 4, skills: 1, tools: 0 });
      assert.ok(local.output().err.includes('"skills/build/scripts/check.sh"'));
      assert.equal((local.output().out + local.output().err).includes(OWNER), false);
    }
  }
});

test("agent-only deployment refuses application payloads and preserves legacy journal bytes without requests", async t => {
  for (const mutate of [snapshot => { delete snapshot.scope; }, snapshot => { snapshot.entries[0].role = "project"; },
    snapshot => { snapshot.entries[0].path = "project/main.ts"; }, snapshot => { snapshot.project.git = { bundle: { sha256: "a".repeat(64) } }; }]) {
    const local = setup(t), peer = destination(), source = captured(); mutate(source.snapshot);
    await assert.rejects(deployCapturedSetup(local.ctx, source, target, { fetch: peer.fetch }), error => error.code === 2);
    assert.equal(peer.seen.length, 0);
  }
  for (const legacy of ["journal", "pending"]) {
    const local = setup(t), peer = destination({ loseUpload: true });
    await assert.rejects(deployCapturedSetup(local.ctx, captured(), target, { fetch: peer.fetch }), error => error.code === 1);
    const root = join(local.dir, ".config/agentrun/deployments"), folder = join(root, readdirSync(root)[0]);
    const file = join(folder, legacy === "journal" ? "state.json" : "pending.json"), value = JSON.parse(readFileSync(file, "utf8"));
    if (legacy === "journal") delete value.scope; else delete value.snapshot.scope;
    writeFileSync(file, JSON.stringify(value));
    const before = ["state.json", "pending.json"].map(name => readFileSync(join(folder, name), "utf8")), calls = peer.seen.length;
    await assert.rejects(deployCapturedSetup(local.ctx, captured(), target, { fetch: peer.fetch }), error => error.code === 2);
    assert.equal(peer.seen.length, calls, legacy);
    assert.deepEqual(["state.json", "pending.json"].map(name => readFileSync(join(folder, name), "utf8")), before, legacy);
  }
});

test("deploying an already connected agent moves that exact identity without enrollment or import", async t => {
  const local = setup(t), peer = destination();
  peer.state.snapshot = snapshot().digest;
  assert.equal(await deployConnected(local.ctx, "remote-existing", target, { fetch: peer.fetch }), 0);
  assert.equal(JSON.parse(local.output().out).agent_id, "remote-existing");
  assert.equal(peer.seen.some(x => x.path.includes("connectors")), false);
  for (const scope of [undefined, "project"]) {
    const legacy = destination(); legacy.state.snapshot = snapshot().digest;
    await assert.rejects(deployConnected(setup(t).ctx, "remote-existing", target, { fetch: async (url, init) => {
      const response = await legacy.fetch(url, init), value = await response.json();
      return Response.json({ ...value, scope });
    } }), error => error.code === 2);
    assert.deepEqual(legacy.seen.map(request => request.method), ["GET"]);
  }

  const connected = setup(t), updating = destination();
  assert.equal(await deployCapturedSetup(connected.ctx, captured(), target, { fetch: updating.fetch }), 0);
  updating.state.snapshot = "c".repeat(64);
  connected.clear();
  assert.equal(await deployConnected(connected.ctx, "remote-existing", target, { fetch: updating.fetch }), 0);
  assert.equal(JSON.parse(connected.output().out).snapshot, "c".repeat(64));
  assert.equal(updating.seen.filter(x => x.path.endsWith("/sync/grant")).length, 2, "the saved connector retries applying the newer snapshot");
});

// The destination boundary owns the immutable uploaded setup; connected omissions never invoke its local reader.
for (const mode of ["preview", "confirm", "apply", "already-applied", "lost-accepted", "lost-unaccepted", "malformed-accepted", "unavailable-accepted", "stale", "unauthorized", "changed-readback", "changed-before-finish"])
  test(`a connected native omission preserves the uploaded setup: ${mode}`, async t => {
    const local = setup(t), peer = destination();
    peer.state.snapshot = snapshot().digest;
    local.ctx.cli.targetOf = () => target; local.ctx.cli.baseOf = value => value;
    local.ctx.values = { connected: "remote-existing", to: BASE, "exclude-native": ["subagents"],
      ...(mode === "preview" ? { "dry-run": true } : mode === "confirm" ? {} : { yes: true }) };
    let applied = mode === "already-applied", writes = 0, captures = 0, sourceReads = 0;
    const selection = { snapshot: snapshot().digest, source_tools: [{ name: "docs", selected: true, tools: ["search"] }], added_tools: [], catalog_digest: "c".repeat(64) };
    const repository = { provider: "github", access: "read", state: "ready", commit: "d".repeat(40) };
    const fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/source/native-exclusions")) {
        writes++;
        assert.equal(init.method, "PUT");
        assert.deepEqual(JSON.parse(init.body), { snapshot: snapshot().digest, revision: "reviewed-revision", native_exclusions: ["subagents"] });
        if (mode === "stale") return Response.json({ detail: { code: "source_native_exclusions_changed", message: "Review the current revision." } }, { status: 409 });
        if (mode === "unauthorized") return Response.json({ error: { code: "forbidden", message: "Not allowed." } }, { status: 403 });
        applied = mode !== "lost-unaccepted";
        if (mode.startsWith("lost-") || mode === "changed-readback") throw new Error("connection reset");
        if (mode === "malformed-accepted") return new Response("not json");
        if (mode === "unavailable-accepted") return Response.json({ detail: { code: "source_unavailable", message: "Unconfirmed." } }, { status: 503 });
        return Response.json(status());
      }
      const response = await peer.fetch(url, init), value = await response.json();
      if (path.endsWith("/capabilities")) return Response.json({ source_deployment: { ...value.source_deployment, destination_native_exclusions: ["subagents"] } });
      if (path.endsWith("/source")) {
        sourceReads++;
        const observed = status();
        if (mode === "changed-before-finish" && sourceReads > 1) observed.tool_selection.revision = "later-edit";
        return Response.json({ ...value, ...observed, moved: value.moved,
          ...(value.moved && applied ? { state: "moved" } : {}) });
      }
      return Response.json(value);
    };
    function status() {
      return { scope: "setup", enabled: true, snapshot: snapshot().digest, state: applied ? "ready" : "needs_attention",
        exclusions: [excludedSkill], repository,
        blockers: applied ? [] : [{ code: "native_capability", message: "Subagent delegation is unavailable." }],
        tool_selection: { ...selection, revision: applied ? "accepted-revision" : "reviewed-revision",
          ...(applied ? { native_exclusions: ["subagents"] } : {}),
          ...(writes && mode === "changed-readback" ? { source_tools: [] } : {}) } };
    }
    const invoke = () => localSetup(local.ctx, { fetch, capture: () => { captures++; throw new Error("must not recapture"); } });
    if (["lost-accepted", "lost-unaccepted", "malformed-accepted", "unavailable-accepted", "changed-readback"].includes(mode)) {
      await assert.rejects(invoke(), error => error.code === 1 && !error.message.includes(OWNER));
      assert.equal(writes, 1);
      assert.equal(JSON.parse(local.output().out).status, ["lost-unaccepted", "changed-readback"].includes(mode) ? "native_exclusion_unknown" : "native_exclusion_confirmed");
      assert.equal(peer.seen.filter(x => x.path.endsWith("/source")).length, 2, "one status read reconciles the uncertain write");
    } else if (mode === "stale") {
      await assert.rejects(invoke(), error => error.code === 1 && /source_native_exclusions_changed/.test(error.message));
      assert.equal(writes, 1);
    } else if (mode === "unauthorized" || mode === "changed-before-finish") {
      await assert.rejects(invoke(), error => error.code === (mode === "unauthorized" ? 4 : 2));
      assert.equal(writes, 1);
    } else {
      assert.equal(await invoke(), mode === "confirm" ? 2 : 0);
      assert.equal(writes, mode === "apply" ? 1 : 0);
      if (mode !== "confirm") {
        const report = JSON.parse(local.output().out);
        assert.equal(report.snapshot, snapshot().digest);
        assert.deepEqual(report.exclusions, [excludedSkill]);
        if (mode === "preview") {
          assert.equal(report.revision, "reviewed-revision");
          assert.deepEqual(report.destination_native_exclusions, []);
          assert.deepEqual(report.proposed_destination_native_exclusions, ["subagents"]);
          assert.deepEqual(report.blockers.map(item => item.code), ["native_capability"]);
        } else assert.deepEqual(report.destination_native_exclusions, ["subagents"]);
      }
    }
    assert.equal(peer.seen.filter(x => x.path.endsWith("/move")).length, ["apply", "already-applied"].includes(mode) ? 1 : 0);
    assert.equal(peer.seen.some(x => x.path.includes("connectors")), false);
    assert.equal(captures, 0);
    assert.deepEqual(readdirSync(local.dir), [], "no capture, enrollment or deployment journal is created");
  });

test("connected native omissions require their distinct advertised capability and reject capture-only flags", async t => {
  for (const option of ["unsupported-destination", "plugins", "exclude-skill", "exclude-tool"]) {
    const local = setup(t), peer = destination({ capability: { version: 1, scopes: ["setup"], runtimes: ["codex"], native_exclusions: ["subagents"] } });
    local.ctx.cli.targetOf = () => target; local.ctx.cli.baseOf = value => value;
    local.ctx.values = { connected: "remote-existing", to: BASE, "dry-run": true, "exclude-native": [option === "plugins" ? "plugins" : "subagents"],
      ...(["exclude-skill", "exclude-tool"].includes(option) ? { [option]: ["choice"] } : {}) };
    await assert.rejects(localSetup(local.ctx, { fetch: peer.fetch, capture: () => { throw new Error("must not capture"); } }),
      error => error.code === (option === "unsupported-destination" ? 5 : 2));
    assert.deepEqual(peer.seen.map(x => [x.method, x.path]), option === "unsupported-destination" ? [["GET", "/v2/capabilities"]] : []);
  }
});

test("a connected agent never sends its saved connector credential to another destination with the same IDs", async t => {
  for (const mismatch of ["base", "workspace"]) {
    const local = setup(t), peer = destination();
    const original = { ...target, workspace: "team:original" };
    assert.equal(await deployCapturedSetup(local.ctx, captured(), original, { fetch: peer.fetch }), 0);
    peer.state.snapshot = "c".repeat(64);
    const other = { ...original, [mismatch]: mismatch === "base" ? "https://other.example/v2" : "team:other" };
    const grants = peer.seen.filter(x => x.path.endsWith("/sync/grant")).length;
    await assert.rejects(deployConnected(local.ctx, "remote-existing", other, { fetch: peer.fetch }), e => e.code === 2);
    assert.equal(peer.seen.filter(x => x.path.endsWith("/sync/grant")).length, grants, `${mismatch}: no saved credential reaches the selected destination`);
  }
});

test("a missing or incompatible destination capability refuses before reading the local setup", async t => {
  for (const [capability, values = {}] of [
    [undefined], [false], [{ version: 1, scopes: ["setup"], runtimes: ["codex"] }],
    [{ version: 1, runtimes: ["pi"] }], [{ version: 1, scopes: ["project"], runtimes: ["pi"] }],
    [{ version: 1, scopes: ["setup"], runtimes: ["pi"] }, { "exclude-native": ["planning"] }],
    [{ version: 1, scopes: ["setup"], runtimes: ["codex"], native_exclusions: [] }, { from: "codex", "exclude-native": ["plugins"] }],
    [{ version: 1, scopes: ["setup"], runtimes: ["codex"] }, { from: "codex", "exclude-native": ["subagents"] }],
    [{ version: 1, scopes: ["setup"], runtimes: ["codex"], native_exclusions: ["plugins"] }, { from: "codex", "exclude-native": ["subagents"] }],
  ]) {
    const local = setup(t), peer = destination({ capability: capability ?? null });
    local.ctx.values = { from: "pi", to: "cloud", yes: true, ...values };
    local.ctx.args = ["/projects/example"];
    local.ctx.cli.targetOf = () => target;
    local.ctx.cli.baseOf = value => value;
    let captures = 0;
    await assert.rejects(localSetup(local.ctx, { fetch: peer.fetch, capture: () => { captures++; return captured(); } }), e => e.code === 5);
    assert.equal(captures, 0);
    assert.deepEqual(peer.seen.map(x => [x.method, x.path]), [["GET", "/v2/capabilities"]]);
  }
});

test("capture failures explain fixed limits and policy changes without exposing arbitrary error text", async t => {
  for (const [code, message, expected] of [
    ["limit", "The source snapshot exceeded its time limit.", "time limit"],
    ["limit", "A source file exceeds the per-file byte limit.", "per-file byte limit"],
    ["source_changed", "Native policy changed during export.", "Native policy changed"],
    ["limit", `private path and credential: ${OWNER}`, "could not be captured (limit)"],
    [OWNER, `private path and credential: ${OWNER}`, "could not be captured (source_unavailable)"],
  ]) await t.test(expected, async t => {
    const local = setup(t), peer = destination();
    local.ctx.values = { from: "codex", to: "cloud", "dry-run": true };
    local.ctx.args = ["/projects/example"];
    local.ctx.cli.targetOf = () => target; local.ctx.cli.baseOf = value => value;
    await assert.rejects(localSetup(local.ctx, { fetch: peer.fetch, capture: () => { throw Object.assign(new Error(message), { code, name: OWNER }); } }), error => {
      assert.equal(error.code, 2); assert.ok(error.message.includes(expected), error.message);
      assert.ok(!error.message.includes(OWNER)); assert.match(error.message, /Nothing was uploaded/); return true;
    });
    assert.deepEqual(peer.seen.map(request => request.method), ["GET"]);
    assert.equal(local.output().out, "");
  });
});

test("native provider requirements are disclosed before preview or upload without changing the selected setup", async t => {
  for (const runtime of ["claude-code", "codex", "pi", "opencode", "goose", "cursor", "antigravity"]) {
    const local = setup(t), peer = destination(), source = captured();
    source.target.runtime = source.snapshot.source.runtime = runtime;
    peer.state.source = source.snapshot.source;
    source.snapshot.configuration.model = "saved-model";
    const original = structuredClone(source);
    const nativeKey = runtime === "cursor" ? "Cursor API key" : runtime === "antigravity" ? "Gemini API key" : undefined;
    local.ctx.values["dry-run"] = true;
    assert.equal(await deployCapturedSetup(local.ctx, source, target, { fetch: () => { throw Error("preview must not upload"); } }), 0);
    assert.equal(JSON.parse(local.output().out).runtime, runtime);
    if (nativeKey) {
      assert.ok(local.output().err.includes(nativeKey));
      assert.match(local.output().err, /provider bills model usage separately/);
      assert.match(local.output().err, /model gateway/);
    } else assert.doesNotMatch(local.output().err, /Cursor API key|Gemini API key/);
    local.clear(); local.ctx.values["dry-run"] = false;
    assert.equal(await deployCapturedSetup(local.ctx, source, target, { connectOnly: true, fetch: (url, init) => {
      if (nativeKey) assert.ok(local.output().err.includes(nativeKey), "disclose native provider access before the first write");
      return peer.fetch(url, init);
    } }), 0);
    assert.deepEqual(peer.seen.find(request => request.path.endsWith("/sync")).body.snapshot, original.snapshot);
    assert.deepEqual(source, original);
    assert.equal(peer.seen.some(request => request.path.endsWith("/move")), false);
    for (const secret of [OWNER, ENROLL, CONNECTOR]) assert.equal((local.output().out + local.output().err).includes(secret), false);
  }
});

test("native credential blockers direct the retained draft to model settings without binding, moving or exposing credentials", async t => {
  for (const [runtime, credentialState] of [["cursor", "missing"], ["antigravity", "missing"],
    ["cursor", "configured"], ["antigravity", "configured"], ["antigravity", "unverified"], ["cursor", "blocker-only"]]) {
    const local = setup(t), peer = destination({ blocker: true }), source = captured();
    source.target.runtime = source.snapshot.source.runtime = runtime;
    peer.state.source = source.snapshot.source;
    const configured = credentialState === "configured";
    const fetch = async (url, init) => {
      const response = await peer.fetch(url, init);
      if (!new URL(url).pathname.endsWith("/source")) return response;
      return new Response(JSON.stringify({ ...await response.json(),
        blockers: [{ code: configured || credentialState === "unverified" ? "prerequisite" : "source_harness_credential_unavailable", message: "Review this requirement." }],
        ...(credentialState === "blocker-only" ? {} : { harness_credential: { runtime,
          state: credentialState === "missing" ? "missing" : "configured",
          ...(configured && runtime === "antigravity" ? { verification: { state: "passed" } } : {}) } }),
        setup_url: "https://console.example/agents/cloud-id/settings?section=tools" }));
    };
    assert.equal(await deployCapturedSetup(local.ctx, source, target, { fetch }), 3);
    const result = JSON.parse(local.output().out);
    assert.equal(result.status, "needs_attention");
    assert.equal(result.agent_id, "remote-existing");
    assert.equal(result.snapshot, source.snapshot.digest);
    assert.equal(result.setup_url, "https://console.example/agents/cloud-id/settings?section=tools");
    if (configured) {
      assert.match(local.output().err, /Open this agent's Tools settings:/);
      assert.doesNotMatch(local.output().err, /Open this agent's settings, then select Model, harness & compute:/);
    } else {
      assert.match(local.output().err, /Open this agent's settings, then select Model, harness & compute:/);
      assert.doesNotMatch(local.output().err, /Open this agent's Tools settings:/);
    }
    assert.equal(peer.seen.some(request => /\/(?:move|bind|harness-credential)(?:\/|$)/.test(request.path)), false);
    for (const secret of [OWNER, ENROLL, CONNECTOR]) assert.equal((local.output().out + local.output().err).includes(secret), false);
  }
});

for (const nativeExclusion of ["plugins", "subagents"]) test(`explicit ${nativeExclusion} exclusions reach capture and remain visible in a dry-run without uploads`, async t => {
  const local = setup(t), peer = destination({ capability: { version: 1, scopes: ["setup"], runtimes: ["codex"], native_exclusions: [nativeExclusion] } });
  local.ctx.values = { from: 'codex', to: 'cloud', yes: true, 'dry-run': true, 'exclude-tool': ['local-server'], 'exclude-native': [nativeExclusion], 'exclude-skill': [excludedSkill.name] };
  local.ctx.args = ['/projects/example'];
  local.ctx.cli.targetOf = () => target; local.ctx.cli.baseOf = value => value;
  const exclusions = [{ kind: 'tool', name: 'local-server' }, { kind: 'native', name: nativeExclusion }, excludedSkill];
  assert.equal(await localSetup(local.ctx, { fetch: peer.fetch, capture: options => {
    assert.deepEqual(options.excludeTools, ['local-server']); assert.deepEqual(options.excludeNative, [nativeExclusion]);
    assert.deepEqual(options.excludeSkills, [excludedSkill.name]);
    const result = captured(); result.snapshot.exclusions = exclusions;
    result.snapshot.skills.push({ name: 'test', source: '/skills/project/test' }); return result;
  } }), 0);
  assert.deepEqual(JSON.parse(local.output().out).exclusions, exclusions);
  const resume = JSON.parse(local.output().out).source_resume.args;
  assert.equal(resume[resume.indexOf("--exclude-native") + 1], nativeExclusion, "recapture preserves the reviewed native exclusion");
  assert.deepEqual(JSON.parse(local.output().out).skill_selections, [
    { id: '87ebcbceffe84e3dcd0f773ae30987cf7c58da566470327c19aa44111e48bcb3', name: 'test', source: '/skills/user/test' },
    { id: '82cefcde0a56b608b47b28bd91352548d795b49cfc39a1a832aaf0b5e2f90bfa', name: 'test', source: '/skills/project/test' },
  ]);
  assert.match(local.output().err, /Excluded tool: "local-server"/);
  assert.ok(local.output().err.includes(excludedSkill.source));
  assert.deepEqual(peer.seen.map(request => request.method), ['GET']);
  for (const invalid of ['test', excludedSkill.name.slice(0, 12), excludedSkill.name.toUpperCase()]) {
    local.ctx.values['exclude-skill'] = [invalid];
    await assert.rejects(localSetup(local.ctx, { fetch: peer.fetch, capture: () => { throw Error('must not capture'); } }), e => e.code === 2 && /--exclude-skill/.test(e.message));
  }
  assert.deepEqual(peer.seen.map(request => request.method), ['GET']);
  local.ctx.values['exclude-skill'] = [excludedSkill.name];
  await assert.rejects(localSetup(local.ctx, { fetch: peer.fetch, capture: () => captured() }),
    e => e.code === 2 && /did not confirm/.test(e.message), 'an older exporter cannot silently ignore requested exclusions');
  local.clear(); local.ctx.values['exclude-skill'] = ['f'.repeat(64)];
  assert.equal(await localSetup(local.ctx, { fetch: peer.fetch, capture: () => {
    const result = captured(); result.snapshot.complete = false;
    result.snapshot.exclusions = exclusions.filter(item => item.kind !== 'skill');
    result.snapshot.blockers = [{ code: 'excluded_skill_missing', message: 'Review the unknown skill ID.' }]; return result;
  } }), 3);
  assert.deepEqual(JSON.parse(local.output().out).source_resume.args.slice(-2), ['--exclude-skill', 'f'.repeat(64)],
    'an unresolved requested exclusion must not disappear from the recapture command');
});

for (const workspace of [null, 'user:fixture-owner']) test(`reviewed MCP mapping binds the uploaded snapshot in ${workspace ? 'Cloud' : 'self-hosted'} before Move`, async t => {
  const local = setup(t), peer = destination({ blocker: true });
  local.ctx.values['tool-connection'] = ['docs=account-123'];
  let bound = false, binds = 0;
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith(workspace ? '/source/tools/docs/bind' : '/source/tools')) {
      binds++;
      assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${OWNER}`);
      assert.deepEqual(JSON.parse(init.body), workspace ? { snapshot: snapshot().digest, connection_id: 'account-123' }
        : { snapshot: snapshot().digest, tool: 'docs', server: 'account-123' });
      bound = true;
      return new Response(JSON.stringify({ scope: "setup", snapshot: snapshot().digest, state: 'ready', blockers: [], tool_connections: [{ name: 'docs', ready: true }] }));
    }
    if (path.endsWith('/source/move')) assert.equal(bound, true);
    const response = await peer.fetch(url, init);
    if (!path.endsWith('/source')) return response;
    const state = await response.json();
    return new Response(JSON.stringify({ ...state, tool_connections: [{ name: 'docs', ready: bound }],
      ...(bound ? { state: state.moved ? 'moved' : 'ready', blockers: [] } : {}) }));
  };
  assert.equal(await deployCapturedSetup(local.ctx, captured(), { ...target, workspace }, { fetch }), 0);
  assert.equal(binds, 1);
  assert.equal(JSON.parse(local.output().out).status, 'deployed');
});

test("unknown MCP mapping refuses without binding or moving and reports connection requirements", async t => {
  const local = setup(t), peer = destination({ blocker: true });
  local.ctx.values['tool-connection'] = ['typo=account-123'];
  await assert.rejects(deployCapturedSetup(local.ctx, captured(), { ...target, workspace: 'user:fixture' }, { fetch: peer.fetch }), /no tool requirement/);
  assert.equal(peer.seen.some(request => request.path.endsWith('/move') || request.path.endsWith('/bind')), false);
});

for (const completeInConsole of [false, true]) test(`missing connections keep the upload and preserve identity when deployment finishes in ${completeInConsole ? "the agent setup" : "the CLI"}`, async t => {
  const local = setup(t), peer = destination({ blocker: true }), workspace = 'team:chosen';
  let ready = false;
  const fetch = async (url, init) => {
    const response = await peer.fetch(url, init);
    if (!new URL(url).pathname.endsWith('/source')) return response;
    const state = await response.json();
    return new Response(JSON.stringify({ ...state, state: ready ? state.moved ? 'moved' : 'ready' : 'needs_attention',
      blockers: ready ? [] : [{ code: 'workspace_tool_connection', message: 'Connect the required tool.' }],
      setup_url: 'https://console.example/agents/cloud-id/settings?section=tools',
      repository: { provider: 'github', access: 'read', state: ready ? 'ready' : 'pending' },
      tool_connections: [{ name: 'docs', ready, reason: ready ? undefined : 'needs_connection', candidates: [] }] }));
  };
  const source = captured(); source.snapshot.exclusions = [{ kind: 'tool', name: 'local-server' }, excludedSkill];
  assert.equal(await deployCapturedSetup(local.ctx, source, { ...target, workspace }, { fetch }), 3);
  const pending = JSON.parse(local.output().out);
  assert.equal(pending.setup_url, 'https://console.example/agents/cloud-id/settings?section=tools');
  assert.equal(pending.repository.state, 'pending');
  assert.deepEqual(pending.exclusions, source.snapshot.exclusions);
  assert.deepEqual(pending.resume, { command: 'deploy', args: ['--connected', 'remote-existing', '--to', BASE, '--workspace', workspace], exclusions: source.snapshot.exclusions });
  assert.deepEqual(pending.source_resume, { command: 'deploy', args: ['/projects/example', '--from', 'codex', '--to', BASE, '--workspace', workspace,
    '--exclude-tool', 'local-server', '--exclude-skill', excludedSkill.name] });
  assert.match(local.output().err, /"docs": Needs sign-in/);
  assert.equal(peer.seen.some(request => request.path.endsWith('/move')), false);
  ready = true; local.clear();
  if (completeInConsole) await peer.fetch(`${BASE}/agents/${pending.agent_id}/source/move`, { method: 'POST', body: JSON.stringify({ snapshot: source.snapshot.digest }) });
  const beforeResume = peer.seen.length;
  assert.equal(await deployConnected(local.ctx, pending.agent_id, { ...target, workspace }, { fetch }), 0);
  if (completeInConsole) assert.equal(peer.seen.slice(beforeResume).some(request => request.path.endsWith('/move')), false, 'checking a console-completed deployment does not move it again');
  assert.equal(JSON.parse(local.output().out).agent_id, pending.agent_id);
  assert.equal(JSON.parse(local.output().out).repository.state, 'ready');
  assert.deepEqual(JSON.parse(local.output().out).exclusions, source.snapshot.exclusions);
  assert.equal(peer.seen.filter(request => request.path.endsWith('/import')).length, 1);
  assert.equal(peer.seen.filter(request => request.path.endsWith('/sync')).length, 1);
  assert.equal(peer.seen.filter(request => request.path.endsWith('/move')).length, 1);
});

test("a resumed source grant requeues the confirmed snapshot without changing identity, and a different serving snapshot is never reported deployed", async t => {
  const local = setup(t), peer = destination({ loseUpload: true });
  await assert.rejects(deployCapturedSetup(local.ctx, captured(), target, { fetch: peer.fetch }), e => e.code === 1);
  peer.state.generation = "another-generation";
  assert.equal(await deployCapturedSetup(local.ctx, captured(), target, { fetch: peer.fetch }), 0);
  const uploads = peer.seen.filter(x => x.path.endsWith("/sync"));
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1].body.generation, "another-generation");
  assert.equal(uploads[1].body.sequence, 1);
  assert.deepEqual(uploads[1].body.snapshot, snapshot());
  assert.equal(peer.seen.filter(x => x.path.endsWith("/import")).length, 1, "the resumed grant keeps the connected agent identity");
  const stale = setup(t), stalePeer = destination({ staleCurrent: true });
  await assert.rejects(deployCapturedSetup(stale.ctx, captured(), target, { fetch: stalePeer.fetch }), e => e.code === 1);
  assert.equal(stale.output().out, "");
});

test("a dashboard workspace mismatch refuses export, and separate authenticated workspaces never reuse a source connection", async t => {
  const local = setup(t), capability = { version: 1, scopes: ["setup"], runtimes: ["codex"], workspace_id: "team:first" };
  local.ctx.values = { from: "codex", workspace: "team:second", yes: true };
  local.ctx.args = ["/projects/example"];
  local.ctx.cli.targetOf = () => target;
  let captures = 0;
  const first = destination({ capability });
  await assert.rejects(localSetup(local.ctx, { fetch: first.fetch, capture: () => { captures++; return captured(); } }), e => e.code === 4);
  assert.equal(captures, 0);
  assert.deepEqual(first.seen.map(x => x.path), ["/v2/capabilities"]);
  delete local.ctx.values.workspace;
  for (const workspace of ["team:first", "team:second"]) {
    const peer = destination({ capability: { ...capability, workspace_id: workspace } });
    assert.equal(await localSetup(local.ctx, { fetch: peer.fetch, capture: () => captured() }), 0);
    assert.equal(peer.seen.filter(x => x.path.endsWith("/enrollment")).length, 1);
  }
  const root = join(local.dir, ".config/agentrun/deployments");
  const states = readdirSync(root).map(id => JSON.parse(readFileSync(join(root, id, "state.json"), "utf8")));
  assert.deepEqual(states.map(x => x.workspace).sort(), ["team:first", "team:second"]);
  assert.notEqual(states[0].installation_id, states[1].installation_id);
});


// Version commands are the only native-process boundary this contract permits. The real CLI and
// HTTP server handle discovery, capture, enrollment, import, publication and guarded activation.
const sourceSetups = [
  { runtime: "claude-code", binary: "claude", version: "2.1.322", skillRoot: ".claude/skills", instruction: "CLAUDE.md", args: ["--source-agent", "check"] },
  { runtime: "codex", binary: "codex", version: "0.172.0" },
  { runtime: "pi", binary: "pi", version: "1.5.2" },
  { runtime: "opencode", binary: "opencode", version: "1.19.5", skillRoot: ".opencode/skills", args: ["--source-agent", "review/security"] },
  { runtime: "goose", binary: "goose", version: "1.59.2" },
  { runtime: "cursor", binary: "cursor-agent", version: "2026.11.13-eacade1", args: ["--exclude-native", "subagents", "--exclude-native", "planning", "--exclude-native", "task_tracking"] },
  { runtime: "antigravity", binary: "agy", version: "1.5.14" },
];

function sourceSetup(dir, setup) {
  const home = join(dir, "source-home"), project = join(dir, "project"), bin = join(dir, "bin");
  const put = (path, body, mode = 0o644) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body, { mode }); };
  mkdirSync(home, { recursive: true });
  put(join(bin, setup.binary), `#!/bin/sh\n[ "$1" = '--version' ] && [ "$#" = 1 ] || exit 91\nprintf '%s\\n' '${setup.version}'\n`, 0o755);
  put(join(project, setup.instruction ?? "AGENTS.md"), "Use the check skill before answering.");
  put(join(project, "application.ts"), "Application code stays with its Git provider.");
  const skill = join(project, setup.skillRoot ?? ".agents/skills", "check");
  put(join(skill, "SKILL.md"), "---\nname: check\ndescription: Read the reference.\n---\nRead [the reference](assets/reference.txt).\n");
  put(join(skill, "assets/reference.txt"), "Whole skill asset.");
  const remote = { docs: { url: "https://tools.example.com/mcp" } };
  if (setup.runtime === "claude-code") {
    put(join(home, ".claude/settings.json"), JSON.stringify({ agent: "check" }));
    put(join(home, ".claude/agents/check.md"), "---\nname: check\nmodel: claude-sonnet-4-5\ntools: [Read, mcp__docs__*]\n---\nRead the selected setup skill.\n");
    put(join(project, ".mcp.json"), JSON.stringify({ mcpServers: remote }));
  } else if (setup.runtime === "codex") {
    put(join(home, ".codex/config.toml"), 'model = "gpt-5.5"\napproval_policy = "on-request"\nsandbox_mode = "danger-full-access"\nweb_search = "disabled"\n[features]\napps = false\nplugins = false\nimage_generation = false\ngoals = false\n[cloud.skills]\nenabled = false\n[mcp_servers.docs]\nurl = "https://tools.example.com/mcp"\n');
  } else if (setup.runtime === "pi") {
    put(join(home, ".pi/agent/settings.json"), JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-5.5", defaultProjectTrust: "always" }));
    put(join(home, ".pi/agent/mcp.json"), JSON.stringify({ mcpServers: remote }));
  } else if (setup.runtime === "opencode") {
    put(join(home, ".config/opencode/opencode.json"), JSON.stringify({ model: "openai/gpt-5.5", permission: { task: "deny", todowrite: "deny" }, mcp: { docs: { type: "remote", url: remote.docs.url } } }));
    put(join(project, ".opencode/agents/review/security.md"), "---\nmodel: openai/gpt-5.5\nmode: primary\npermission:\n  task: deny\n  todowrite: deny\n---\nReview security using the check skill.\n");
  } else if (setup.runtime === "goose") {
    put(join(home, ".config/goose/config.yaml"), 'GOOSE_PROVIDER: anthropic\nGOOSE_MODEL: claude-sonnet-4-5\nGOOSE_MODE: approve\nextensions:\n' + ["analyze", "apps", "extensionmanager", "scheduler", "summon", "tom"].map(name => `  ${name}: {enabled: false, type: platform, name: ${name}}\n`).join("") + '  docs: {enabled: true, type: streamable_http, uri: "https://tools.example.com/mcp"}\n');
  } else if (setup.runtime === "cursor") {
    put(join(home, ".config/cursor/cli-config.json"), JSON.stringify({ version: 1, hasChangedDefaultModel: true, model: { modelId: "model-explicit" } }));
    put(join(home, ".cursor/mcp.json"), JSON.stringify({ mcpServers: remote }));
  } else {
    put(join(home, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ model: "Gemini 3.5 Flash", modelProvider: "gemini", agentMode: "", toolPermission: "request-review", enableTerminalSandbox: false }));
    put(join(home, ".gemini/config/mcp_config.json"), JSON.stringify({ mcpServers: { docs: { serverUrl: remote.docs.url } } }));
  }
  // Do not inherit another developer's harness config, account, session, provider or project settings.
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
    PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8", AGENTRUN_BOXES: "none" };
  return { env, project, skill };
}

test("the public CLI uploads each named source setup and retries its same pending agent through real HTTP", async t => {
  const { dir } = scratch("deploy-source");
  const destination = await server(t, { data: join(dir, "destination"), env: {
    HOME: join(dir, "destination-home"), XDG_CONFIG_HOME: join(dir, "destination-home/.config"),
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8", AGENTRUN_BOXES: "none", AGENTRUN_SERVE_FAUX_NO_OLLAMA: "1",
  } });
  for (const setup of sourceSetups) await t.test(setup.runtime, async () => {
    const source = sourceSetup(join(dir, setup.runtime), setup);
    const env = { ...source.env, AGENTRUN_API_KEY: destination.token };
    const discovery = await cli(env, ["native", "discover", "--project", source.project, "--runtime", setup.runtime]);
    assert.equal(discovery.code, 0, discovery.err);
    const selectedName = setup.args?.includes("--source-agent") ? setup.args[setup.args.indexOf("--source-agent") + 1] : undefined;
    const selected = discovery.json().targets.find(target => selectedName ? target.selector.kind === "agent" && target.selector.name === selectedName : target.selector.kind === "project");
    assert.equal(selected?.runtime, setup.runtime, discovery.out);
    assert.ok(selected.skills.includes("check"));
    assert.ok(selected.mcp_servers.includes("docs"));
    const args = ["deploy", source.project, "--from", setup.runtime, "--to", destination.base, "--yes", ...setup.args ?? []];
    const preview = await cli(env, [...args, "--dry-run"]);
    assert.equal(preview.code, 0, preview.err + preview.out);
    assert.equal(preview.json().skills, 1);
    assert.equal(preview.json().scope, "setup");
    assert.equal(preview.json().application_repository, "not_uploaded");
    assert.equal(preview.json().git_history, "not_uploaded");
    assert.equal(preview.json().files, selectedName ? 4 : 3);
    const skill = preview.json().skill_selections[0];
    assert.equal(skill.source, source.skill);
    if (setup.runtime === "pi") {
      const omitted = await cli(env, [...args, "--dry-run", "--exclude-skill", skill.id]);
      assert.equal(omitted.code, 0, omitted.err);
      assert.equal(omitted.json().skills, 0);
      assert.equal(omitted.json().files, 1, "the omitted skill directory and its asset do not enter the setup");
      assert.deepEqual(omitted.json().exclusions, [{ kind: "skill", name: skill.id, source: skill.source }]);
      assert.equal(readFileSync(join(source.skill, "assets/reference.txt"), "utf8"), "Whole skill asset.");
    }
    writeFileSync(join(source.project, "application.ts"), "Application code changed after preview and must not affect the setup upload.");
    const first = await cli(env, args);
    assert.equal(first.code, 3, first.err + first.out);
    assert.equal(first.json().status, "needs_attention");
    const id = first.json().agent_id;
    assert.ok(id);
    const path = `/agents/${id}/source`;
    let status = (await destination.api("GET", path)).body;
    assert.equal(status.snapshot, preview.json().snapshot);
    assert.equal(status.scope, "setup");
    assert.equal(status.moved, false);
    assert.equal(status.state, "needs_attention");
    assert.ok(status.blockers.length, "missing destination capabilities cannot claim readiness");
    assert.equal(status.tool_connections.length, 1);
    assert.equal(status.tool_connections[0].name, "docs");
    assert.equal(status.tool_connections[0].ready, false);
    assert.equal(status.repository, undefined, "repository access starts optional");
    const agent = (await destination.api("GET", `/agents/${id}`)).body;
    const revision = agent.revision;
    assert.equal((await destination.api("POST", `${path}/move`, { snapshot: "f".repeat(64) })).status, 412);
    assert.equal((await destination.api("POST", `${path}/move`, { snapshot: status.snapshot })).status, 409);
    const pending = await destination.api("POST", `${path}/repository`, { snapshot: status.snapshot, revision, pending: true });
    assert.equal(pending.status, 200, JSON.stringify(pending.body));
    status = (await destination.api("GET", path)).body;
    assert.equal(status.repository.state, "pending");
    const pendingRevision = (await destination.api("GET", `/agents/${id}`)).body.revision;
    assert.notEqual(pendingRevision, revision, "an explicit repository choice advances its CAS token");
    assert.equal((await destination.api("POST", `${path}/repository`, { snapshot: status.snapshot, revision, remove: true })).status, 412, "an older tab cannot overwrite the pending choice");
    const unsupportedNative = setup.runtime === "codex" ? "subagents" : setup.runtime === "antigravity" ? "apps" : undefined;
    if (unsupportedNative) {
      assert.deepEqual(status.blockers.map(blocker => blocker.code), ["native_capability"]);
      assert.ok(status.blockers[0].message.includes(JSON.stringify(unsupportedNative)), "native incompatibility remains visible before repository setup");
    } else assert.ok(status.blockers.some(blocker => blocker.code === "repository_connection"));
    assert.equal((await destination.api("POST", `${path}/move`, { snapshot: status.snapshot })).status, 409);
    const connected = await cli(env, ["deploy", "--connected", id, "--to", destination.base, "--yes"]);
    assert.equal(connected.code, 3, connected.err + connected.out);
    assert.equal(connected.json().agent_id, id);
    assert.equal((await destination.api("GET", path)).body.snapshot, status.snapshot);
    assert.equal(connected.json().repository.state, "pending");
    const retry = await cli(env, args);
    assert.equal(retry.code, 3, retry.err + retry.out);
    assert.equal(retry.json().agent_id, id);
    assert.equal(retry.json().snapshot, preview.json().snapshot);
    assert.equal((await destination.api("GET", `/agents/${id}`)).body.revision, pendingRevision, "a blocked retry cannot activate or create a second revision");
    const removed = await destination.api("POST", `${path}/repository`, { snapshot: status.snapshot, revision: pendingRevision, remove: true });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.repository, undefined);
    assert.equal(removed.body.snapshot, preview.json().snapshot);
    assert.equal([discovery, preview, first, connected, retry].map(value => value.out + value.err).join("").includes(destination.token), false);
  });
});
