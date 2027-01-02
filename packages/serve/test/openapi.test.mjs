// GET /v2/openapi.json: the agentrun.v2/0 contract as vendored, with this server's marks. It holds every route the
// server serves and nothing it does not, the contract's operations unchanged, and its references whole.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { request as httpRequest } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { decisionRows } from "../dist/decision-rows.js";
import { agentHomeFolder } from "../dist/workspace/index.js";
import { ROUTES } from "../dist/server.js";
import { CONSOLE_MOVED, PRE_ROUTES, preRouteOf, UNPUBLISHED } from "../dist/pre-routes.js";
import { MCP_PATH } from "../dist/mcp.js";
import { AUDIENCE, AUDIENCES, BROWSER_ONLY } from "../dist/audience.js";
import { API_ONLY_ROUTES } from "../dist/api-only.js";
import { DEFINITION_FIELDS } from "../dist/validate.js";
import { NEVER_SHED } from "../dist/load-shed.js";
import { AGENT_FIELDS_SENT, CAPABILITIES_SENT, DEFINITION_INPUT_OPTIONAL, DEFINITION_OPTIONAL, MCP_PREVIEW_SCOPE, NOT_SERVED, REQUEST_EXAMPLES, RUN_FIELDS_SENT, SIGN_IN_FIELDS_SENT, UNSUPPORTED } from "../dist/openapi.js";
import { schemaProblems } from "./schema-support.mjs";
import { capabilities } from "../dist/index.js";
import { ended, fedBack, LEARN, learner, made, started, unreadable } from "./learn-support.mjs";
import { agent, FAUX, flowAgent, follow, serve } from "./support.mjs";
import { fakeClock, schedule } from "./trigger-support.mjs";

const VENDORED = JSON.parse(await readFile(new URL("../src/openapi/agentrun-v2.openapi.json", import.meta.url), "utf8"));
const METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"];
const operations = (doc) => Object.entries(doc.paths).flatMap(([path, item]) => METHODS.filter((m) => item[m]).map((method) => ({ path, method, op: item[method], item })));
/** A path of the document with each parameter filled, as a client would send it. */
const sample = (path) => path.replace(/\{(\w+)\}/g, (_, name) => (name === "path" ? "notes/a.txt" : `x-${name}`));

async function served(t) {
  const { baseUrl } = await serve(t);
  const res = await fetch(`${baseUrl}/openapi.json`);
  assert.equal(res.status, 200, "no credential needed");
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  return { baseUrl, doc: await res.json() };
}

test("GET /v2/openapi.json without a credential: the contract it vendors, named in info, and capabilities link it", async (t) => {
  const { baseUrl, doc } = await served(t);
  assert.equal(doc.info.version, "agentrun.v2/0");
  assert.deepEqual(doc.info["x-agentrun-source"], VENDORED.info["x-agentrun-source"]);
  assert.equal(doc.info["x-agentrun-source"].contract, "agentrun.v2/0");
  assert.match(doc.info["x-agentrun-source"].sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(doc.info["x-agentrun-source"]).sort(), ["contract", "converted", "file", "sha256"], "the source names the contract and its hash, nothing else");
  const caps = await (await fetch(`${baseUrl}/capabilities`)).json();
  assert.equal(caps.links.openapi, "/v2/openapi.json");
  assert.equal(caps.contract, doc.info.version, "the contract capabilities name is the document's");
  assert.deepEqual(doc.servers, [{ url: "/v2", description: "This server." }], "a client generated from it calls this server");
  assert.deepEqual(doc.info["x-agentrun-serve"].contract_servers, VENDORED.servers);
});

test("approving a note is the owner's password session alone, from the console with a JSON body: the operation names a cookie scheme and no token, and declares its empty JSON body, so a client generated from the document sends what the route takes", async (t) => {
  const { baseUrl, doc } = await served(t);
  const op = doc.paths["/agents/{agent_id}/learning/files/{file}/approve"].post;
  assert.deepEqual(op.security, [{ ownerSession: [] }], "never the document's bearer: the route answers 403 to every token");
  const scheme = doc.components.securitySchemes.ownerSession;
  assert.deepEqual([scheme.type, scheme.in], ["apiKey", "cookie"]);
  assert.equal(scheme.name, `agentrun-${new URL(baseUrl).port}-session`, "the cookie the owner's sign-in sets on this server (page.ts ownerCookieName)");
  assert.match(scheme.description, /password/);
  assert.equal(op.requestBody?.required, true);
  assert.deepEqual(op.requestBody.content["application/json"].schema, { type: "object", additionalProperties: false, maxProperties: 0 });
  assert.deepEqual(doc.components.securitySchemes.bearer, VENDORED.components.securitySchemes.bearer, "the contract's scheme is as vendored");
});

/** GET /v2/openapi.json from the server at `baseUrl` with these headers (a Host fetch would not send): the document. */
const openapiWith = (baseUrl, headers) =>
  new Promise((resolve, reject) => {
    const req = httpRequest(`${baseUrl}/openapi.json`, { headers }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (chunk) => (body += chunk)).on("end", () => (res.statusCode === 200 ? resolve(JSON.parse(body)) : reject(new Error(`${res.statusCode} ${body}`))));
    });
    req.on("error", reject).end();
  });

// The console names the owner's cookie for the port the browser opened, not the socket's (a container listening on 7340,
// published at 7350), and `__Host-agentrun-session` over https: the document names the one this request's console sets, so
// a client generated from it sends the cookie the browser holds.
test("the served document names the owner's cookie as the console sets it for this request: the Host's port, or __Host- over https", async (t) => {
  const { baseUrl } = await serve(t);
  const nameOf = (doc) => doc.components.securitySchemes.ownerSession.name;
  assert.equal(nameOf(await openapiWith(baseUrl, { host: "127.0.0.1:7350" })), "agentrun-7350-session", "published at 7350");
  assert.equal(nameOf(await openapiWith(baseUrl, { host: "localhost" })), `agentrun-${new URL(baseUrl).port}-session`, "a Host with no port keeps the socket's");
  assert.equal(nameOf(await openapiWith(baseUrl, { "x-forwarded-proto": "https" })), "__Host-agentrun-session", "behind an https proxy");
});

test("every route the server serves is in the document, and every operation in it is a route here: served, or marked unsupported with why; the contract's operations this server does not serve are left out, each a route that answers 501 with its reason", async (t) => {
  const { doc } = await served(t);
  const ops = operations(doc);
  for (const name of NOT_SERVED) {
    const route = ROUTES.find((r) => r.name === name);
    assert.ok(route?.capability && UNSUPPORTED[route.capability], `${name} is a route answered 501 with its reason`);
  }
  for (const route of ROUTES.filter((r) => !NOT_SERVED.includes(r.name))) {
    const found = ops.filter(({ op, method }) => op.operationId === route.name && method === route.method.toLowerCase());
    assert.equal(found.length, 1, `${route.method} ${route.name} is one operation of the document`);
    assert.match(sample(found[0].path), route.pattern, `${route.name}: the document's path ${found[0].path} is the route's`);
  }
  for (const { path, method, op } of ops) {
    // A server-wide pushed source's own hook (receiveHook_<source>) is the one hook route's, at its source's path.
    const name = /^receiveHook_[a-z][a-z0-9-]*$/.test(op.operationId) ? "receiveHook" : op.operationId;
    const route = ROUTES.find((r) => r.name === name && r.method.toLowerCase() === method);
    assert.ok(route, `${method.toUpperCase()} ${path} (${op.operationId}) is a route of this server`);
    if (route.capability) assert.deepEqual(Object.keys(op["x-agentrun-serve-unsupported"] ?? {}).sort(), ["capability", "reason"], `${op.operationId} is marked unsupported`);
    else assert.equal(op["x-agentrun-serve-unsupported"], undefined, `${op.operationId} is served`);
    if (route.capability) assert.equal(op["x-agentrun-serve-unsupported"].capability, route.capability);
  }
  assert.equal(ops.filter(({ op }) => op["x-agentrun-serve-unsupported"]).length, 1, "the one this server answers 501: quotes");
  assert.deepEqual(doc.info["x-agentrun-serve"].unsupported, ["POST /quotes"]);
  assert.deepEqual(doc.info["x-agentrun-serve"].not_served, ["GET /agents/{agent_id}/home", "PUT /agents/{agent_id}/home", "POST /runs/{run_id}/kill"]);
  // The info's description says how they answer: 501 unsupported_here naming the capability, as the routes do.
  const said = doc.info["x-agentrun-serve"].description;
  assert.match(said, /not_served are left out of this document, and answer 501 unsupported_here naming their capability/);
  assert.doesNotMatch(said, /404/, "no operation of this document is said to answer 404 for being unserved");
  for (const id of ["exportHome", "importHome", "killRun"]) assert.ok(!ops.some(({ op }) => op.operationId === id), `${id} is not in the document`);
});

// The addresses the listener answers before its route table (pre-routes.ts): each path an operation of the document, or
// unpublished with its reason, never both; the table takes each of its own paths, and no other operation's but the two
// that are both (the MCP endpoint, and the owner's session read under the owner's sign-in routes).
test("every address answered before the route table is an operation of the served document, or in UNPUBLISHED with why; the table takes its own paths and no other operation's", async (t) => {
  const { doc } = await served(t);
  const shape = (path) => path.replace(/\{[^}]+\}/g, "{}");
  const documented = new Set(Object.keys(doc.paths).map((path) => shape(`/v2${path}`)));
  const paths = PRE_ROUTES.flatMap(({ name, paths }) => paths.map((path) => ({ name, path })));
  assert.equal(new Set(paths.map(({ path }) => path)).size, paths.length, "each path is one pre-route's");
  for (const { name, path } of paths) {
    const inDocument = documented.has(shape(path));
    const reason = UNPUBLISHED[path];
    assert.ok(inDocument !== (reason !== undefined), `${name} ${path}: ${inDocument ? "in the document and in UNPUBLISHED" : "neither in the document nor in UNPUBLISHED"}`);
    if (reason !== undefined) assert.ok(reason.length > 20, `${path}: UNPUBLISHED says why`);
    const example = path.replace(/\{\.\.\.[^}]+\}/g, "a/b").replace(/\{[^}]+\}/g, "x-1");
    assert.equal(preRouteOf(example), name, `${example} goes to ${name}`);
  }
  for (const path of Object.keys(UNPUBLISHED)) assert.ok(paths.some((entry) => entry.path === path), `UNPUBLISHED ${path} is a pre-route's path`);
  assert.ok(paths.some(({ name, path }) => name === "mcp" && path === MCP_PATH), "the MCP endpoint's path");
  for (const path of CONSOLE_MOVED) assert.equal(preRouteOf(path), "page", `${path} is the console's`);
  const taken = Object.keys(doc.paths).flatMap((path) => {
    const pre = preRouteOf(`/v2${sample(path)}`);
    return pre === undefined ? [] : [`${path} ${pre}`];
  });
  assert.deepEqual(taken.sort(), ["/auth/session owner", "/mcp mcp"], "no other operation is answered before the route table");
});

