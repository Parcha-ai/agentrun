import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { computerHttpRoutes } from "../dist/routes/computers.js";
import { mcpReadRoutes } from "../dist/routes/mcp-reads.js";
import { serverReadRoutes } from "../dist/routes/server-reads.js";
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
