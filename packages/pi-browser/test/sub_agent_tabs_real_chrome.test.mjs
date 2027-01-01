// A sub-agent's tab (BrowserExtensionOptions.caller) on a real Chrome (CHROME_PATH, or /usr/bin/google-chrome; skipped
// without one, failed instead under AGENTRUN_REQUIRE_LOCAL_CHROME=1): what the fake one cannot say.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { cdpCall } from "../dist/core/cdp-call.js";
import { cdpProvider } from "../dist/providers/cdp.js";
import { CHROME, NO_CHROME } from "./fixtures/local-chrome.mjs";
import { scratch } from "./fixtures/scratch.mjs";
import { POLICY, tabsRun, until } from "./fixtures/tabs-run.mjs";

const PAGES = {
  "/posts": `<title>waiting</title><script>fetch('/send', { method: 'POST', body: 'x' }).then(() => { document.title = 'sent'; }, () => { document.title = 'refused'; });</script>`,
  "/links": `<title>Links</title><a href="/next" target="_blank" rel="noopener">Elsewhere</a>`,
  "/next": `<title>Next</title><p>next</p>`,
};

async function rig(t, { policy = {}, decisions } = {}) {
  const hits = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      res.setHeader("content-type", "text/html");
      res.end(PAGES[req.url] ?? "ok");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }), { timeout: 30_000 });
  const site = { url: `http://127.0.0.1:${server.address().port}`, hits, seen: (hit) => hits.filter((one) => one === hit).length };
  const real = cdpProvider({ chrome: { executablePath: CHROME, profileRoot: await scratch(t, "tabs-", "/tmp"), args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"] } });
  let devtools;
  const provider = Object.assign(Object.create(real), { attach: async (ref, signal) => {
    const target = await real.attach(ref, signal);
    devtools = target.sdkCdpUrl;
    return target;
  } });
  const run = await tabsRun(t, { provider, policy: { ...POLICY, ...policy }, extension: decisions ? { decisions } : {} });
  t.after(async () => {
    await run.browser.release(run.root, "close", ctx).catch(() => undefined);
    await run.close();
  }, { timeout: 30_000 });
  const goto = (who, path) => run.ok(who, "run", { actions: [{ op: "goto", url: `${site.url}${path}` }] });
  const targets = async () => {
    const answer = await cdpCall(devtools, "Target.getTargets");
    answer.close();
    return answer.result.targetInfos.filter((target) => target.type === "page");
  };
  const tabsOf = async (who) => (await run.state()).sessions[0].callers?.[who]?.tabs ?? [];
  return { ...run, site, goto, targets, tabsOf, started: () => devtools !== undefined };
}

for (const actions of ["deny", "ask"]) {
  test(`real Chrome, actions "${actions}": what a page sends from a sub-agent's new window on its first load is refused, as in the lead's tab`, { skip: NO_CHROME, timeout: 90_000 }, async (t) => {
    const asked = [];
    const run = await rig(t, { policy: { actions }, decisions: { approveEffect: async (request) => { asked.push(request.path); return false; } } });
    for (const who of ["lead", "A"]) {
      await run.goto(who, "/posts");
      assert.ok(await until(async () => /refused/.test(await run.ok(who, "browser_read", { what: "title" })), 15_000), `${who}'s page was refused its send`);
    }
    assert.equal((await run.tabsOf("A")).length, 1, "A browsed in a tab of its own");
    assert.equal(run.site.seen("GET /posts"), 2);
    assert.equal(run.site.seen("POST /send"), 0, "neither send left the browser");
    if (actions === "ask") assert.deepEqual(asked, ["/send", "/send"], "each was held and asked about");
  });
}

// A local Chrome enforces no list, so a session with one is not started at all: for the sub-agent as for the lead.
test("real Chrome, a navigation allow list: a sub-agent's first goto is refused as the lead's is, and nothing is requested", { skip: NO_CHROME, timeout: 60_000 }, async (t) => {
  const run = await rig(t, { policy: { navigation: { allow: ["127.0.0.1"] } } });
  for (const who of ["lead", "A"]) {
    const out = await run.call(who, "run", { actions: [{ op: "goto", url: `${run.site.url}/posts` }] });
    assert.equal(out.isError, true, `${who}: ${out.text}`);
    assert.match(out.text, /navigation\.allow/);
  }
  assert.deepEqual(run.site.hits, []);
  assert.equal(run.started(), false);
});

test("real Chrome: a tab a sub-agent's click opens with rel=noopener is that sub-agent's, and its end closes it", { skip: NO_CHROME, timeout: 60_000 }, async (t) => {
  const run = await rig(t);
  await run.goto("lead", "/links");
  await run.goto("A", "/links");
  const id = /\[([0-9]+-[0-9]+)\] link "Elsewhere"/.exec(await run.ok("A", "snapshot"))?.[1];
  assert.ok(id, "A's snapshot shows the link");
  await run.ok("A", "run", { actions: [{ op: "click", id }] });
  const opened = await until(async () => (await run.targets()).find((target) => target.url === `${run.site.url}/next`), 15_000);
  assert.ok(opened, "the tab opened");
  t.diagnostic(`the browser says of it: openerId ${opened.openerId ?? "none"}, canAccessOpener ${opened.canAccessOpener}`);
  // A read after it, so the record holds the tab though the browser showed it late.
  await run.ok("A", "browser_read", { what: "url" });
  assert.ok((await run.tabsOf("A")).includes(opened.targetId), "it is A's");
  await run.browser.endCaller(run.root, "A", ctx);
  assert.ok(await until(async () => !(await run.targets()).some((target) => target.url === `${run.site.url}/next`), 15_000), "A's end closes it");
});
