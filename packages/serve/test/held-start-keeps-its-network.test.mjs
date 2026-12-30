// A held computer's start tries its providers in turn, each try a run of its own (computers-held.ts). Every try keeps the
// network rule the start began with, or a stricter one: what both that rule and the server's own allow, none where they
// share nothing. Over HTTP on a --faux server that is started again with another AGENTRUN_BOX_ALLOW before the start's
// second try, with the first provider failing; the computer is the fixture's, so the rule is read from each try's launch.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { claimSeam, tableNow } from "./computers-held-fixture.mjs";
import { scratch, serve, withEnv } from "./support.mjs";

const { boxAllowBoth, DEFAULT_BOX_ALLOW } = await import("../dist/box-settings.js");

const setAllow = (value) => (value === undefined ? delete process.env.AGENTRUN_BOX_ALLOW : (process.env.AGENTRUN_BOX_ALLOW = value));

/** A desktop's start on a server whose setting is `before`, its first try failing, read to its end on a server over the
 *  same store whose setting is `after`: what the start answered, what the read answered, and each try's launch. */
async function started(t, before, after) {
  withEnv(t, { AGENTRUN_BOX_ALLOW: before });
  setAllow(before);
  const seam = claimSeam(await scratch(t));
  const launches = [];
  let asked;
  const firstAsked = new Promise((resolve) => (asked = resolve));
  let fail;
  const failed = new Promise((_, reject) => (fail = () => reject(new Error("the first provider failed"))));
  failed.catch(() => {});
  const computerForClaim = async (launch, store) => {
    const setting = launch.computer ?? (await store.agents.revision(launch.revisionId))?.body?.computer;
    const { body } = await store.runs.launch(launch.runId);
    launches.push({ provider: setting.provider, allow: body.box_allow, set: body.box_allow_set === true });
    if (setting.provider !== "faux-dial") return seam.computerForClaim(launch, store);
    asked();
    return failed;
  };
  const data = join(await scratch(t), "agents");
  const boot = () => serve(t, { data, mcpRouteTable: tableNow(), computerForClaim });
  const server = await boot();
  const start = await server.api("POST", "/computers/held", { kind: "desktop", wait: false });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await firstAsked;
  fail();
  await server.stop();
  setAllow(after);
  const again = await boot();
  let read;
  for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 50))) {
    read = await again.api("GET", `/computers/held/${start.body.id}`);
    if (read.status !== 202) break;
  }
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.provider, "faux-desktop");
  await again.api("DELETE", `/computers/held/${start.body.id}`);
  return { start: start.body.network, read: read.body.network, last: launches.findLast((one) => one.provider === "faux-desktop") };
}

const NONE = { mode: "none", managed_by: "server" };
const only = (...hosts) => ({ mode: "allow", managed_by: "server", hosts });

for (const { name, before, after, began, kept } of [
  { name: "none, then a list: none", before: "none", after: "pypi.org", began: NONE, kept: NONE },
  { name: "none, then unset: none", before: "none", after: undefined, began: NONE, kept: NONE },
  { name: "a list, then none: none", before: "pypi.org", after: "none", began: only("pypi.org"), kept: NONE },
  { name: "two lists: what both name", before: "pypi.org,example.com", after: "example.com,example.org", began: only("example.com", "pypi.org"), kept: only("example.com") },
  { name: "two lists that share no host: none", before: "pypi.org", after: "example.org", began: only("pypi.org"), kept: NONE },
  { name: "the same list: that list", before: "pypi.org", after: "pypi.org", began: only("pypi.org"), kept: only("pypi.org") },
])
  test(`a held start's later try, ${name}`, { timeout: 120_000 }, async (t) => {
    const { start, read, last } = await started(t, before, after);
    assert.deepEqual(start, began);
    assert.deepEqual(read, kept);
    assert.deepEqual(last, { provider: "faux-desktop", allow: kept.mode === "none" ? "none" : kept.hosts, set: true });
  });

test("a held start under the server's own default list, then a list: held to the list", { timeout: 120_000 }, async (t) => {
  const { start, read, last } = await started(t, undefined, "pypi.org");
  assert.deepEqual(start, only(...[...DEFAULT_BOX_ALLOW].sort()));
  assert.deepEqual(read, only("pypi.org"));
  assert.deepEqual(last, { provider: "faux-desktop", allow: ["pypi.org"], set: true });
});

test("what two rules both allow", () => {
  assert.equal(boxAllowBoth("none", ["a.com"]), "none");
  assert.equal(boxAllowBoth(["a.com"], "none"), "none");
  assert.equal(boxAllowBoth(["a.com"], ["b.com"]), "none");
  assert.deepEqual(boxAllowBoth(["a.com", "b.com"], ["b.com", "c.com"]), ["b.com"]);
  // A wildcard names every host under it, not the bare host itself, nor one that only ends in the same letters.
  assert.deepEqual(boxAllowBoth(["*.a.com"], ["x.a.com", "a.com", "xa.com"]), ["x.a.com"]);
  assert.deepEqual(boxAllowBoth(["x.a.com"], ["*.a.com"]), ["x.a.com"]);
  assert.deepEqual(boxAllowBoth(["*.a.com"], ["*.x.a.com"]), ["*.x.a.com"]);
  assert.deepEqual(boxAllowBoth(["*.a.com"], ["*.a.com"]), ["*.a.com"]);
});
