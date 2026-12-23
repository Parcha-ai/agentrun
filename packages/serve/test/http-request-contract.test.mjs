import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { request } from "node:http";
import { test } from "node:test";
import { shedRead } from "../dist/http-read-admission.js";
import { listenFirst } from "../dist/listen-first.js";
import { answerHost } from "../dist/page.js";
import { requestReporting } from "../dist/request-reporting.js";
import { runTimelineRoute } from "../dist/routes/run-timeline.js";

function response() {
  return Object.assign(new EventEmitter(), {
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
  });
}

function hostAnswer(req) {
  const res = response();
  const moved = { from: "old.example", to: "https://new.example" };
  const handled = answerHost(req, res, moved, new Set(["localhost"]), (error) => {
    assert.equal(error.code, "forbidden");
    res.status = error.status;
  });
  assert.equal(handled, true);
  return res;
}

const earlier = (url, accept) => ({ url, method: "GET", headers: { host: "old.example", accept }, socket: {} });

test("the earlier address redirects only an unmodified console path and drops the query", () => {
  for (const url of [undefined, "/", "/?private?query"]) {
    const res = hostAnswer(earlier(url, "text/html"));
    assert.equal(res.status, 308);
    assert.equal(res.headers.location, "https://new.example/");
  }
  for (const url of ["/a/../", "/%3Fprivate", "//", "/#fragment"]) {
    assert.equal(hostAnswer(earlier(url, "text/html")).status, 403, url);
  }
  for (const [method, accept] of [["POST", "text/html"], ["GET", "text/plain"]]) {
    const req = { ...earlier("/", accept), method, get url() { assert.fail("unexpected path read"); } };
    assert.equal(hostAnswer(req).status, 403);
  }
});

test("the access line keeps the path as received up to the first question mark", () => {
  const lines = [];
  const deps = { log: (line) => lines.push(line), identity: () => ({}), stopping: new AbortController() };
  const { observeRequest } = requestReporting({ ...deps, quiet: false });
  for (const [url, expected] of [[undefined, "/"], ["/a/../b//%3F#part?private?more", "/a/../b//%3F#part"]]) {
    const req = { method: "GET", url };
    const res = response();
    res.statusCode = 200;
    observeRequest(req, res, "req_test");
    req.url = "/later";
    res.emit("finish");
    const line = lines.pop();
    assert.equal(line.match(/ path=(\S+)/)[1], expected);
    assert.doesNotMatch(line, /private/);
  }
  const quiet = requestReporting({ ...deps, quiet: true });
  quiet.observeRequest({ get url() { assert.fail("quiet request read its path"); } }, response(), "req_quiet");
});

test("warming and ready browser decisions share HTML boundaries, including a zero quality", async (t) => {
  const host = "127.0.0.1";
  const server = await listenFirst({ host, port: 0, data: ".", env: {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  function warming(path, accept, method = "GET") {
    return new Promise((resolve, reject) => {
      const headers = accept === undefined ? {} : { accept };
      request({ host, port, path, method, headers, agent: false }, (res) => {
        res.on("error", reject).on("end", () => resolve([res.statusCode, res.headers["content-type"]]));
        res.resume();
      }).on("error", reject).end();
    });
  }

  const html = "text/html; charset=utf-8";
  const json = "application/json";
  for (const [accept, browser] of [
    ["application/json, TEXT/HTML", true], ["text/html;q=0", true],
    ["xtext/html", false], ["text/html2", false], [undefined, false],
  ]) {
    assert.deepEqual(await warming("/?private", accept), [503, browser ? html : json], accept);
    assert.equal(hostAnswer(earlier("/", accept)).status, browser ? 308 : 403, accept);
    const refused = hostAnswer({ headers: { host: "other.example", accept }, socket: {} });
    assert.equal(refused.status, 403);
    assert.equal(refused.headers?.["content-type"], browser ? html : undefined, accept);
  }
  assert.deepEqual(await warming("/v2/live?one?two", "text/html"), [200, json]);
  assert.deepEqual(await warming("/a/../v2/live", "text/html"), [503, html]);
  assert.deepEqual(await warming("/v2/live%3Fone", "text/html"), [503, json]);
  assert.deepEqual(await warming("/", "text/html", "POST"), [503, json]);
});

function counted(req, url, operation) {
  const counts = [];
  const shed = { admit(_lane, count) { counts.push(count); return { release() {} }; } };
  shedRead(shed, req, response(), operation, url, { keyIdFor: () => "key" });
  assert.equal(counts.length, 1);
  return counts[0];
}

test("admission and timeline agree on a case-sensitive event-stream substring", async () => {
  const json = '{"final":true}';
  const timeline = runTimelineRoute({ keptAnswers: { read: async () => json } });
  const url = new URL("http://localhost/v2/runs/run/timeline");
  for (const [accept, stream] of [
    ["application/json, text/event-stream", true], ["text/event-stream;q=0", true],
    ["xtext/event-streaming", true], ["TEXT/EVENT-STREAM", false], [undefined, false],
  ]) {
    // An invalid cursor identifies the streaming branch without opening a live stream.
    const req = { headers: { accept, "last-event-id": "invalid" } };
    assert.equal(counted(req, url, "getTimeline"), !stream, accept);
    const res = response();
    const answer = timeline(req, res, url, "run", true);
    if (stream) {
      await assert.rejects(answer, { status: 400, code: "bad_request", message: "Last-Event-ID is a change number" });
    } else {
      await assert.doesNotReject(answer, "a JSON request ignores Last-Event-ID");
      assert.deepEqual([res.status, res.headers["content-type"], res.body], [200, "application/json", json]);
    }
  }
});

test("only waiting reads inspect Accept and timeline parameters are checked first", async () => {
  const url = new URL("http://localhost/?wait_ms=1");
  assert.equal(counted({ headers: {} }, url, "getTimeline"), false);
  const req = { headers: { get accept() { assert.fail("unexpected Accept read"); } } };
  assert.equal(counted(req, url, "getRun"), true);
  url.searchParams.set("calls", "none");
  await assert.rejects(runTimelineRoute({})(req, response(), url, "run", true),
    { status: 400, code: "bad_request", message: "calls is whole, or absent" });
});

test("a request is named by its method and its route's template once routed, and by no path before", () => {
  const { markRoute, routeLabel } = requestReporting({ quiet: true, stopping: new AbortController(), identity: () => ({}) });
  const req = { method: "GET", url: "/v2/runs/private-word?q=private-word" };
  assert.equal(routeLabel(req), "GET other");
  markRoute(req, "getRun", "/v2/runs/{run_id}");
  assert.equal(routeLabel(req), "GET /v2/runs/{run_id}");
  // The addresses answered before the route table, which mark no route.
  for (const [url, route] of [
    ["/v2/files/private-word/content", "/v2/files/{file_id}/content"],
    ["/v2/runs/private-word/computer/live/private-word", "/v2/runs/{run_id}/computer/live/{...path}"],
    ["/share/private-word", "/share/{...path}"],
    ["/private-word", "other"],
  ]) assert.equal(routeLabel({ method: "GET", url }), `GET ${route}`);
});