test("the contract's operations are as vendored; this server's own are added and marked x-agentrun-serve", async (t) => {
  const { doc } = await served(t);
  const vendored = new Map(operations(VENDORED).map(({ path, method, op }) => [`${method} ${path}`, op]));
  assert.ok(vendored.has("put /agents/{agent_id}/definition") && doc.paths["/agents/{agent_id}/definition"].put["x-agentrun-serve-changed"], "PUT definition is a changed operation, its bodies checked below");
  const own = [];
  const gone = [];
  for (let { path, method, op } of operations(doc)) {
    const original = vendored.get(`${method} ${path}`);
    // purge/1: every route of a run or an agent answers 410 purged (its DELETE aside), and so does each that writes to an
    // agent its body names (a trigger made for it or moved to it, a template applied onto it); without it, the operation
    // is what its other marks say.
    const ofRunOrAgent = (/^\/(runs\/\{run_id\}|agents\/\{agent_id\})(\/|$)/.test(path) && !["deleteRun", "deleteAgent"].includes(op.operationId)) || ["createTrigger", "updateTrigger", "applyTemplate"].includes(op.operationId);
    assert.equal(op.responses?.["410"]?.$ref, ofRunOrAgent ? "#/components/responses/Gone" : original?.responses?.["410"]?.$ref, `${method.toUpperCase()} ${path}: 410 purged where a run or agent is named`);
    if (ofRunOrAgent) {
      gone.push(`${method.toUpperCase()} ${path}`);
      op = structuredClone(op);
      delete op.responses["410"];
      if (original && op["x-agentrun-serve-changed"].responses === "purge/1") {
        assert.ok(doc.info["x-agentrun-serve"].changed.includes(`${method.toUpperCase()} ${path}`), `${op.operationId} is listed as changed`);
        delete op["x-agentrun-serve-changed"].responses;
        if (!Object.keys(op["x-agentrun-serve-changed"]).length) delete op["x-agentrun-serve-changed"];
      }
    }
    // shed/2: every read but those answered before the credential check (NEVER_SHED) may be 503 unavailable while the
    // server is behind or full, and 429 rate_limited while its caller has as many reads in flight as its lane takes;
    // without them, the operation is what its other marks say.
    if (method === "get" && !NEVER_SHED.has(op.operationId)) {
      assert.ok(op.responses?.["503"], `GET ${path}: 503 where a read may be shed`);
      assert.ok(op.responses?.["429"], `GET ${path}: 429 where a caller's read may be shed`);
      if (!original?.responses?.["503"] && op["x-agentrun-serve"] === undefined) assert.equal(op.responses["503"].$ref, "#/components/responses/Unavailable");
      if (!original?.responses?.["429"] && op["x-agentrun-serve"] === undefined) assert.equal(op.responses["429"].$ref, "#/components/responses/RateLimited");
      // A file's read had its 503 before (filecut/1, its cut's deadline), checked with it below.
      if (original && !original.responses?.["429"]) {
        op = structuredClone(op);
        delete op.responses["429"];
      }
      if (original && !original.responses?.["503"] && op.operationId !== "readRunFile") {
        op = structuredClone(op);
        delete op.responses["503"];
      }
      if (original && (!original.responses?.["429"] || (!original.responses?.["503"] && op.operationId !== "readRunFile"))) {
        if (op["x-agentrun-serve-changed"]?.responses === "shed/2") {
          assert.ok(doc.info["x-agentrun-serve"].changed.includes(`GET ${path}`), `${op.operationId} is listed as changed`);
          delete op["x-agentrun-serve-changed"].responses;
          if (!Object.keys(op["x-agentrun-serve-changed"]).length) delete op["x-agentrun-serve-changed"];
        }
      }
    } else if (method === "get" && original) {
      assert.equal(op.responses?.["503"]?.$ref, original?.responses?.["503"]?.$ref, `GET ${path}: never shed, its 503 as vendored`);
    }
    if (!original) {
      assert.ok(op["x-agentrun-serve"] === true || /^[a-z]+\/\d+$/.test(op["x-agentrun-serve"]), `${method.toUpperCase()} ${path} is this server's own, and marked`);
      own.push(`${method.toUpperCase()} ${path}`);
      continue;
    }
    // x-agentrun-audience and x-agentrun-browser-only are server marks, as x-agentrun-serve-unsupported is (checked below).
    let { "x-agentrun-serve-unsupported": _, "x-agentrun-serve-changed": changes, "x-agentrun-audience": _audience, "x-agentrun-browser-only": _browser, ...rest } = op;
    assert.equal(op["x-agentrun-serve"], undefined);
    // examples/1: the JSON body's working examples (REQUEST_EXAMPLES), added and listed; without them, the operation is
    // what its other marks say.
    if (changes?.requestBody === "examples/1") {
      assert.ok(doc.info["x-agentrun-serve"].changed.includes(`${method.toUpperCase()} ${path}`), `${op.operationId} is listed as changed`);
      assert.deepEqual(rest.requestBody.content["application/json"].examples, REQUEST_EXAMPLES[op.operationId]);
      assert.equal(original.requestBody.content["application/json"].examples, undefined);
      rest = structuredClone(rest);
      delete rest.requestBody.content["application/json"].examples;
      const { requestBody: _examples, ...others } = changes;
      changes = Object.keys(others).length ? others : undefined;
    }
    if (!changes) {
      assert.ok(isDeepStrictEqual(rest, original), `${op.operationId} is the contract's, unchanged`);
      continue;
    }
    // A changed operation: each change named, the contract's own body kept as the first choice, If-Match unchanged but
    // for whether it is required and what it says, and the rest as vendored.
    assert.ok(doc.info["x-agentrun-serve"].changed.includes(`${method.toUpperCase()} ${path}`), `${op.operationId} is listed as changed`);
    for (const mark of Object.values(changes)) assert.match(mark, /^[a-z]+\/\d+$/);
    if (op.operationId === "createFile") {
      // upload/2: the contract's JSON body kept as the first choice and the raw bytes beside it; its parameters kept, then
      // path, content_type and sha256; its responses kept but for 201's description, and 415 added; the rest as vendored.
      assert.deepEqual(Object.keys(changes).sort(), ["parameters", "requestBody", "responses"]);
      assert.deepEqual(Object.keys(op.requestBody.content), ["application/json", "application/octet-stream", "*/*"]);
      assert.deepEqual(op.requestBody.content["application/json"], original.requestBody.content["application/json"]);
      assert.equal(op.requestBody.required, original.requestBody.required);
      assert.deepEqual(op.parameters.slice(0, original.parameters.length), original.parameters);
      assert.deepEqual(op.parameters.slice(original.parameters.length).map((p) => [p.name, p.in, p.required]), [["path", "query", false], ["content_type", "query", false], ["sha256", "query", false]]);
      const { description: _d, ...created } = op.responses["201"];
      const { description: _e, ...vendoredCreated } = original.responses["201"];
      assert.deepEqual(created, vendoredCreated, "201's answer is the contract's FileUpload");
      assert.deepEqual(Object.keys(op.responses).filter((code) => !(code in original.responses)), ["415"]);
      for (const code of Object.keys(original.responses).filter((code) => code !== "201")) assert.deepEqual(op.responses[code], original.responses[code], code);
      const { requestBody: _a, parameters: _b, responses: _c, ...same } = rest;
      const { requestBody: _f, parameters: _g, responses: _h, ...vendoredSame } = original;
      assert.ok(isDeepStrictEqual(same, vendoredSame), "createFile is the contract's but for upload/2");
      continue;
    }
    if (op.operationId === "getTimeline") {
      // A page's limit and a grader's calls=whole: the contract's parameters, then this server's two, the rest as vendored.
      assert.deepEqual(Object.keys(changes), ["limit", "calls"]);
      assert.deepEqual(op.parameters.slice(0, -2), original.parameters);
      assert.deepEqual(op.parameters.slice(-2).map((p) => [p.name, p.in, p.required]), [["limit", "query", false], ["calls", "query", false]]);
      assert.deepEqual(op.parameters.at(-1).schema, { enum: ["whole"] });
      const { parameters: _a, ...same } = rest;
      const { parameters: _b, ...vendoredSame } = original;
      assert.ok(isDeepStrictEqual(same, vendoredSame), "getTimeline is the contract's but for its limit");
      continue;
    }
    if (op.operationId === "listAgents") {
      // archivedparam/1: this route also takes `archived`, as GET /runs already does (C1): the contract's
      // parameters, then this server's one, and the rest as vendored.
      assert.deepEqual(Object.keys(changes), ["archived"]);
      assert.deepEqual(op.parameters.slice(0, -1), original.parameters);
      assert.deepEqual([op.parameters.at(-1).name, op.parameters.at(-1).in, op.parameters.at(-1).required], ["archived", "query", false]);
      const { parameters: _a, ...same } = rest;
      const { parameters: _b, ...vendoredSame } = original;
      assert.ok(isDeepStrictEqual(same, vendoredSame), "listAgents is the contract's but for its archived");
      continue;
    }
    if (op.operationId === "listRuns") {
      // factory/1, runfailedsince/1 and runlabels/1: an agent's runs take GET /runs' `scope`, `failed_since` and `label`
      // filters too: the contract's parameters, then this server's three. runorder/1: GET /runs' word on a page's order against `created_at`, which the
      // contract's operation has no description for. The rest as vendored.
      assert.deepEqual(changes, { scope: "factory/1", failed_since: "runfailedsince/1", label: "runlabels/1", description: "runorder/1" });
      assert.equal(original.description, undefined);
      assert.equal(op.description, doc.paths["/runs"].get.description);
      assert.match(op.description, /dedupe by `run_id`/);
      assert.deepEqual(op.parameters.slice(0, -3), original.parameters);
      assert.deepEqual(op.parameters.slice(-3).map((p) => [p.name, p.in, p.required]), [["scope", "query", false], ["failed_since", "query", false], ["label", "query", false]]);
      assert.deepEqual(op.parameters.at(-3).schema, { enum: ["active", "review", "needs_person", "wake_missed"] });
      assert.deepEqual(doc.paths["/runs"].get.parameters.find((p) => p.name === "scope").schema, op.parameters.at(-3).schema);
      assert.deepEqual(doc.components.schemas.RunList.properties.scope.enum, op.parameters.at(-3).schema.enum);
      const failedSince = op.parameters.at(-2);
      assert.deepEqual([failedSince.schema, failedSince["x-agentrun-serve"]], [{ type: "string", format: "date-time" }, "runfailedsince/1"]);
      assert.deepEqual(doc.paths["/runs"].get.parameters.find((p) => p.name === "failed_since"), failedSince);
      assert.match(op.parameters.at(-3).description, /`failed_since`/);
      const { parameters: _a, description: _c, ...same } = rest;
      const { parameters: _b, ...vendoredSame } = original;
      assert.ok(isDeepStrictEqual(same, vendoredSame), "listRuns is the contract's but for its scope, failed_since, label and description");
      continue;
    }
    if (op.operationId === "listRunFiles" || op.operationId === "readRunFile") {
      // A hidden run's files (signins/1): the contract's description, then why 403 is answered here, and 403 added where
      // the contract has none; a file's read also serves the run's recordings (runvideo/1), video/mp4 first in its 200
      // and 206; and its `cut=run` read (filecut/1) adds the cut parameter after the contract's, and 413 and 415 (its
      // text/plain answer is the 200's */*); the listing's `cut=run` (filecut/2) adds the cut parameter after the
      // contract's, which names each file under the run's cut (RunFile.name); the rest as vendored.
      assert.ok(op.description.startsWith(original.description.trimEnd()) && /403 forbidden/.test(op.description), "the contract's description first, then the 403");
      assert.equal(op.responses["403"].$ref, "#/components/responses/Forbidden");
      const read = op.operationId === "readRunFile";
      const video = read ? ["200", "206"] : [];
      assert.deepEqual(Object.keys(changes).sort(), read ? ["description", "parameters", "responses"] : original.responses["403"] ? ["description", "parameters"] : ["description", "parameters", "responses"]);
      assert.deepEqual(op.parameters.slice(0, -1), original.parameters ?? []);
      const cut = op.parameters.at(-1);
      assert.deepEqual([cut.name, cut.in, cut.required, cut.schema], ["cut", "query", false, { type: "string", enum: ["run"] }]);
      if (!read) {
        assert.equal(changes.parameters, "filecut/2");
        assert.equal(doc.components.schemas.RunFile.properties.name["x-agentrun-serve"], "filecut/2");
        assert.equal(doc.components.schemas.RunFile.properties.name.type, "string");
        assert.ok(!(doc.components.schemas.RunFile.required ?? []).includes("name"), "a listing without the cut names no file");
      }
      if (read) {
        assert.equal(changes.responses, "runvideo/1");
        assert.equal(changes.parameters, "filecut/1");
        assert.equal(op.responses["413"].$ref, "#/components/responses/PayloadTooLarge");
        assert.equal(op.responses["415"].$ref, "#/components/responses/UnsupportedMediaType");
        // A cut not made by its deadline (cut-pool.ts) is 503, never the text uncut.
        assert.equal(op.responses["503"].$ref, "#/components/responses/Unavailable");
        assert.deepEqual(Object.keys(op.responses).filter((code) => !Object.hasOwn(original.responses, code)).sort(), [...(original.responses["403"] ? [] : ["403"]), "413", "415", "503"]);
      }
      const { description: _a, responses: _b, parameters: _e, ...same } = rest;
      const { description: _c, responses: _d, parameters: _f, ...vendoredSame } = original;
      assert.ok(isDeepStrictEqual(same, vendoredSame), `${op.operationId} is the contract's but for the 403`);
      for (const code of Object.keys(original.responses)) {
        if (!video.includes(code)) {
          assert.deepEqual(op.responses[code], original.responses[code], code);
          continue;
        }
        const { content, ...answer } = op.responses[code];
        const { content: vendoredContent, ...vendoredAnswer } = original.responses[code];
        assert.deepEqual([answer, content], [vendoredAnswer, { "video/mp4": { schema: { type: "string", contentMediaType: "video/mp4" } }, ...vendoredContent }], code);
      }
      continue;
    }
    if (op.operationId === "getAgent") {
      // agenttools/1: this route always sends the agent's tools, so its 200 is the contract's Agent with `tools` required
      // (the same schema as Agent.tools); its headers, its other answers and the rest as vendored.
      assert.deepEqual(changes, { responses: "agenttools/1" });
      const vendoredOk = original.responses["200"];
      assert.deepEqual(op.responses["200"].content["application/json"].schema, { allOf: [vendoredOk.content["application/json"].schema, { type: "object", required: ["tools"], properties: { tools: doc.components.schemas.Agent.properties.tools } }] });
      const { content: _a, ...ok } = op.responses["200"];
      const { content: _b, ...okVendored } = vendoredOk;
      assert.deepEqual(ok, okVendored);
      assert.deepEqual(Object.keys(op.responses), Object.keys(original.responses));
      for (const code of Object.keys(original.responses).filter((code) => code !== "200")) assert.deepEqual(op.responses[code], original.responses[code], code);
      const { responses: _c, ...same } = rest;
      const { responses: _d, ...vendoredSame } = original;
      assert.ok(isDeepStrictEqual(same, vendoredSame), "getAgent is the contract's but for its 200's tools");
      continue;
    }
    if (op.operationId === "createRun") {
      // How long a run create's key replays (its description, after the contract's), replayonly/1: the create read as
      // what its key holds, a header parameter after the contract's own, fetchgroup/1: the run's fetch group, after it, and
      // browsersends/1: the operator's browser send limits and words, after it, and
      // pane/2 (EXPERIMENTAL): a pane start that finds the agent's live pane answers it, 200 with the Run (Run.existing), a
      // response the contract does not have.
      assert.deepEqual(Object.keys(changes).sort(), ["AgentRun-Browser-Sends", "AgentRun-Browser-Sends-Note", "AgentRun-Fetch-Group", "description", "parameters", "responses"]);
      assert.deepEqual([changes.description, changes.parameters, changes.responses, changes["AgentRun-Fetch-Group"], changes["AgentRun-Browser-Sends"], changes["AgentRun-Browser-Sends-Note"]], ["runorigin/1", "replayonly/1", "pane/2", "fetchgroup/1", "browsersends/1", "browsersends/1"]);
      assert.equal(original.responses["200"], undefined, "the contract has no 200 here");
      const { "200": existing, ...vendoredAnswers } = op.responses;
      assert.deepEqual(vendoredAnswers, original.responses, "every answer the contract has is as vendored");
      assert.deepEqual([existing.headers, existing.content], [{ Location: { $ref: "#/components/headers/Location" } }, { "application/json": { schema: { $ref: "#/components/schemas/Run" } } }]);
      assert.equal(doc.components.schemas.Run.properties.existing["x-agentrun-serve"], "pane/2");
      assert.ok(!(doc.components.schemas.Run.required ?? []).includes("existing"), "absent on every other answer");
      assert.ok(op.description.startsWith(original.description.trimEnd()), "the contract's description comes first");
      assert.deepEqual(op.parameters.slice(0, original.parameters.length), original.parameters, "the contract's parameters come first");
      assert.deepEqual(op.parameters.slice(original.parameters.length).map((one) => [one.name, one.in, one["x-agentrun-serve"]]), [["AgentRun-Replay-Only", "header", "replayonly/1"], ["AgentRun-Fetch-Group", "header", "fetchgroup/1"], ["AgentRun-Browser-Sends", "header", "browsersends/1"], ["AgentRun-Browser-Sends-Note", "header", "browsersends/1"]]);
      const { description: _a, parameters: _p, responses: _r, ...same } = rest;
      const { description: _b, parameters: _q, responses: _s, ...vendoredSame } = original;
      assert.ok(isDeepStrictEqual(same, vendoredSame), "createRun is the contract's but for its description, its added header and its added 200");
      continue;
    }
    if (op.operationId === "sendMessage") {
      // messagequestion/1: a message naming its question (MessageCreate.question_asked_at) is 412 once that question is
      // not the one the run waits on, a response the contract does not have; every other as vendored.
      assert.deepEqual(changes, { description: "durablemessage/1", responses: "messagequestion/1" });
      // durablemessage/1: how long a message's receipt answers, said in its description.
      const { "412": stale, ...vendoredAnswers } = op.responses;
      assert.deepEqual([original.responses["412"], stale.$ref], [undefined, "#/components/responses/PreconditionFailed"]);
      assert.deepEqual(vendoredAnswers, original.responses);
      assert.equal(doc.components.schemas.MessageCreate.properties.question_asked_at["x-agentrun-serve"], "messagequestion/1");
      const { description: _a, responses: _r, ...same } = rest;
      const { description: _b, responses: _s, ...vendoredSame } = original;
      assert.ok(isDeepStrictEqual(same, vendoredSame), "sendMessage is the contract's but for its description and its 412");
      continue;
    }
    if (op.operationId === "getRun") {
      // claimhistory/1: a read that asks for the claims has them; one that does not is the contract's.
      assert.deepEqual(changes, { claims: "claimhistory/1" });
      assert.deepEqual(op.parameters.map(({ description, ...p }) => p), [{ name: "claims", in: "query", required: false, schema: { type: "string", enum: ["whole"] } }]);
      const { parameters: _p, "x-agentrun-options-second": _o, ...same } = rest;
      assert.ok(isDeepStrictEqual(same, original), "getRun is the contract's but for claims");
      continue;
    }
    if (op.operationId === "cancelRun" || op.operationId === "stopRun") {
      // What a cancel's 202 reads here and what a stopped run's pending reads: the contract's description, then this
      // server's own reading of it.
      assert.deepEqual(Object.keys(changes), ["description", "parameters", "responses"]);
      assert.ok(op.description.startsWith(original.description.trimEnd()), "the contract's description comes first");
      // endonce/1: sent once under a key, and refused once a message newer than the one it names has arrived.
      // hoststopwakes/1: a stop also says that the launch hook's host sends it.
      // hostpause/1: a stop also takes what the server's host pauses the run for.
      const pauses = op.operationId === "stopRun";
      assert.deepEqual(op.parameters.map((p) => p.$ref ?? p.name), ["#/components/parameters/IdempotencyKey", "last_message_id", ...(pauses ? ["by_host", "pause"] : ["at_once"])]);
      assert.ok(op.parameters.every((p) => !p.required), "a call that sends none of them is as it was");
      assert.ok("403" in op.responses, op.operationId);
      const { 403: _403, 409: _409, 412: _412, 422: _422, ...answers } = op.responses;
      assert.deepEqual(answers, original.responses, "the contract's answers apart from host, key and message refusals");
      const { description: _a, parameters: _p, responses: _r, "x-agentrun-options-second": _o, ...same } = rest;
      const { description: _b, responses: _s, ...vendoredSame } = original;
      assert.ok(isDeepStrictEqual(same, vendoredSame), `${op.operationId} is the contract's but for these`);
      continue;
    }
    assert.deepEqual(Object.keys(changes).sort(), ["If-Match", "requestBody"]);
    const schema = (o) => o.requestBody.content["application/json"].schema;
    assert.deepEqual(schema(op).oneOf[0], schema(original), "the contract's body is one of the two");
    if (path === "/agents/{agent_id}/definition") {
      // Exactly one of PUT definition's two bodies: the contract's, or this server's {definition, skills?, note?}.
      assert.deepEqual(changes, { requestBody: "definitionbody/1", "If-Match": "definitionbody/1" });
      const definition = { id: "a", version: 2, name: "a", instructions: "x", skills: [], tools: [] };
      const problems = (value) => schemaProblems(doc, schema(op), value);
      assert.deepEqual(problems(definition), [], "the contract's body");
      assert.deepEqual(problems({ definition, skills: { "cite/SKILL.md": "# Cite" }, note: "why" }), [], "this server's body");
      assert.notDeepEqual(problems({ ...definition, definition }), [], "never both at once");
      assert.notDeepEqual(problems({ note: "why" }), [], "never neither");
    }
    const plain = (params) => params.map(({ required, description, ...p }) => (p.name === "If-Match" ? p : { required, description, ...p }));
    assert.deepEqual(plain(op.parameters), plain(original.parameters));
    const { requestBody: _a, parameters: _b, ...same } = rest;
    const { requestBody: _c, parameters: _d, ...vendoredSame } = original;
    assert.ok(isDeepStrictEqual(same, vendoredSame), `${op.operationId} is the contract's but for its named changes`);
  }
  // No contract operation is gone but those this server does not serve (NOT_SERVED), which the document lists.
  const notServed = doc.info["x-agentrun-serve"].not_served;
  assert.deepEqual(notServed.map((at) => vendored.get(at.replace(/^\S+/, (method) => method.toLowerCase()))?.operationId), ["exportHome", "importHome", "killRun"]);
  assert.equal(vendored.size - notServed.length + own.length, operations(doc).length, "no other contract operation is gone");
  assert.deepEqual(own.sort(), [...doc.info["x-agentrun-serve"].extensions].sort(), "info lists the server's own");
  assert.ok(["GET /runs/{run_id}", "GET /runs/{run_id}/timeline", "GET /agents/{agent_id}", "POST /runs/{run_id}/messages", "POST /triggers", "PATCH /triggers/{trigger_id}"].every((one) => gone.includes(one)),`a purged run's and agent's routes answer 410: ${gone}`);
  assert.equal(doc.components.responses.Gone["x-agentrun-serve"], "purge/1");
  // Every property this server adds is marked with the addition that made it, and listed; without them, the
  // contract's components are as vendored.
  const components = structuredClone(doc.components);
  // A schema this server adds whole is its own, marked (SecretMeta, the one shape a secret's view answers): set aside,
  // as an added security scheme is below.
  for (const [name, schema] of Object.entries(components.schemas)) {
    if (!(name in VENDORED.components.schemas)) {
      assert.notEqual(schema["x-agentrun-serve"], undefined, `${name}, a schema this server adds, is marked x-agentrun-serve`);
      delete components.schemas[name];
    }
  }
  const marked = [];
  // Names taken out of a schema's `required` with the property they name: only the fields this server always sends
  // (RUN_FIELDS_SENT, AGENT_FIELDS_SENT, SIGN_IN_FIELDS_SENT, CAPABILITIES_SENT, Run.place) may be, so a required addition anywhere else still fails this comparison.
  const unrequired = [];
  const notes = [];
  const strip = (schema, at) => {
    for (const [field, property] of Object.entries(schema.properties ?? {})) {
      for (const mark of ["x-agentrun-serve-unsupported", "x-agentrun-serve-details", "x-agentrun-serve-note"]) {
        if (property[mark] === undefined) continue;
        delete property[mark];
        notes.push(`${at}.${field}`);
      }
      if (property["x-agentrun-serve"] === undefined) {
        strip(property, `${at}.${field}`);
        continue;
      }
      // A contract property whose enum this server widens (models.source) is marked on the property, each value it adds
      // listed, as RunStatus is: cut back to the vendored enum and description, it is the contract's.
      const vendored = at.split(".").slice(1).reduce((object, key) => object?.properties?.[key], VENDORED.components.schemas[at.split(".")[0]])?.properties?.[field];
      if (at === "TimelineUsage" && field === "requests") {
        assert.equal(property["x-agentrun-serve"], "native/1");
        assert.deepEqual(property.type, ["integer", "null"], "native aggregate turns cannot invent a model request count");
        assert.equal(property.minimum, vendored.minimum);
        schema.properties[field] = structuredClone(vendored);
        marked.push(`${at}.${field}`);
        continue;
      }
      if (Array.isArray(vendored?.enum) && Array.isArray(property.enum)) {
        for (const value of property.enum.filter((v) => !vendored.enum.includes(v))) marked.push(`${at}.${field}.${value}`);
        property.enum = property.enum.filter((v) => vendored.enum.includes(v));
        if (vendored.description === undefined) delete property.description;
        else property.description = vendored.description;
        delete property["x-agentrun-serve"];
        continue;
      }
      assert.match(property["x-agentrun-serve"], /^[a-z]+\/\d+$/, `${at}.${field} names its addition`);
      // An addition inside one (a later mark on a property of this server's own) is listed too.
      const inner = (object, where) => {
        for (const [name, nested] of Object.entries(object.properties ?? {})) {
          if (nested["x-agentrun-serve"] !== undefined) marked.push(`${where}.${name}`);
          inner(nested, `${where}.${name}`);
        }
      };
      inner(property, `${at}.${field}`);
      delete schema.properties[field];
      // One this server always sends is required beside the contract's (RUN_FIELDS_SENT): taken out with it.
      if (schema.required?.includes(field)) {
        schema.required = schema.required.filter((name) => name !== field);
        unrequired.push(`${at}.${field}`);
      }
      marked.push(`${at}.${field}`);
    }
  };
  for (const [name, schema] of Object.entries(components.schemas)) {
    // A contract condition this server widens (SignIn's held_by for its own `unreadable` state) is marked on the branch.
    if (schema.else?.["x-agentrun-serve"] !== undefined) {
      // Only the widening it is marked for: held_by may name a run when the state is `unreadable`, the vendored branch
      // whole beneath it, and nothing else.
      const { "x-agentrun-serve": mark, ...branch } = schema.else;
      assert.equal(mark, "signins/1", `${name}.else names its addition`);
      assert.deepEqual(branch, { if: { properties: { state: { const: "unreadable" } } }, then: { properties: { held_by: { oneOf: [{ $ref: "#/components/schemas/Id" }, { type: "null" }] } } }, else: VENDORED.components.schemas[name].else }, `${name}.else widens held_by for unreadable alone`);
      marked.push(`${name}.else`);
      schema.else = VENDORED.components.schemas[name].else;
    }
    // A contract enum this server widens (RunStatus's `paused`) is marked on the schema, each value it adds listed.
    if (schema["x-agentrun-serve"] !== undefined && Array.isArray(schema.enum)) {
      const original = VENDORED.components.schemas[name].enum;
      for (const value of schema.enum.filter((v) => !original.includes(v))) marked.push(`${name}.${value}`);
      schema.enum = schema.enum.filter((v) => original.includes(v));
      delete schema["x-agentrun-serve"];
    }
    strip(schema, name);
  }
  // A security scheme this server adds is its own, marked (the owner's session that approving a note takes).
  for (const [name, scheme] of Object.entries(components.securitySchemes ?? {})) if (scheme["x-agentrun-serve"] !== undefined) delete components.securitySchemes[name];
  // A response this server adds is its own, marked (410 purged, purge/1).
  for (const [name, response] of Object.entries(components.responses ?? {})) if (response["x-agentrun-serve"] !== undefined && !VENDORED.components.responses[name]) delete components.responses[name];
  // DefinitionInput: instructions, version, skills and tools are optional here where the server does not require them
  // (validate.ts, agents.ts definitionOf); Definition keeps only instructions optional, as a workflow revision's own
  // answer has none, and always sends the rest. Checked absent, then restored, so the comparison below is the
  // contract's own required arrays.
  for (const [name, fields] of [["DefinitionInput", DEFINITION_INPUT_OPTIONAL], ["Definition", DEFINITION_OPTIONAL]]) {
    for (const field of fields) assert.ok(!components.schemas[name].required.includes(field), `${name}.${field} is optional here`);
    components.schemas[name].required = VENDORED.components.schemas[name].required;
  }
  // Only an answer to a specific open question can take the place of the required content.
  const { if: condition, then: structured, else: plain, ...message } = components.schemas.MessageCreate;
  assert.equal(message.required, undefined);
  assert.equal(doc.components.schemas.MessageCreate.properties.answers["x-agentrun-serve"], "choices/1");
  const pending = doc.components.schemas.Run.properties.pending;
  const question = pending.oneOf.find(branch => branch.properties?.kind?.const === "question");
  assert.match(question.properties.questions.description, /When pending.questions is present, the server accepts answers with question_asked_at\./);
  assert.deepEqual(condition, { required: ["answers"] });
  assert.deepEqual(structured, {
    required: ["question_asked_at"], not: { anyOf: [{ required: ["content"] }, { required: ["said"] }] },
    properties: { expect_mode: { const: "answer" } },
  });
  assert.deepEqual(plain, { required: ["content"] });
  components.schemas.MessageCreate = { ...message, ...plain };
  // A contract property this server always sends (CAPABILITIES_SENT's `models`) is required here though the contract's is
  // not: taken out of the required list, and listed with the rest.
  const capabilities = components.schemas.Capabilities;
  for (const field of CAPABILITIES_SENT.filter((name) => capabilities.required.includes(name) && !VENDORED.components.schemas.Capabilities.required.includes(name))) {
    capabilities.required = capabilities.required.filter((name) => name !== field);
    unrequired.push(`Capabilities.${field}`);
  }
  assert.ok(isDeepStrictEqual(components, VENDORED.components), "the contract's components are unchanged but for the marked properties");
  assert.deepEqual(unrequired.sort(), [...["Run", "RunSummary"].flatMap((schema) => RUN_FIELDS_SENT.map((field) => `${schema}.${field}`)), "Run.place", "Run.learning_work", ...AGENT_FIELDS_SENT.map((field) => `Agent.${field}`), ...CAPABILITIES_SENT.map((field) => `Capabilities.${field}`), ...SIGN_IN_FIELDS_SENT.map((field) => `SignIn.${field}`)].sort(), "only the fields this server always sends are required beyond the contract");
  assert.deepEqual(marked.sort(), [...doc.info["x-agentrun-serve"].fields].sort(), "info lists the marked properties");
  assert.deepEqual(notes.sort(), [...doc.info["x-agentrun-serve"].unsupported_fields, ...doc.info["x-agentrun-serve"].details, ...doc.info["x-agentrun-serve"].notes].sort(), "info lists the contract properties it notes");
});

