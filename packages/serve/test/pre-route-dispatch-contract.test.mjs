// The pre-route table describes paths. These cases check the boundary of
// each pattern and which handler the HTTP listener actually reaches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { preRouteOf } from "../dist/pre-routes.js";
import { builtConsole, call, serve } from "./support.mjs";

test("a rest may be empty or nested but its leading slash is required", () => {
  for (const [prefix, handler] of [
    ["/r/", "share"],
    ["/v2/auth/", "owner"],
    ["/skills/agentrun-create/", "skill"],
    ["/assets/", "page"],
    ["/share/", "page"],
    ["/v2/runs/run/computer/live/", "live"],
    ["/v2/runs/run/browser/live/", "live"],
  ]) {
    assert.equal(preRouteOf(prefix.slice(0, -1)), undefined, prefix);
    for (const suffix of ["", "one", "one/two"]) {
      assert.equal(preRouteOf(prefix + suffix), handler, prefix + suffix);
    }
  }
  // The control root also has its own exact entry.
  for (const suffix of ["", "/", "/connectors/capabilities"]) {
    assert.equal(preRouteOf("/api/v2/control" + suffix), "observations");
  }
  assert.equal(preRouteOf("/api/v2/controller"), undefined);
});

test("a file or run id occupies exactly one raw segment", () => {
  for (const [prefix, suffix, handler] of [
    ["/v2/files/", "/content", "fileContent"],
    ["/v2/runs/", "/computer/live/", "live"],
    ["/v2/runs/", "/browser/live/index.html", "live"],
  ]) {
    for (const id of ["one", "two%2Fparts"]) {
      const path = prefix + id + suffix;
      assert.equal(preRouteOf(path), handler, path);
      assert.equal(preRouteOf(path), handler, "a second match on the same path");
    }
    for (const id of ["", "two/parts"]) {
      assert.equal(preRouteOf(prefix + id + suffix), undefined);
    }
  }
  assert.equal(preRouteOf("/v2/files/one/content/"), undefined);
  assert.equal(preRouteOf("/v2/runs/one/terminal/live/"), undefined);
});

test("fixed addresses match the entire path with literal punctuation and case", () => {
  for (const [path, handler] of [
    ["/v2/setup", "owner"],
    ["/v2/setup/code", "owner"],
    ["/v2/setup/import", "owner"],
    ["/v2/mcp", "mcp"],
    ["/llms.txt", "llms"],
    ["/skills/agentrun-serve/SKILL.md", "skill"],
    ["/artifact-frame.html", "page"],
  ]) {
    assert.equal(preRouteOf(path), handler, path);
    for (const miss of ["/extra" + path, path + "/", path.toUpperCase()]) {
      assert.equal(preRouteOf(miss), undefined, miss);
    }
  }
  for (const miss of ["/llmsXtxt", "/artifact-frame-html", "/skills/agentrun-serve/SKILLxmd"]) {
    assert.equal(preRouteOf(miss), undefined, miss);
  }
});

function request(server, path, method = "GET", headers = {}, body) {
  return call(server.port, {
    method, path, body,
    headers: { host: "127.0.0.1:7340", "x-request-id": "pre-route", ...headers },
  });
}

// Compare only headers that distinguish the handoff. Published files can
// change independently of routing, including their size and validators.
function ordered(reply, expected) {
  const actual = Object.entries(reply.headers).filter(([name]) => Object.hasOwn(expected, name));
  assert.deepEqual(actual, Object.entries(expected));
}

function refusal(reply, status, code, marker) {
  assert.equal(reply.status, status);
  assert.equal(reply.json.error.code, code);
  assert.match(reply.json.error.message, marker);
}

test("public instructions keep their own method decisions on paths with a query", async (t) => {
  const server = await serve(t, { runner: false });
  for (const [file, type, marker] of [
    ["/llms.txt", "text/plain", /llms\.txt/],
    ["/skills/agentrun-serve/SKILL.md", "text/plain", /skill/],
    ["/skills/agentrun-create/manifest.json", "application/json", /skill/],
  ]) {
    const path = file + "?from=console";
    for (const method of ["GET", "HEAD"]) {
      const reply = await request(server, path, method);
      assert.equal(reply.status, 200, path);
      ordered(reply, {
        "content-type": type + "; charset=utf-8",
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
      });
      if (method === "HEAD") assert.equal(reply.text, "");
    }
    const post = await request(server, path, "POST");
    refusal(post, 405, "method_not_allowed", marker);
    assert.equal(post.headers.allow, "GET, HEAD");
  }
  for (const path of ["/llms.txt/", "/llmsXtxt", "/skills/agentrun-create"]) {
    refusal(await request(server, path), 404, "not_found", /under \/v2/);
  }
});

