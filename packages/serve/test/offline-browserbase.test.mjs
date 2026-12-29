// The Browserbase fixture (fixtures/offline-browserbase.mjs) answers exactly the two requests a server with a test key
// makes (GET api.browserbase.com/v1/sessions, POST api.browserbase.com/v1/contexts) with Browserbase's 401, and refuses and
// notes everything else on browserbase.com and its subdomains: another method, another path, another host. Nothing here
// leaves this machine: each request below is answered or refused by the fixture itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { offlineBrowserbase } from "./fixtures/offline-browserbase.mjs";

const seen = offlineBrowserbase();
const outcome = async (url, init) => {
  try {
    return `answered ${(await fetch(url, init)).status}`;
  } catch (error) {
    return `refused: ${error.message}`;
  }
};

test("the two requests a test key makes are answered (401, counted); a near miss of either is refused and noted, each once", async () => {
  assert.equal(await outcome("https://api.browserbase.com/v1/sessions?status=RUNNING"), "answered 401");
  assert.equal(await outcome("https://api.browserbase.com/v1/contexts", { method: "POST" }), "answered 401");
  assert.equal(seen.answered, 2);
  const misses = [
    ["POST", "https://api.browserbase.com/v1/sessions"],
    ["GET", "https://api.browserbase.com/v1/contexts"],
    ["GET", "https://api.browserbase.com/v1/sessions/one-session"],
    ["DELETE", "https://api.browserbase.com/v1/contexts/one-context"],
    ["GET", "https://browserbase.com/v1/sessions"],
    ["GET", "https://connect.browserbase.com/v1/sessions"],
  ];
  for (const [method, url] of misses) assert.equal(await outcome(url, { method }), "refused: this test reaches nothing on browserbase.com", `${method} ${url}`);
  assert.equal(seen.answered, 2, "no near miss answered");
  assert.deepEqual(seen.refused, misses.map(([method, url]) => { const u = new URL(url); return `${method} ${u.hostname}${u.pathname}`; }));
});