test("the served definition takes exactly the fields this server takes: a contract field it refuses is marked with the reason its 422 gives, and a run it refuses has the details the document says", async (t) => {
  const { api, baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const fields = doc.components.schemas.DefinitionInput.properties;
  const refused = Object.keys(fields).filter((field) => fields[field]["x-agentrun-serve-unsupported"]);
  assert.deepEqual(Object.keys(fields).filter((field) => !refused.includes(field)).sort(), [...DEFINITION_FIELDS].sort(), "every field validate.ts takes, and no other, unmarked");
  assert.deepEqual(doc.info["x-agentrun-serve"].unsupported_fields, refused.map((field) => `DefinitionInput.${field}`));
  const values = { input_schema: { type: "object" } };
  for (const field of refused) {
    const answer = await api("POST", "/agents", agent(`with-${field.replaceAll("_", "-")}`, { [field]: values[field] ?? "x" }));
    assert.equal(answer.status, 422, field);
    const issue = answer.body.error.fields.find((f) => f.field === `definition.${field}`);
    assert.equal(issue?.reason, "not_allowed", field);
    assert.equal(fields[field]["x-agentrun-serve-unsupported"].reason, issue.message, `${field}: the document says why, as the refusal does`);
  }
  // A harness this server does not run: the revision saves with a warning, and its run is refused with the details
  // the document gives agent_not_runnable.
  assert.equal((await api("POST", "/agents", agent("elsewhere", { harness: "claude-agent" }))).status, 201);
  const run = await api("POST", "/agents/elsewhere/runs", { input: { content: "hi" } });
  assert.deepEqual([run.status, run.body.error.code], [409, "agent_not_runnable"]);
  const shape = doc.components.schemas.ErrorBody.properties.details["x-agentrun-serve-details"]?.agent_not_runnable;
  assert.ok(shape, "the document gives agent_not_runnable's details");
  assert.deepEqual(schemaProblems(doc, shape, run.body.error.details), [], JSON.stringify(run.body.error.details));
  assert.equal(run.body.error.details.harness, "claude-agent");
  // A place whose box this server does not have: the same, with the box.
  assert.equal((await api("POST", "/agents", agent("boxed", { place: { mode: "sandbox", box: "docker" } }))).status, 201);
  const boxed = await api("POST", "/agents/boxed/runs", { input: { content: "hi" } });
  assert.deepEqual([boxed.status, boxed.body.error.code], [409, "agent_not_runnable"]);
  assert.deepEqual(schemaProblems(doc, shape, boxed.body.error.details), [], JSON.stringify(boxed.body.error.details));
  assert.equal(boxed.body.error.details.box, "docker");
  // An archived agent is refused the same way, with when it was archived.
  assert.equal((await api("POST", "/agents", agent("put-away"))).status, 201);
  assert.equal((await api("POST", "/agents/put-away/archive")).status, 200);
  const archived = await api("POST", "/agents/put-away/runs", { input: { content: "hi" } });
  assert.deepEqual([archived.status, archived.body.error.code], [409, "agent_not_runnable"]);
  assert.deepEqual(schemaProblems(doc, shape, archived.body.error.details), [], JSON.stringify(archived.body.error.details));
  assert.equal(typeof archived.body.error.details.archived_at, "string");
});

test("the document is OpenAPI 3.1 in shape: operations with responses, ids unique, path parameters declared, every reference whole", async (t) => {
  const { doc } = await served(t);
  assert.match(doc.openapi, /^3\.1\.\d+$/);
  assert.equal(typeof doc.info.title, "string");
  assert.equal(typeof doc.info.version, "string");
  const ids = new Set();
  const resolve = (value) => {
    if (!value?.$ref) return value;
    assert.match(value.$ref, /^#\//, `a local reference: ${value.$ref}`);
    const target = value.$ref.slice(2).split("/").reduce((node, key) => node?.[key.replaceAll("~1", "/").replaceAll("~0", "~")], doc);
    assert.ok(target !== undefined, `${value.$ref} resolves`);
    return target;
  };
  for (const { path, method, op, item } of operations(doc)) {
    assert.ok(path.startsWith("/"), path);
    assert.equal(typeof op.operationId, "string", `${method} ${path} has an operationId`);
    assert.ok(!ids.has(op.operationId), `${op.operationId} is unique`);
    ids.add(op.operationId);
    assert.ok(op.responses && Object.keys(op.responses).length > 0, `${op.operationId} answers something`);
    const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map(resolve);
    for (const [, name] of path.matchAll(/\{(\w+)\}/g)) assert.ok(params.some((p) => p.in === "path" && p.name === name && p.required === true), `${op.operationId} declares its path parameter ${name}`);
  }
  // Every reference anywhere in the document resolves.
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== "object") return;
    if (typeof node.$ref === "string") resolve(node);
    Object.values(node).forEach(walk);
  };
  walk(doc);
});