test("the console sees the original query while a nearby path reaches the ordinary miss", async (t) => {
  const server = await serve(t, { runner: false, console: await builtConsole(t) });
  const page = await request(server, "/");
  assert.equal(page.status, 200);
  ordered(page, {
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "content-type": "text/html; charset=utf-8",
  });
  for (const path of ["/console", "/console/"]) {
    const redirect = await request(server, path + "?view=short");
    assert.equal(redirect.status, 303);
    assert.equal(redirect.headers.location, "/?view=short");
  }
  refusal(await request(server, "/console/more"), 404, "not_found", /under \/v2/);
});

test("the owner receives session requests only when accounts are on", async (t) => {
  for (const accounts of [false, true]) {
    const server = await serve(t, { runner: false, accounts, openSetup: accounts });
    const session = await request(server, "/v2/auth/session");
    assert.equal(session.status, 200);
    assert.equal(session.json.accounts, accounts);
    const setup = await request(server, "/v2/setup");
    if (accounts) {
      assert.equal(setup.status, 405);
      assert.equal(setup.headers.allow, "POST");
    } else {
      refusal(setup, 404, "not_found", /no route/);
    }
  }
});

test("MCP, connector control and the two fallback paths give distinct answers", async (t) => {
  const server = await serve(t, { runner: false });
  const headers = { authorization: "Bearer " + server.token };
  const mcp = await request(server, "/v2/mcp", "GET", headers);
  assert.equal(mcp.status, 405);
  assert.equal(mcp.json.jsonrpc, "2.0");
  assert.equal(mcp.headers.allow, "POST");
  refusal(await request(server, "/v2/mcp/"), 404, "not_found", /no route/);

  const control = await request(server, "/api/v2/control/identity", "GET", headers);
  assert.equal(control.status, 200);
  assert.ok(Array.isArray(control.json.workspace_ids));
  refusal(await request(server, "/api/v2/controller/identity"), 404, "not_found", /under \/v2/);
});

test("file content and both live families select their own method handler", async (t) => {
  const server = await serve(t, { runner: false });
  for (const [path, marker] of [
    ["/v2/files/item/content", /\/v2\/files\/item\/content/],
    ["/v2/runs/run/computer/live/", /a run's live view/],
    ["/v2/runs/run/browser/live/view", /a run's live view/],
  ]) {
    const post = await request(server, path, "POST");
    refusal(post, 405, "method_not_allowed", marker);
    assert.equal(post.headers.allow, "GET, HEAD", path);
  }
  for (const miss of ["/v2/files/item/content/", "/v2/runs/run/computer/live", "/v2/runs/run/browser/live"]) {
    refusal(await request(server, miss, "POST"), 404, "not_found", /no route/);
  }
});

test("the share host takes precedence over regular pre-routes and the API", async (t) => {
  const server = await serve(t, { runner: false, shareHost: true, publicUrl: "https://share.example" });
  const live = await request(server, "/r/v2/health");
  assert.equal(live.status, 200);
  assert.equal(live.json.share_host, true);
  for (const path of ["/console", "/llms.txt", "/v2/mcp", "/v2/health"]) {
    refusal(await request(server, path), 404, "not_found", /share host/);
  }
});

test("the API-only listener filters ordinary pre-routes but hands scoped content to the file reader", async (t) => {
  const server = await serve(t, { runner: false, apiOnly: true });
  for (const path of ["/console", "/llms.txt", "/v2/mcp", "/api/v2/control/identity"]) {
    refusal(await request(server, path), 404, "not_found", /API only/);
  }

  const headers = { authorization: "Bearer " + server.token, "agentrun-workspace": "fixture" };
  const text = "fixture · scoped\n";
  const upload = await request(server, "/v2/files?path=fixture.txt", "POST", {
    ...headers, "content-type": "application/octet-stream",
  }, text);
  assert.equal(upload.status, 201);
  const path = "/v2/files/" + upload.json.file.file_id + "/content";
  for (const method of ["GET", "HEAD"]) {
    const reply = await request(server, path, method, headers);
    assert.equal(reply.status, 200);
    ordered(reply, {
      "agentrun-workspace": "fixture",
      "content-type": "application/octet-stream",
      "content-length": String(Buffer.byteLength(text)),
    });
    assert.equal(reply.text, method === "GET" ? text : "");
  }
});
