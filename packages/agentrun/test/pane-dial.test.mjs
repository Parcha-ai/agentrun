// The CLI's socket to the server's attach route: what `agentrun codex` pipes Codex's protocol through, and what a pane's
// handshake is probed on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dial } from "../lib/pane.mjs";

/** A socket stand-in: records the options it was made with and each setNoDelay. */
const fake = (made) => (options) => {
  const socket = { options, noDelay: [], setNoDelay(on = true) { this.noDelay.push(on); return this; } };
  made.push(socket);
  return socket;
};

test("dial turns Nagle off on the attach socket, plain or TLS, so each keystroke or frame leaves at once", () => {
  const made = [];
  const plain = dial(new URL("http://127.0.0.1:8080/v2"), { tcp: fake(made), tls: fake(made) });
  assert.equal(plain.ready, "connect");
  assert.deepEqual(made[0].options, { host: "127.0.0.1", port: 8080 });
  assert.deepEqual(made[0].noDelay, [true]);
  const secure = dial(new URL("https://agentrun.example/v2"), { tcp: fake(made), tls: fake(made) });
  assert.equal(secure.ready, "secureConnect");
  assert.deepEqual(made[1].options, { host: "agentrun.example", port: 443, servername: "agentrun.example" });
  assert.deepEqual(made[1].noDelay, [true]);
});
