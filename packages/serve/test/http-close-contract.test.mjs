import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { attachUpgradeRoutes } from "../dist/routes/attach.js";
import { computerHttpRoutes } from "../dist/routes/computers.js";
import { mcpReadRoutes } from "../dist/routes/mcp-reads.js";
import { runTimelineRoute, streamOpens } from "../dist/routes/run-timeline.js";
import { serverReadRoutes } from "../dist/routes/server-reads.js";
import { templateCatalogRoutes } from "../dist/routes/template-catalog.js";
import { workspaceRoutes } from "../dist/routes/workspace.js";

// Close the two ends independently. On a real connection both can close
// together and a listener on the wrong end would still cancel the work.
function exchange() {
  const req = new EventEmitter();
  const res = new EventEmitter();
  const writes = [];
  res.writeHead = (status, headers) => writes.push([status, headers]);
  res.end = (body) => writes.push(body);
  function listening(target) {
    assert.equal(req.listenerCount("close"), Number(target === req), "request close");
    assert.equal(res.listenerCount("close"), Number(target === res), "response close");
  }
  function close(target, signal) {
    listening(target);
    const other = target === req ? res : req;
    other.emit("close");
    if (signal) assert.equal(signal.aborted, false);
    target.emit("close");
    if (signal) assert.equal(signal.aborted, true);
    listening();
    assert.equal(target.emit("close"), false);
  }
  function answered() {
    assert.deepEqual(writes, [
      [200, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" }],
      '{"ok":true}',
    ]);
  }
  return { req, res, listening, close, answered };
}

test("each provider check follows its own request until it closes", async () => {
  const release = Promise.withResolvers();
  const signals = [];
  const provider = {
    async test(id, signal) {
      signals.push(signal);
      await release.promise;
      return { ok: true };
    },
  };
  const { settings } = computerHttpRoutes({ computersOf: () => provider });
  const a = exchange();
  const b = exchange();
  const pending = [a, b].map(({ req, res }) => settings(req, res, "testComputer", "local"));
  try {
    assert.equal(signals.length, 2);
    assert.notEqual(signals[0], signals[1]);
    a.close(a.req, signals[0]);
    b.close(b.req, signals[1]);
  } finally {
    release.resolve();
    await Promise.all(pending);
  }
  a.answered();
  b.answered();
});

test("computer and workspace saves start watching the request only after parsing", async () => {
  for (const kind of ["computer", "workspace"]) {
    const write = ({ req, res, listening }, bodyOf) => {
      const save = async () => {
        listening(req);
        return { ok: true };
      };
      const deps = { bodyOf, boxesAgain: async () => {} };
      if (kind === "computer") {
        const computersOf = () => ({ saveKeys: save });
        return computerHttpRoutes({ ...deps, computersOf }).settings(req, res, "saveComputerKeys", "local");
      }
      return workspaceRoutes({ ...deps, archil: { save } }).settings(req, res, "putWorkspaceArchil");
    };
    const bad = exchange();
    const failure = new Error("unreadable body");
    await assert.rejects(write(bad, async () => { throw failure; }), failure);
    bad.listening();

    const good = exchange();
    const body = Promise.withResolvers();
    const saving = write(good, () => body.promise);
    good.listening();
    body.resolve({});
    await saving;
    good.close(good.req);
    good.answered();
  }
});

test("agent disk watches the request after lookup, workspace disk before listing agents", async () => {
  const agent = exchange();
  const disk = exchange();
  const lookup = Promise.withResolvers();
  let removing, ensuring;
  const archil = {
    async removeAgentDisk(_agent, signal) {
      removing = signal;
      return { ok: true };
    },
    async ensureWorkspaceDisk(_name, _ids, signal) {
      ensuring = signal;
      return { ok: true };
    },
  };
  const routes = workspaceRoutes({
    archil,
    needAgent: () => lookup.promise,
    listAgents: async () => {
      disk.listening(disk.req);
      return [];
    },
  });
  const read = routes.agentDisk(agent.req, agent.res, "deleteAgentArchil", "one");
  agent.listening();
  lookup.resolve({ agent: { externalRef: null } });
  await read;
  await routes.workspaceDisk(disk.req, disk.res, "ensureWorkspaceDisk");
  assert.ok(removing instanceof AbortSignal && ensuring instanceof AbortSignal);
  agent.close(agent.req, removing);
  disk.close(disk.req, ensuring);
  agent.answered();
  disk.answered();
});

test("deleting the workspace's disk counts its agents in one read, archived ones too: one unarchived meanwhile is not missed", async () => {
  const { req, res } = exchange();
  const reads = [];
  let archived = true, counted;
  const routes = workspaceRoutes({
    archil: {
      async deleteWorkspaceDisk(_name, agents) {
        counted = await agents(true);
        return { ok: true };
      },
    },
    store: { agents: { workspace: async () => null } },
    // The agent changes sides after each read.
    listAgents: async (options) => {
      reads.push(options.archived);
      const seen = options.archived === "any" || options.archived === archived;
      archived = !archived;
      return seen ? [{ agent: { id: "agent-a" } }] : [];
    },
  });
  await routes.workspaceDisk(req, res, "deleteWorkspaceDisk");
  assert.deepEqual([reads, counted], [["any"], ["agent-a"]]);
});

test("both Composio listings watch the response before parsing and also stop at shutdown", async () => {
  for (const name of ["listComposioTools", "listComposioToolkits"]) {
    const { req, res, listening, close } = exchange();
    const stopping = new AbortController();
    const body = Promise.withResolvers();
    const signals = [];
    const control = () => ({
      async fetch(_url, { signal }) {
        signals.push(signal);
        return Response.json({ items: [] });
      },
    });
    const routes = mcpReadRoutes({ stopping, control, bodyOf: () => body.promise });
    const listing = routes[name](req, res);
    listening(res);
    body.resolve({ api_key: "fixture", ...(name === "listComposioTools" ? { toolkit: "github" } : {}) });
    await listing;
    assert.ok(signals.length > 0);
    assert.ok(signals.every((signal) => !signal.aborted));
    stopping.abort();
    assert.ok(signals.every((signal) => signal.aborted));
    close(res);
  }
});

test("fal watches the request for listing and the response for a parsed quote", async () => {
  const list = exchange();
  const quote = exchange();
  const body = Promise.withResolvers();
  const routes = serverReadRoutes({ byHost: () => true, bodyOf: () => body.promise });
  // Stop before making a catalog call, independent of the process's fal settings.
  const stopped = new Error("stop at query");
  await assert.rejects(routes.listFalModels(list.req, list.res, {
    get searchParams() {
      list.listening(list.req);
      throw stopped;
    },
  }), stopped);
  list.close(list.req);

  const pending = routes.quote(quote.req, quote.res);
  quote.listening();
  body.resolve({});
  await assert.rejects(pending, { code: "bad_request" });
  quote.close(quote.res);
});

test("template imports watch their own response only after the upload succeeds", { timeout: 10_000 }, async () => {
  const refused = exchange();
  const invalid = new Error("bad upload");
  const bad = templateCatalogRoutes({ uploadBody: async () => { throw invalid; } });
  await assert.rejects(bad.importRoute(refused.req, refused.res), invalid);
  refused.listening();

  const uploaded = Promise.withResolvers();
  const importing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const stopped = new Error("import stopped");
  const signals = new Map();
  const { importRoute } = templateCatalogRoutes({
    uploadBody: (req) => uploaded.promise.then(() => ({ id: req.id })),
    async importPackage(body, signal) {
      signals.set(body.id, signal);
      if (signals.size === 2) importing.resolve();
      await release.promise;
      throw stopped;
    },
  });
  const a = exchange(), b = exchange();
  a.req.id = "first";
  b.req.id = "second";
  const pending = [a, b].map(({ req, res }) => assert.rejects(importRoute(req, res), stopped));
  try {
    a.listening();
    b.listening();
    uploaded.resolve();
    await importing.promise;
    const first = signals.get("first"), second = signals.get("second");
    assert.notEqual(first, second);
    a.close(a.res, first);
    assert.equal(second.aborted, false);
    b.close(b.res, second);
  } finally {
    uploaded.resolve();
    release.resolve();
    await Promise.all(pending);
  }
});

test("pane waits watch socket close then end before lookup and also stop at shutdown", { timeout: 10_000 }, async () => {
  const stopping = new AbortController();
  const sockets = [new EventEmitter(), new EventEmitter(), new EventEmitter()];
  const waits = [];
  const atLookup = [];
  const { paneUpgrade } = attachUpgradeRoutes({
    stopping, bearer: () => true, serverToken: () => true, workspaceRequired: () => false,
    panes: () => true, harnessOff: async () => undefined, callerRefused: () => false, othersComputer: async () => false, member: () => false, messageGate: async () => undefined, standsStill: async () => undefined,
    pane(_id, _cli, signal) {
      atLookup.push(sockets[waits.length].eventNames());
      waits.push(signal);
      return Promise.resolve(undefined);
    },
  });
  const path = "/v2/runs/desk/attach/codex";
  const refused = new EventEmitter();
  paneUpgrade({ headers: {} }, refused, Buffer.alloc(0), path, [path, "", "codex"], (status) => {
    assert.equal(status, "404 Not Found");
  });
  assert.deepEqual(refused.eventNames(), []);
  const answers = sockets.map((socket) => {
    const req = Object.assign(new EventEmitter(), { headers: {} });
    const denied = Promise.withResolvers();
    paneUpgrade(req, socket, Buffer.alloc(0), path, [path, "desk", "codex"], denied.resolve);
    req.emit("close");
    return denied.promise;
  });
  // Past the route's checks, the harnesses offered among them (an await), to the lookup.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(atLookup, sockets.map(() => ["close", "end"]));
  assert.deepEqual(waits.map((s) => s.aborted), [false, false, false]);
  sockets[0].emit("close");
  assert.equal(sockets[0].listenerCount("close"), 0);
  assert.deepEqual(waits.map((s) => s.aborted), [true, false, false]);
  sockets[1].emit("end");
  assert.equal(sockets[1].listenerCount("end"), 0);
  assert.deepEqual(waits.map((s) => s.aborted), [true, true, false]);
  stopping.abort();
  assert.equal(waits[2].aborted, true);
  assert.deepEqual(await Promise.all(answers), sockets.map(() => "404 Not Found"));
});

test("timeline close during the pending mark ends once without rendering a page", async (t) => {
  const beat = t.mock.method(globalThis, "setInterval", () => Symbol("heartbeat"));
  const clear = t.mock.method(globalThis, "clearInterval", () => {});
  const { ms } = streamOpens;
  t.after(() => { streamOpens.ms = ms; });
  // Closed at once, while its first page is awaited, and once the stream has opened before that page (streamOpens).
  for (const when of ["at once", "waiting", "opened"]) {
    const { req, res, listening } = exchange();
    req.headers = { accept: "text/event-stream" };
    const mark = Promise.withResolvers();
    const trace = [];
    const store = {
      where: "test-timeline",
      runs: { timelineActivity() { trace.push("mark"); return mark.promise; } },
    };
    const timeline = runTimelineRoute({ store, runView: () => assert.fail("rendered after close") });
    res.writeHead = (status, headers) => trace.push([status, Object.entries(headers)]);
    res.write = (text) => trace.push(text);
    res.end = () => trace.push("end");
    if (when === "at once") {
      const once = res.once;
      res.once = function (name, callback) {
        once.call(this, name, callback);
        this.emit("close");
        return this;
      };
    }
    const beats = beat.mock.callCount();
    streamOpens.ms = when === "opened" ? 0 : ms;
    const opened = when !== "opened" ? [] : [[200, [
      ["content-type", "text/event-stream"], ["cache-control", "no-cache, no-transform"],
      ["connection", "keep-alive"], ["x-content-type-options", "nosniff"],
    ]], ": keepalive\n\n"];
    const pending = timeline(req, res, new URL("http://localhost/timeline"), "desk", false);
    try {
      listening(when === "at once" ? undefined : res);
      if (when === "opened") while (trace.length < 3) await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(trace, ["mark", ...opened]);
      if (when !== "at once") res.emit("close");
      listening();
    } finally {
      mark.resolve();
      await pending;
    }
    assert.deepEqual(trace, ["mark", ...opened, "end"]);
    assert.equal(beat.mock.callCount() - beats, when === "opened" ? 1 : 0);
    if (when === "opened") assert.equal(clear.mock.calls.filter((call) => call.arguments[0] === beat.mock.calls.at(-1).result).length, 1);
  }
});
