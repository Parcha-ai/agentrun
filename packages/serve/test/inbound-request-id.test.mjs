// A request's id (X-Request-Id, and `request_id` in its error): the caller's own X-Request-Id where it sent one this
// server takes (letters, digits, `_` and `-`, at most 64: a proxy's UUID), so the id in the header and the one the error
// names are the same id the caller sent; else one this server makes, `req_` and 16 hex digits, as before.
import assert from "node:assert/strict";
import { connect } from "node:net";
import { test } from "node:test";
import { requestIdOf } from "../dist/listen-first.js";
import { serve } from "./support.mjs";

const MINTED = /^req_[0-9a-f]{16}$/;
const PROXY_ID = "408d2884-5612-4a2a-9ef6-82375df909c7";

test("requestIdOf adopts one X-Request-Id of letters, digits, _ and -, up to 64, and makes a req_ id for any other", () => {
  const of = (sent) => requestIdOf({ headers: sent === undefined ? {} : { "x-request-id": sent } });
  for (const kept of [PROXY_ID, "req_0123456789abcdef", "A", "a".repeat(64)]) assert.equal(of(kept), kept, kept);
  for (const replaced of [undefined, "", "has space", "a".repeat(65), "tab\there", "dot.ted", "é", `${PROXY_ID}, second`]) {
    assert.match(of(replaced), MINTED, JSON.stringify(replaced));
  }
  assert.notEqual(of(undefined), of(undefined), "a new id each time");
});

test("an inbound X-Request-Id this server takes is the answer's X-Request-Id and its error's request_id; another is replaced by a req_ id, as is none", { timeout: 60_000 }, async (t) => {
  const { baseUrl, token } = await serve(t, { runner: false });
  /** GET `path` with `id` as its X-Request-Id (none when undefined), with the token or without: the answer's status, its
   *  X-Request-Id and its error's request_id. */
  const ask = async (path, id, { authorized = true } = {}) => {
    const answer = await fetch(`${baseUrl}${path}`, { headers: { ...(authorized ? { authorization: `Bearer ${token}` } : {}), ...(id === undefined ? {} : { "x-request-id": id }) } });
    const body = await answer.json();
    return { status: answer.status, header: answer.headers.get("x-request-id"), body: body.error?.request_id };
  };

  /** GET `path` over a socket of its own with the X-Request-Id header sent once per value in `ids` (fetch would join
   *  them before they leave): the answer's X-Request-Id and its error's request_id. */
  const askRepeated = (path, ids) => new Promise((resolve, reject) => {
    const { hostname, port, host } = new URL(baseUrl);
    const socket = connect(Number(port), hostname);
    let raw = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { raw += chunk; });
    socket.on("error", reject);
    socket.on("end", () => {
      const [head, ...rest] = raw.split("\r\n\r\n");
      const header = /^x-request-id: (.*)$/im.exec(head)?.[1];
      const text = rest.join("\r\n\r\n");
      // The body may come chunked: its JSON is the text from the first { to the last }.
      const body = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
      resolve({ status: Number(head.split(" ")[1]), header, body: body.error?.request_id });
    });
    socket.write([`GET ${path} HTTP/1.1`, `Host: ${host}`, `Authorization: Bearer ${token}`, ...ids.map((id) => `X-Request-Id: ${id}`), "Connection: close", "", ""].join("\r\n"));
  });

  // Sent twice, even the same safe id twice, the header reaches the server as one joined value, which is never adopted.
  for (const ids of [[PROXY_ID, "second"], [PROXY_ID, PROXY_ID]]) {
    const twice = await askRepeated("/agents/nobody", ids);
    assert.equal(twice.status, 404);
    assert.match(twice.header ?? "", MINTED, ids.join(" + "));
    assert.equal(twice.body, twice.header, "the error names the id in the header");
  }

  for (const authorized of [true, false]) {
    const status = authorized ? 404 : 401;
    const kept = await ask("/agents/nobody", PROXY_ID, { authorized });
    assert.deepEqual(kept, { status, header: PROXY_ID, body: PROXY_ID }, `the caller's id, ${status}`);

    for (const sent of ["has space", "a".repeat(65), undefined]) {
      const made = await ask("/agents/nobody", sent, { authorized });
      assert.equal(made.status, status);
      assert.match(made.header ?? "", MINTED, `${JSON.stringify(sent)}, ${status}`);
      assert.equal(made.body, made.header, "the error names the id in the header");
    }
  }
});