test("live answers meet the served document: capabilities, and an agent made, read and edited on each harness and place, against the contract plus exactly its marked properties", async (t) => {
  const { baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const { api } = await serve(t);
  const check = (name, value) => assert.deepEqual(schemaProblems(doc, { $ref: `#/components/schemas/${name}` }, value), [], `${name}: ${JSON.stringify(value)}`);
  check("Capabilities", (await api("GET", "/capabilities")).body);
  for (const [id, body] of [["on-pi", agent("on-pi", { model: "faux/faux-1", thinking: "high" })], ["on-claude", agent("on-claude", { harness: "claude-agent" })], ["in-runner", agent("in-runner", { place: { mode: "runner" } })], ["in-docker", agent("in-docker", { place: { mode: "sandbox", box: "docker" } })], ["in-sandbox", agent("in-sandbox", { place: { mode: "sandbox", box: "daytona" } })], ["on-codex", flowAgent("on-codex", undefined, { harness: "codex" })]]) {
    const { warnings: _, ...made } = (await api("POST", "/agents", body)).body;
    const read = (await api("GET", `/agents/${id}`)).body;
    check("Agent", made);
    check("Agent", read);
  }
  // The document's place takes the two modes the server takes, and refuses what it refuses.
  const place = doc.components.schemas.DefinitionInput.properties.place;
  for (const box of ["docker", "modal"]) assert.deepEqual(schemaProblems(doc, place, { mode: "sandbox", box }), []);
  assert.notDeepEqual(schemaProblems(doc, place, { mode: "sandbox", box: "bwrap" }), []);
  assert.notDeepEqual(schemaProblems(doc, place, { mode: "tool-box", box: "docker" }), []);
  assert.notDeepEqual(schemaProblems(doc, place, { mode: "runner", box: "docker" }), []);
  // The same check sees a field the document does not hold: the positive control.
  assert.notDeepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Capabilities" }, { ...(await api("GET", "/capabilities")).body, unheard_of: 1 }), []);
  // hostedcaps/1: a hosted backend's answer, with the fields it adds beside the contract's (its device sign-in offer, the
  // shape the CLI's cloud login reads), meets the document too; this server sends none of them.
  const local = (await api("GET", "/capabilities")).body;
  assert.deepEqual(["hosted", "deployments", "sign_in"].filter((field) => field in local), [], "this server sends none of a hosted backend's own fields");
  const hosted = { ...local, backend: "hosted", hosted: true, deployments: true, sign_in: { device: { metadata: "https://api.example.com/api/v2/control/auth/device", scope: "runs:read runs:write" } } };
  check("Capabilities", hosted);
  assert.notDeepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Capabilities" }, { ...hosted, sign_in: { device: { metadata: "https://api.example.com/x" } } }), [], "a device offer names its scope");
  assert.notDeepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Capabilities" }, { ...hosted, sign_in: { device: { ...hosted.sign_in.device, issuer: "x" } } }), [], "and nothing else");
});

// The exported helper is what the route serves: every harness's offer resolved, its default_model included, so a direct
// caller's document holds the schema the server publishes (the field is required), on a server with a gateway, with
// providers, and with the faux harness.
const NOT_A_KEY = "fake";
test("capabilities(), the exported helper, gives a document that passes the published Capabilities schema whole", async (t) => {
  const { doc } = await served(t);
  const shape = { $ref: "#/components/schemas/Capabilities" };
  const sources = [];
  for (const env of [{}, { AGENT_MODEL_BASE_URL: "https://gateway.example/v1", AGENT_MODEL: "m-1" }, { AGENT_MODEL: "anthropic/claude-sonnet-5", ANTHROPIC_API_KEY: NOT_A_KEY }, { AGENTRUN_SERVE_FAUX: FAUX }]) {
    const caps = await capabilities(env);
    sources.push(caps.models.source);
    assert.deepEqual(schemaProblems(doc, shape, caps), [], JSON.stringify(env));
    for (const harness of caps.harnesses) assert.ok("default_model" in harness, `${harness.id} names its default_model`);
  }
  assert.deepEqual(sources, ["providers", "gateway", "providers", "faux"], "every source this server answers with is proven against the schema");
  // models/2 widens the contract's enum to what this server answers with, marked as its own addition.
  const source = doc.components.schemas.Capabilities.properties.models.properties.source;
  assert.equal(source["x-agentrun-serve"], "models/2");
  assert.deepEqual(source.enum, ["managed", "chatgpt", "env", "faux", "gateway", "providers"]);
  // The positive controls: a source outside the enum, and a harness without its default_model, are refused by the same schema.
  const plain = await capabilities({});
  assert.notDeepEqual(schemaProblems(doc, shape, { ...plain, models: { ...plain.models, source: "elsewhere" } }), []);
  const caps = await capabilities({});
  assert.notDeepEqual(schemaProblems(doc, shape, { ...caps, harnesses: caps.harnesses.map(({ default_model, ...offer }) => offer) }), []);
  assert.notDeepEqual(schemaProblems(doc, shape, { ...caps, harnesses: caps.harnesses.map(({ models, ...offer }) => offer) }), [], "a harness without its models is refused too");
});

test("only Codex panes can start, but a saved run can name a retired pane", async (t) => {
  const { doc } = await served(t);
  const { RunCreate, RunCreateInline, Run } = doc.components.schemas;
  for (const start of [RunCreate, RunCreateInline]) assert.deepEqual(start.properties.pane.enum, ["codex"]);
  for (const pane of ["codex", "pi", "claude", "agy"]) assert.deepEqual(schemaProblems(doc, Run.properties.pane, pane), [], pane);
});

test("the decision providers' widening is its own addition, decisions/5 (parallel, then its route, then its models, then closed), and info lists it", async (t) => {
  const { doc } = await served(t);
  const decisions = doc.components.schemas.Capabilities.properties.workflows.properties.decisions;
  assert.equal(decisions["x-agentrun-serve"], "decisions/5", "a client that validates against decisions/4 refuses closed, so the widening is a new mark");
  assert.equal(decisions.properties.providers.items.properties.closed.type, "boolean");
  const models = decisions.properties.providers.items.properties.models;
  assert.deepEqual([models.type, models.items], ["array", { type: "string" }]);
  assert.deepEqual(decisions.properties.providers.items.required, ["id", "available"], "models is optional: absent where none is listed");
  assert.deepEqual(decisions.properties.providers.items.properties.route.enum, ["parallel", "openrouter"]);
  assert.deepEqual(decisions.properties.providers.items.properties.id.enum, ["jev", "parallel", "openrouter"]);
  assert.ok(doc.info["x-agentrun-serve"].fields.includes("Capabilities.workflows.decisions"), "info names it among the marked properties");
});

test("a capabilities tool row's effect is its own addition, tool-effect/1: read or write, the words an MCP tool's effect uses", async (t) => {
  const { doc } = await served(t);
  const row = doc.components.schemas.Capabilities.properties.tools.items;
  const effect = row.properties.effect;
  assert.deepEqual(effect?.enum, ["read", "write"]);
  assert.equal(effect["x-agentrun-serve"], "tool-effect/1", "a client that validates the row strictly refuses a field it does not know, so the field is a new mark");
  assert.match(effect.description, /running it again with the same input changes nothing outside the run/);
  assert.ok(row.required.includes("effect"), "every row says it");
  const caps = await capabilities({});
  const shape = { $ref: "#/components/schemas/Capabilities" };
  assert.deepEqual(schemaProblems(doc, shape, caps), []);
  assert.notDeepEqual(schemaProblems(doc, shape, { ...caps, tools: caps.tools.map((tool) => ({ ...tool, effect: "destructive" })) }), [], "no built-in is destructive");
  assert.notDeepEqual(schemaProblems(doc, shape, { ...caps, tools: caps.tools.map(({ effect: _, ...tool }) => tool) }), [], "a row without it is refused");
});

test("a timeline row's usage says where it shows here: a browser call's row carries the charges booked under it, updated in place; the shape stays the contract's", async (t) => {
  const { doc } = await served(t);
  const usage = doc.components.schemas.TimelineRow.properties.usage;
  assert.equal(usage.$ref, "#/components/schemas/TimelineUsage", "the contract's shape");
  assert.match(usage["x-agentrun-serve-note"], /On a browser call's `tool_use` row .* the browser session time booked under that call/);
  assert.match(usage["x-agentrun-serve-note"], /A browser charge has no row of its own\. A charge booked after the row was served .* is served as a change of that row, with the same `id`/);
  assert.ok(doc.info["x-agentrun-serve"].notes.includes("TimelineRow.usage"));
  // A browser call's row as it is served validates against the document.
  const row = { id: "1:7:0", timestamp: "2026-11-05T12:00:00.000Z", created_at: "2026-11-05T12:00:00.000Z", kind: "tool_use", summary: "Looked at the page structure", agent_label: null, tool_name: "snapshot", tool_use_id: "call_1", tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, text: null, seq: 3, conversation_id: 1, round: 7, usage: { usd: 0.0017, requests: 0 } };
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/TimelineRow" }, row), []);
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/TimelineRow" }, { ...row, usage: { usd: null, requests: 0, so_far_usd: 0.0001, unpriced: 1 } }), []);
});

/** The closed list of a run's learning reasons, as the console's read shape names them. */
const REASONS = ["seed_failed", "learning_bound", "no_budget", "unknown_cost", "cancelled", "crashed", "reflect_failed", "empty", "checker", "use", "reset", "purged_since_seed"];

test("learning is this server's own addition, learning/1: the definition's switch, the server's in capabilities, a run's learning whole on its read and short in lists, its timeline row, the usage meter and the stats block, each enum whole, and the answers meet the document", { timeout: 120_000 }, async (t) => {
  const { api, baseUrl, data } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const schemas = doc.components.schemas;
  for (const [schema, field] of [["DefinitionInput", "learning"], ["Run", "learning"], ["RunSummary", "learning"], ["Features", "learning"], ["TimelineRow", "learning"], ["Capabilities", "learning"]]) {
    assert.equal(schemas[schema].properties[field]?.["x-agentrun-serve"], "learning/1", `${schema}.${field} is marked`);
    assert.ok(doc.info["x-agentrun-serve"].fields.includes(`${schema}.${field}`), `info lists ${schema}.${field}`);
  }
  for (const [schema, value] of [["TimelineKind", "learning"], ["Meter", "learning"]]) {
    assert.ok(schemas[schema].enum.includes(value), `${schema} holds ${value}`);
    assert.ok(doc.info["x-agentrun-serve"].fields.includes(`${schema}.${value}`), `info lists ${schema}.${value}`);
  }
  const whole = schemas.Run.properties.learning.oneOf[0].properties;
  assert.deepEqual(whole.state.enum, ["seeded", "reflecting", "merged", "dropped"]);
  assert.deepEqual(whole.reason.enum, [...REASONS, null], "the closed list, whole");
  assert.deepEqual(schemas.RunSummary.properties.learning.oneOf[0].properties.reason.enum, [...REASONS, null]);
  assert.deepEqual(schemas.TimelineRow.properties.learning.properties.reason.enum, [...REASONS, null]);
  const stats = doc.paths["/stats"].get.responses["200"].content["application/json"].schema.properties.learning;
  assert.equal(stats["x-agentrun-serve"], "learning/1");
  assert.deepEqual(stats.properties.dropped.propertyNames.enum, REASONS);
  assert.equal(schemas.DefinitionInput.properties.learning.default, false, "off unless an agent says so");
  const caps = (await api("GET", "/capabilities")).body;
  assert.equal(caps.features.learning, "on", "the server's switch is on by default");
  assert.deepEqual(caps.learning, { pending: true, approve: false, approve_needs: "password", kept: true, judged_by: null }, "a draft that calls an unpriced tool waits; approving needs the owner's password session");
  assert.deepEqual(caps.features.usage.meters, ["tokens", "tools", "browser_time", "compute_time", "learning"]);
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Capabilities" }, caps), []);
  // A run with nothing to keep (no correction, its compile not due), one whose learning cannot be read (a row of it is
  // damaged), and one of an agent that does not learn.
  assert.equal((await api("POST", "/agents", agent("learner", { learning: true }))).status, 201);
  assert.equal((await api("POST", "/agents", agent("blocked", { learning: true }))).status, 201);
  assert.equal((await api("POST", "/agents", agent("plain"))).status, 201);
  await unreadable(data, "blocked");
  const want = { learner: ["dropped", "empty"], blocked: ["dropped", "seed_failed"], plain: null };
  for (const id of Object.keys(want)) {
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "hi" } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed"]);
    for (let i = 0; ["seeded", "reflecting"].includes((await api("GET", `/runs/${started.body.run_id}`)).body.learning?.state); i++) {
      assert.ok(i < 600, `${id}: its learning ends`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const { rows } = await follow(api, started.body.run_id, ["completed"]);
    const read = (await api("GET", `/runs/${started.body.run_id}`)).body;
    assert.deepEqual(read.learning && [read.learning.state, read.learning.reason], want[id], id);
    assert.deepEqual(schemaProblems(doc, schemas.Run.properties.learning, read.learning), [], `${id}: ${JSON.stringify(read.learning)}`);
    const listed = (await api("GET", `/agents/${id}/runs`)).body.runs[0];
    assert.deepEqual(listed.learning, want[id] && { state: want[id][0], reason: want[id][1], detail: read.learning.detail }, `${id} in its list, in the same words`);
    assert.deepEqual(schemaProblems(doc, schemas.RunSummary.properties.learning, listed.learning), [], id);
    const row = rows.filter((r) => r.kind === "learning");
    assert.equal(row.length, want[id] ? 1 : 0, `${id}: its learning row`);
    for (const r of rows) assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/TimelineRow" }, r), [], `${id}: ${JSON.stringify(r)}`);
  }
  const counted = (await api("GET", "/stats")).body.learning;
  assert.deepEqual(counted, { runs: 2, merged: 0, dropped: { empty: 1, seed_failed: 1 }, in_progress: 0 });
  // The positive controls: the same checks see a reason, a kind of drop and a field the document does not hold.
  assert.notDeepEqual(schemaProblems(doc, schemas.Run.properties.learning, { state: "dropped", reason: "conflict", detail: null, at: new Date().toISOString() }), []);
  assert.notDeepEqual(schemaProblems(doc, schemas.Run.properties.learning, { state: "merged", reason: null, detail: null, at: new Date().toISOString(), verdict: null }), []);
  assert.notDeepEqual(schemaProblems(doc, stats, { ...counted, dropped: { conflict: 1 } }), []);
});

test("what a run learned and what learning changed for its agent are described: a run's workflows, in its view and its list, absent when empty, and the agent's impact, null until both sides count 2 runs; real answers meet the document", { timeout: 180_000 }, async (t) => {
  const { api, baseUrl } = await serve(t, { learning: "on", faux: LEARN });
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const schemas = doc.components.schemas;
  const whole = schemas.Run.properties.learning;
  const short = schemas.RunSummary.properties.learning;
  for (const schema of [whole.oneOf[0], short.oneOf[0]]) {
    for (const field of ["used", "given", "read", "learned"]) assert.ok(!(field in schema.properties), `${field} is gone with the notes`);
    assert.equal(schema.properties.workflows["x-agentrun-serve"], "learning/3");
    assert.ok(!schema.required.includes("workflows"), "workflows is absent when the run merged none");
    assert.match(schema.properties.workflows.description, /merged/);
  }
  // A list row says the run's learning in the same words, short: its detail at most 140 characters, and no time.
  assert.ok(short.oneOf[0].required.includes("detail") && !("at" in short.oneOf[0].properties));
  assert.equal(short.oneOf[0].properties.detail.maxLength, 140);
  const agentView = doc.paths["/agents/{agent_id}/learning"].get.responses["200"].content["application/json"].schema;
  assert.equal(agentView.properties.impact["x-agentrun-serve"], "learning/2");
  assert.ok(agentView.required.includes("impact"), "impact is always there, null until it can be said");
  assert.match(agentView.properties.impact.description, /first item/);
  assert.equal(agentView.properties.corrections["x-agentrun-serve"], "learning/4");

  // Run 1 learns nothing; run 2 is corrected by its owner; runs 3 and 4 start from the correction.
  const id = "described";
  await made(api, learner(id));
  const views = [(await ended(api, await started(api, id))).view];
  views.push((await fedBack(api, id)).view);
  for (let i = 0; i < 2; i++) views.push((await ended(api, await started(api, id))).view);
  const learnings = [];
  for (const view of views) learnings.push((await api("GET", `/runs/${view.run_id}/learning`)).body);
  assert.deepEqual(views.map((view, i) => [view.learning.state, learnings[i].corrections]), [["dropped", 0], ["merged", 1], ["dropped", 0], ["dropped", 0]]);
  const listed = (await api("GET", `/agents/${id}/runs`)).body.runs;
  const runLearning = doc.paths["/runs/{run_id}/learning"].get.responses["200"].content["application/json"].schema;
  for (const [i, view] of views.entries()) {
    const all = learnings[i];
    assert.deepEqual(schemaProblems(doc, runLearning, all), [], JSON.stringify(all));
    assert.deepEqual(schemaProblems(doc, whole, view.learning), [], JSON.stringify(view.learning));
    const row = listed.find((run) => run.run_id === view.run_id).learning;
    assert.deepEqual(schemaProblems(doc, short, row), [], JSON.stringify(row));
  }
  const agentLearning = (await api("GET", `/agents/${id}/learning`)).body;
  assert.deepEqual([agentLearning.impact?.before.runs, agentLearning.impact?.after.runs], [2, 2]);
  assert.deepEqual(schemaProblems(doc, agentView, agentLearning), [], JSON.stringify(agentLearning.impact));
  assert.deepEqual(schemaProblems(doc, agentView, { ...agentLearning, impact: null }), [], "null is in the document");
  // The positive controls: an empty workflows list, a notes-era field, a list row with a time, and an impact side out of shape.
  const merged = views[1].learning;
  assert.notDeepEqual(schemaProblems(doc, whole, { ...merged, workflows: [] }), [], "workflows is absent, never empty");
  assert.notDeepEqual(schemaProblems(doc, whole, { ...merged, learned: [{ file: "a.md", name: "A" }] }), [], "learned is no field any more");
  assert.notDeepEqual(schemaProblems(doc, short, { state: "merged", reason: null, detail: merged.detail, at: merged.at }), [], "a list has no time");
  assert.notDeepEqual(schemaProblems(doc, short, { state: "merged", reason: null, detail: "x".repeat(141) }), [], "a list's detail is short");
  assert.notDeepEqual(schemaProblems(doc, agentView, { ...agentLearning, impact: { ...agentLearning.impact, after: { runs: 2 } } }), [], "a side has its time");
  // A run's cost is the cost read's all-in, never a second median here: the side is closed to it.
  assert.notDeepEqual(schemaProblems(doc, agentView, { ...agentLearning, impact: { ...agentLearning.impact, after: { runs: 2, median_duration_s: 1, median_cost_usd: 0.1 } } }), [], "median_cost_usd is no field any more");
});

test("what a person sees and controls of an agent's learning is learning/1: each route marked, its writes' 412 and 428, a refused draft's problems on the error, and precondition_required among the codes", async (t) => {
  const { doc } = await served(t);
  const routes = { "/agents/{agent_id}/learning": ["get"], "/agents/{agent_id}/learning/log": ["get"], "/agents/{agent_id}/learning/files/{file}": ["get"], "/agents/{agent_id}/learning/files/{file}/retire": ["post"], "/agents/{agent_id}/learning/files/{file}/approve": ["post"], "/agents/{agent_id}/learning/files/{file}/restore": ["post"], "/runs/{run_id}/learning": ["get"], "/runs/{run_id}/learning/diff": ["get"] };
  for (const [path, methods] of Object.entries(routes)) {
    for (const method of methods) assert.equal(doc.paths[path][method]["x-agentrun-serve"], "learning/1", `${method.toUpperCase()} ${path}`);
  }
  assert.equal(doc.paths["/agents/{agent_id}/learning/notes"], undefined, "no notes route");
  assert.equal(doc.paths["/agents/{agent_id}/learning/files/{file}"].put, undefined, "a person writes corrections.md alone, on its own route");
  const fileParam = doc.paths["/agents/{agent_id}/learning/files/{file}"].get.parameters.map((p) => p.$ref ? doc.components.parameters[p.$ref.split("/").pop()] : p).find((p) => p.name === "file");
  assert.doesNotMatch(fileParam.description, /on a read, `corrections\.md`/, "the file route reads a draft's files only; it answers corrections.md with 400");
  assert.match(fileParam.description, /learning\/corrections/, "the file route points corrections.md readers at its own route");
  for (const write of ["retire", "approve", "restore"].map((action) => doc.paths[`/agents/{agent_id}/learning/files/{file}/${action}`].post)) {
    assert.ok(["200", "400", "412", "428"].every((status) => write.responses[status]), write.operationId);
    assert.ok(write.responses["200"].headers.ETag, `${write.operationId} answers the README's ETag`);
  }
  const corrections = doc.paths["/agents/{agent_id}/learning/corrections"];
  assert.ok(corrections.get && corrections.put, "corrections.md is read and written whole");
  assert.ok(["200", "412", "422", "428"].every((status) => corrections.put.responses[status]), "a corrections write answers 412, 422 and 428");
  assert.ok(corrections.put.responses["200"].headers.ETag, "a corrections write answers its ETag");
  assert.equal(doc.components.schemas.ErrorBody.properties.problems["x-agentrun-serve"], "learning/1");
  assert.ok(doc.components.schemas.ErrorCode.enum.includes("precondition_required"));
  assert.ok(doc.info["x-agentrun-serve"].fields.includes("ErrorBody.problems") && doc.info["x-agentrun-serve"].fields.includes("ErrorCode.precondition_required"));
});

test("an agent's home is its own addition, home/1: its routes and capabilities.home marked and listed, beside the contract's packed home, and its answers meet the document", async (t) => {
  const { api, baseUrl, token, data } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const at = "/agents/{agent_id}/home/files";
  const files = doc.paths[at];
  const file = doc.paths[`${at}/{path}`];
  for (const [op, name] of [[files.get, "listHomeFiles"], [file.get, "readHomeFile"], [file.put, "writeHomeFile"], [file.delete, "deleteHomeFile"]]) {
    assert.deepEqual([op.operationId, op["x-agentrun-serve"]], [name, "home/1"]);
    assert.ok(op.responses["404"] && op.responses["401"], `${name} answers 401 and 404`);
  }
  assert.ok(file.put.responses["403"] && file.put.responses["413"] && file.delete.responses["403"], "a write answers 403, and a PUT 413");
  assert.equal(doc.paths["/agents/{agent_id}/home"], undefined, "the contract's packed home is not served here");
  assert.equal(doc.components.schemas.Capabilities.properties.home["x-agentrun-serve"], "home/1");
  assert.ok(doc.info["x-agentrun-serve"].fields.includes("Capabilities.home"));

  assert.equal((await api("POST", "/agents", agent("keeper"))).status, 201);
  const headers = { authorization: `Bearer ${token}` };
  const home = `${baseUrl}/agents/keeper/home/files`;
  const written = await fetch(`${home}/notes/a.md`, { method: "PUT", headers, body: "# A\n" });
  assert.equal(written.status, 200);
  const json = (op, status) => op.responses[status].content["application/json"].schema;
  assert.deepEqual(schemaProblems(doc, json(file.put, "200"), await written.json()), []);
  // A host-owned note, planted as the server would: learning lists as one entry of its own shape, the note not at all.
  await mkdir(join(agentHomeFolder(data, "keeper"), "learning"));
  await writeFile(join(agentHomeFolder(data, "keeper"), "learning", "l.md"), "learned");
  const listed = (await api("GET", "/agents/keeper/home/files")).body;
  assert.deepEqual(listed.files.map((f) => [f.path, f.host_owned]), [["learning", true], ["notes/a.md", undefined]]);
  assert.deepEqual(schemaProblems(doc, json(files.get, "200"), listed), []);
  // Each entry is exactly one of the two shapes: a file's entry is no host entry, and a host entry no file's.
  assert.notDeepEqual(schemaProblems(doc, json(files.get, "200"), { ...listed, files: [{ ...listed.files[1], host_owned: true }] }), []);
  const read = await (await fetch(`${home}/learning/l.md`, { headers })).json();
  assert.deepEqual([read.error.code, read.error.details], ["system_file_forbidden", { reason: "host_owned" }]);
  const forbidden = await (await fetch(`${home}/learning/l.md`, { method: "PUT", headers, body: "x" })).json();
  const shape = doc.components.schemas.ErrorBody.properties.details["x-agentrun-serve-details"]?.system_file_forbidden;
  assert.ok(shape, "the document gives system_file_forbidden's details");
  assert.deepEqual(schemaProblems(doc, shape, forbidden.error.details), [], JSON.stringify(forbidden.error));
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Error" }, forbidden), []);
});

test("a tool key's save documents every status it answers, 503 unavailable among them: a save still checking its key when the server closes keeps nothing", async (t) => {
  const { doc } = await served(t);
  const save = doc.paths["/settings/tool-keys/{key_id}"].put;
  // 403: the token, never the owner's session (secret-writes.ts), is refused a secret write.
  assert.deepEqual(Object.keys(save.responses).sort(), ["204", "400", "401", "403", "409", "415", "422", "429", "500", "503"]);
  assert.equal(save.responses["503"]?.$ref, "#/components/responses/Unavailable");
});

test("the served TimelineKind holds every kind the timeline declares, decision among them as decision-rows/1, and a decision row meets TimelineRow", async (t) => {
  const { doc } = await served(t);
  // The kinds as the timeline's built declaration has them, comments dropped: the rows this server serves are its.
  const declaration = await readFile(new URL("timeline.d.ts", import.meta.resolve("../dist/timeline/index.js")), "utf8");
  const union = /export type TimelineKind =([^;]+);/.exec(declaration.replace(/\/\*[\s\S]*?\*\//g, ""))?.[1] ?? "";
  const declared = [...union.matchAll(/"([a-z_]+)"/g)].map(([, kind]) => kind);
  assert.ok(declared.includes("decision") && declared.includes("usage"), `the timeline's kinds are read: ${declared}`);
  const kinds = doc.components.schemas.TimelineKind;
  assert.deepEqual([...kinds.enum].sort(), [...declared].sort(), "a client that validates rows against the document takes every kind this server serves");
  assert.equal(kinds["x-agentrun-serve"], "decision-rows/1");
  assert.ok(doc.info["x-agentrun-serve"].fields.includes("TimelineKind.decision"), "info names it among the marked properties");
  // A decision row as this server builds it, a batched sift with many sources, meets the served row: its kind and its caps.
  const answers = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`item_${i}`, { type: "noul", noul: 0.9 }]));
  const evidence = Array.from({ length: 100 }, (_, i) => ({ url: `https://example.org/filing/${i}?sig=${i}`, title: `Filing ${i}`, excerpts: [], scope: "call" }));
  const [row] = decisionRows([{ id: "d1", at: "2026-10-29T23:00:00.000Z", node: "sift_docs", kind: "sift", request: { index: 0, count: 1 }, status: "answered", answers, evidence, cost_usd: null }]);
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/TimelineRow" }, { ...row, seq: 0 }), []);
});

test("the not-metered counts are this server's own fields: TimelineUsage.not_metered and UsageLine.not_metered_calls, marked and listed; UsageLine.unpriced_runs is documented", async (t) => {
  const { baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  for (const [schema, field] of [["TimelineUsage", "not_metered"], ["UsageLine", "not_metered_calls"]]) {
    assert.deepEqual([doc.components.schemas[schema].properties[field]?.type, doc.components.schemas[schema].properties[field]?.["x-agentrun-serve"]], ["integer", "mcpservers/1"], `${schema}.${field}`);
    assert.ok(doc.info["x-agentrun-serve"].fields.includes(`${schema}.${field}`), `info lists ${schema}.${field}`);
  }
  assert.equal(doc.components.schemas.UsageLine.properties.unpriced_runs?.type, "integer");
});

test("GET /usage's compute_time meter is this server's own addition, computemeter/1: in the served Meter enum after tools and learning, the schema marked with it as the newest addition that widened it, and listed in info; a compute_time line meets UsageLine with dollars alone", async (t) => {
  const { baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const meter = doc.components.schemas.Meter;
  assert.deepEqual(meter.enum, [...VENDORED.components.schemas.Meter.enum, "tools", "learning", "compute_time"]);
  assert.equal(meter["x-agentrun-serve"], "computemeter/1");
  for (const value of ["tools", "learning", "compute_time"]) assert.ok(doc.info["x-agentrun-serve"].fields.includes(`Meter.${value}`), `info lists Meter.${value}`);
  const line = { group: "compute_time", meter: "compute_time", usd: 0.24, unpriced_runs: 0 };
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/UsageLine" }, line), []);
  assert.notDeepEqual(schemaProblems(doc, { $ref: "#/components/schemas/UsageLine" }, { ...line, meter: "compute" }), [], "a meter outside the enum is refused");
});

test("a run billed in credits is in the document as credits/1, for a host that bills that way: optional on Cost and the run's usage, beside a `credits` reason, and a dollar answer meets it as before", async (t) => {
  const { baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const cost = doc.components.schemas.Cost;
  const usage = doc.paths["/runs/{run_id}/usage"].get.responses["200"].content["application/json"].schema;
  for (const field of ["credits_charged", "credits_held"]) {
    for (const [name, schema] of [["Cost", cost], ["usage", usage]]) {
      assert.deepEqual([schema.properties[field]?.type, schema.properties[field]?.minimum, schema.properties[field]?.["x-agentrun-serve"]], ["integer", 0, "credits/1"], `${name}.${field}`);
      assert.ok(!schema.required.includes(field), `${name}.${field} is optional`);
    }
    assert.ok(doc.info["x-agentrun-serve"].fields.includes(`Cost.${field}`), `info lists Cost.${field}`);
  }
  assert.deepEqual(usage.properties.charge_state.enum, ["held", "settled", "released", null]);
  assert.ok(!usage.required.includes("charge_state"));
  assert.deepEqual(usage.properties.reason.enum, ["running", "settling", "not_booked", "credits", null]);
  const credit ={ usd: null, basis: "charge", charge_state: "held", cap_usd: null, credits_charged: 43, credits_held: 3 };
  const dollar = { usd: 0.25, basis: "charge", charge_state: "settled", cap_usd: 1 };
  for (const answer of [credit, dollar]) assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Cost" }, answer), [], JSON.stringify(answer));
  assert.notDeepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Cost" }, { ...credit, credits_held: -1 }), [], "a negative figure is refused");
  const unbooked = { run_id: "01a00000-0000-7000-8000-000000000000", ended_at: "2026-01-01T00:00:00.000Z", currency: "USD", total: null, lines: null, browser_sessions: null, browser_sends: null, computer_intervals: null, infra_usd: null, reason: "not_booked" };
  for (const answer of [unbooked, { ...unbooked, reason: "credits", credits_charged: 43, credits_held: 3, charge_state: "held" }]) assert.deepEqual(schemaProblems(doc, usage, answer), [], JSON.stringify(answer));
});

test("an ended run whose booking a host has not settled yet reads `settling` (runusage/10): no lines, `total.usd` null beside what is known so far; this server never answers it", async (t) => {
  const { baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const usage = doc.paths["/runs/{run_id}/usage"].get.responses["200"].content["application/json"].schema;
  assert.equal(usage.properties.reason["x-agentrun-serve"], "runusage/10");
  assert.match(usage.properties.reason.description, /This server never answers `settling`/);
  for (const field of ["total", "ended_at"]) assert.match(usage.properties[field].description, /`settling`/, `${field} says how it reads while settling`);
  const settling = { run_id: "01a00000-0000-7000-8000-000000000000", ended_at: "2026-01-01T00:00:00.000Z", currency: "USD", total: { usd: null, so_far_usd: 0, unpriced: 1 }, lines: null, browser_sessions: null, browser_sends: null, computer_intervals: null, infra_usd: null, reason: "settling" };
  assert.deepEqual(schemaProblems(doc, usage, settling), []);
});

test("what /usage and an agentic run's pause answer is in the document: the report's unpriced_runs, and 501 on pause and resume", async (t) => {
  const { api, baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const report = (await api("GET", "/usage")).body;
  assert.equal(typeof report.unpriced_runs, "number");
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Usage" }, report), []);
  for (const path of ["/runs/{run_id}/pause", "/runs/{run_id}/resume"]) assert.ok(doc.paths[path].post.responses["501"], `${path} documents 501`);
});

test("the agent create and update answers carry warnings, which the document now allows: A2", async (t) => {
  const { api, baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const created = await api("POST", "/agents", agent("qa-warnings", { harness: "claude-agent" }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.ok(Array.isArray(created.body.warnings) && created.body.warnings.some((w) => w.field === "definition.harness"), "POST /agents warns of a harness it does not run here");
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Agent" }, created.body), [], "the create answer, warnings included, meets Agent");
  const updated = await api("PUT", "/agents/qa-warnings/definition", { definition: { instructions: "Answer, again.", harness: "claude-agent" } });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.ok(Array.isArray(updated.body.warnings) && updated.body.warnings.some((w) => w.field === "definition.harness"), "PUT .../definition warns the same way");
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Agent" }, updated.body), [], "the commit answer, warnings included, meets Agent");
});

test("a workflow revision names no instructions, version, skills or tools, which the document now allows, and keeps the 422s instructions and workflow together or neither give: A4", async (t) => {
  const { api, baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const body = flowAgent("qa-workflow-fields");
  assert.deepEqual(body.definition.version ?? body.definition.skills ?? body.definition.tools, undefined, "the create names none of the three");
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/DefinitionInput" }, body.definition), [], "the create's definition meets DefinitionInput without instructions, version, skills or tools");
  const created = await api("POST", "/agents", body);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const read = await api("GET", "/agents/qa-workflow-fields");
  assert.equal(read.status, 200);
  assert.equal(read.body.definition.instructions, undefined, "a workflow revision's own answer has none");
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Agent" }, read.body), [], "the read answer, instructions absent, meets Agent");
  const both = await api("POST", "/agents", agent("qa-workflow-both", { workflow: body.definition.workflow }));
  assert.deepEqual([both.status, both.body.error.fields[0].field, both.body.error.fields[0].reason], [422, "definition.workflow", "not_allowed"], "instructions and workflow together are still refused");
  const neither = await api("POST", "/agents", { definition: { id: "qa-workflow-neither", name: "x" } });
  assert.deepEqual([neither.status, neither.body.error.fields[0].field, neither.body.error.fields[0].reason], [422, "definition.instructions", "missing"], "neither is still refused");
});

test("GET /agents documents archived, as GET /runs already does, and lists an archived agent by it: C1", async (t) => {
  const { api, baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const param = doc.paths["/agents"].get.parameters.find((p) => p.name === "archived");
  assert.ok(param, "GET /agents documents archived");
  assert.deepEqual([param.in, param.required, param.schema.type], ["query", false, "boolean"]);
  await made(api, agent("qa-archived"));
  assert.equal((await api("POST", "/agents/qa-archived/archive")).status, 200);
  const archived = await api("GET", "/agents?archived=true");
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.ok(archived.body.agents.some((a) => a.agent_id === "qa-archived"), "the archived agent is in the archived list");
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/AgentList" }, archived.body), []);
});

test("what this server always sends is required in the document: a run's revision, kind and archived_at, on a run and in a list, an agent's kind, revision, revisions and archived_at on every agent answer, its tools on its own route, and a trigger's zone and interval start, which a write may leave out", { timeout: 60_000 }, async (t) => {
  const { api, baseUrl } = await serve(t, { triggerClock: fakeClock("2026-10-31T12:00:00Z") });
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  for (const name of ["Run", "RunSummary"]) for (const field of RUN_FIELDS_SENT) assert.ok(doc.components.schemas[name].required.includes(field), `${name}.${field} is required`);
  await made(api, agent("nightly"));
  const runId = await started(api, "nightly");
  const run = (await api("GET", `/runs/${runId}`)).body;
  const listed = (await api("GET", "/runs")).body.runs.find((r) => r.run_id === runId);
  for (const [what, value] of [["a run", run], ["a list's run", listed]]) for (const field of RUN_FIELDS_SENT) assert.ok(value && field in value, `${what} holds ${field}`);

  // GET /agents/{agent_id} always holds the agent's tools, so its answer requires them; an answer without is not the document's.
  const agentAnswer = doc.paths["/agents/{agent_id}"].get.responses["200"].content["application/json"].schema;
  const agentRead = (await api("GET", "/agents/nightly")).body;
  assert.ok(Array.isArray(agentRead.tools), "an agent holds its tools");
  assert.deepEqual(schemaProblems(doc, agentAnswer, agentRead), [], JSON.stringify(agentRead));
  const { tools: _tools, ...toolless } = agentRead;
  assert.notDeepEqual(schemaProblems(doc, agentAnswer, toolless), [], "an agent without tools is not the document's");
  // An agent's own kind, revision, revisions and archived_at are on every agent answer: its read, a list's, and a write's.
  for (const field of AGENT_FIELDS_SENT) assert.ok(doc.components.schemas.Agent.required.includes(field), `Agent.${field} is required`);
  const listedAgent = (await api("GET", "/agents")).body.agents.find((a) => a.agent_id === "nightly");
  const written = await api("POST", "/agents", agent("weekly"));
  for (const [what, value] of [["an agent", agentRead], ["a list's agent", listedAgent], ["a create's answer", written.body]]) for (const field of AGENT_FIELDS_SENT) assert.ok(value && field in value, `${what} holds ${field}`);

  const answer = doc.paths["/triggers/{trigger_id}"].get.responses["200"].content["application/json"].schema;
  const write = doc.paths["/triggers"].post.requestBody.content["application/json"].schema;
  for (const [source, filled] of [[{ cron: "30 1 * * *" }, "timezone"], [{ every_s: 600 }, "start_at"]]) {
    // One name per trigger of an agent (the store's UNIQUE (agent_id, name)): each its own.
    const body = schedule("nightly", source, { name: `nightly ${filled}` });
    assert.deepEqual(schemaProblems(doc, write, body), [], `a write may leave ${filled} out`);
    const created = await api("POST", "/triggers", body);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(typeof created.body.source[filled], "string", `the server fills ${filled} in`);
    const read = (await api("GET", `/triggers/${created.body.id}`)).body;
    assert.deepEqual(schemaProblems(doc, answer, read), [], JSON.stringify(read));
    const { [filled]: _, ...without } = read.source;
    assert.notDeepEqual(schemaProblems(doc, answer, { ...read, source: without }), [], `an answer without ${filled} is not the document's`);
  }
});

test("every InputIssue reason the MCP registry sends is one the document's InputIssue lists (a URL's redirect among them)", async () => {
  const { openapiDocument } = await import("../dist/openapi.js");
  const listed = openapiDocument(() => undefined).components.schemas.InputIssue.properties.reason.enum;
  const sent = new Set();
  for (const file of ["mcp-probe.ts", "mcp-servers-store.ts", "mcp-private-hosts.ts"]) {
    for (const [, reason] of (await readFile(new URL(`../src/${file}`, import.meta.url), "utf8")).matchAll(/reason: "([a-z_]+)"/g)) sent.add(reason);
  }
  assert.ok(sent.has("redirect"), "the registry refuses a redirect with reason redirect");
  assert.deepEqual([...sent].filter((reason) => !listed.includes(reason)).sort(), []);
});

test("an MCP preview's tools are said to be the server's offer, not what the credential allows (a read-only token lists write tools too)", async (t) => {
  const { doc } = await served(t);
  const preview = doc.paths["/settings/mcp-servers/preview"].post;
  assert.match(MCP_PREVIEW_SCOPE, /not what this credential allows/);
  assert.match(MCP_PREVIEW_SCOPE, /refused by the MCP server/);
  assert.ok(preview.description.includes(MCP_PREVIEW_SCOPE), preview.description);
  assert.ok(preview.responses["200"].description.includes(MCP_PREVIEW_SCOPE), preview.responses["200"].description);
});

test("every operation says who it is for, from one table that names no other; only the owner's browser makes the browser-only ones", async (t) => {
  const { doc } = await served(t);
  const ops = operations(doc);
  const ids = ops.map(({ op }) => op.operationId);
  assert.deepEqual(ops.filter(({ op }) => !AUDIENCES.includes(op["x-agentrun-audience"])).map(({ op }) => op.operationId), [], "each has an audience of the four");
  assert.deepEqual(Object.keys(AUDIENCE).filter((id) => !ids.includes(id)), [], "the table names only operations the document has");
  assert.deepEqual(ops.filter(({ op }) => op["x-agentrun-audience"] === "operator").map(({ op }) => op.operationId), ["createMediaRun", "extendKeptComputer", "getLiveRunUsage", "getEmbeddedDevice", "listEmbeddedReservations", "listOwnedComputers", "withdrawOwnedComputers", "createOwnedPairing", "getOwnedComputer", "deleteOwnedComputer", "createEmbeddedPairing", "deleteEmbeddedDevice", "readSealedModelLogin", "writeSealedModelLogin", "deleteSealedModelLogin", "importWorkspaceDiskFolder", "switchWorkspaceDiskRuns", "quoteFalJob", "startScript", "answerScript", "stopScript"], "only the operator can start a media run, extend a kept computer, read live usage, manage devices, keep a sealed model login, import onto a workspace's disk, quote fal prices or answer the script protocol");
  for (const [id, reason] of Object.entries(BROWSER_ONLY)) {
    const { op } = ops.find(({ op }) => op.operationId === id) ?? {};
    assert.equal(op?.["x-agentrun-audience"], "owner", `${id} is the owner's`);
    assert.equal(op?.["x-agentrun-browser-only"], reason, `${id} says why only the console's session makes it`);
    // An API-only server has no owner and takes its backend's token on the routes it serves: a browser-only reason that
    // said every token is refused would hide a call that server's backend makes.
    if (API_ONLY_ROUTES.has(id)) assert.match(reason, /An API-only server has no owner: there its backend's own token/, `${id} says an API-only server's backend makes it`);
    else assert.doesNotMatch(reason, /API-only/, `${id} is not an API-only server's route`);
  }
  // The browser-only marks: the table's, and the four written on their own operations (an MCP sign-in's start, Connect
  // GitHub and its two returns).
  assert.deepEqual(ops.filter(({ op }) => typeof op["x-agentrun-browser-only"] === "string").map(({ op }) => op.operationId).sort(),
    [...Object.keys(BROWSER_ONLY), "connectGitHub", "gitHubCallback", "gitHubInstalled", "startMcpOAuth"].sort());
  // The protocols of other programs: the source connector, the SDK's and CLI learning's run reports, computers' drivers,
  // signed webhooks, the OAuth and GitHub returns and the health and liveness probes.
  for (const id of ["registerRemoteConnector", "pollRemoteConnector", "sdkRunEvents", "completeSdkRun", "startCliLearningRun", "pairComputer", "receiveEmbeddedEvent", "receiveBoardEvent", "attachComputer", "getComputerDaemon", "receiveHook", "receiveHook_github", "receiveHook_composio", "mcpOAuthCallback", "gitHubCallback", "getHealth", "getLive"]) {
    assert.equal(ops.find(({ op }) => op.operationId === id)?.op["x-agentrun-audience"], "machine", `${id} is a machine's`);
  }
});
