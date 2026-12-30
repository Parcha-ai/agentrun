// merchant-risk, a bundled decision-workflow package: its tiers, each chosen (helpers: template-decision-support.mjs).
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scratch, serve, withEnv } from "./support.mjs";
import { fauxTable, fauxWeb, runOf, standIn } from "./template-decision-support.mjs";

/** The invented merchants' home pages (merchant-risk's examples), each host's text; any other host is unknown. */
const MERCHANT_PAGES = {
  "kettlewick-roasters.example": "Kettlewick Roasters. Single-origin coffee beans, roasted weekly. Brewing gear and gift boxes.",
  "fernhollow-botanicals.example": "Fernhollow Botanicals. Full-spectrum CBD oils, hemp gummies and balms. Shipped nationwide.",
  "luxeparade-outlet.example": "Luxeparade Outlet. Mirror-quality designer handbags and watches at 90% off retail.",
};

// merchant-risk's tiers, each chosen: Jev's and Parallel's answers come from a table keyed on the merchant's name
// (fauxTable), its page from the fake network on the kernel fetch. A coffee roaster with clear answers is approved in
// 5499; restricted goods on the page (0.9, past the 0.6 line) send a CBD shop to a person for enhanced due diligence;
// prohibited goods on the page (0.95, past the 0.8 line) decline a replica shop; a page no one can read goes to a person.
test("merchant-risk: a low-risk merchant is approved, a restricted one sent to enhanced due diligence, a prohibited one declined, and an unreadable page sent to a person", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const clear = { advertises_prohibited: 0.05, advertises_restricted: 0.05, sells_prohibited: 0.05, risk_level: { choice: "low", confidence: 0.85 } };
  const fauxDecider = fauxTable(dir, {
    "Kettlewick Roasters": { ...clear, pick: { choice: "item_1", confidence: 0.9 } },
    "Fernhollow Botanicals": { ...clear, advertises_restricted: 0.9, pick: { choice: "item_15", confidence: 0.8 } },
    "Luxeparade Outlet": { ...clear, advertises_prohibited: 0.95, pick: { choice: "item_6", confidence: 0.8 } },
  });
  withEnv(t, { TYPESAFE_API_KEY: standIn(), PARALLEL_API_KEY: standIn(), AGENTRUN_SMOKE_DECISION_MS: "0", AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "0" }, ["OPENROUTER_API_KEY", "FIRECRAWL_API_KEY"]);
  const server = await serve(t, { fauxJev: fauxDecider, fauxParallel: fauxDecider, fauxWeb: fauxWeb(dir, MERCHANT_PAGES) });
  assert.equal((await server.api("PUT", "/settings/tools", { web_fetch: { provider: "kernel" } })).status, 200);
  const applied = await server.api("POST", "/templates/merchant-risk/apply", { parameters: {} });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const decided = async (merchant_name, host) => {
    const run = await runOf(server, applied.body.agent_id, { merchant_name, url: `https://${host}/` }, dir, merchant_name);
    assert.equal(run.status, "completed", `${merchant_name}: ${JSON.stringify(run.error)}`);
    return run;
  };
  const decision = ({ result }) => [result.output.decision, result.output.tier, result.output.mcc, result.output.reasons];
  assert.deepEqual(decision(await decided("Kettlewick Roasters", "kettlewick-roasters.example")), ["approve", "low", "5499", []]);
  const edd = await decided("Fernhollow Botanicals", "fernhollow-botanicals.example");
  assert.equal(edd.result?.output ?? null, null, "a merchant sent to a person has no decision");
  assert.deepEqual([edd.review?.kind, edd.review?.node], ["merchant_review", "enhanced_due_diligence"]);
  assert.match(edd.review.reason, /Fernhollow Botanicals \(MCC 5999\): the page offers restricted products \(P\(yes\) 0\.90\)$/);
  assert.deepEqual(decision(await decided("Luxeparade Outlet", "luxeparade-outlet.example")), ["decline", "high", "5948", ["the page offers prohibited goods (P(yes) 0.95)"]]);
  const unread = await decided("Nowhere Goods", "nowhere-goods.example");
  assert.deepEqual([unread.review?.kind, unread.review?.node], ["merchant_review", "site_unreadable"]);
});

// A home page given as a bare domain is read over https; a URL keeps its scheme; what is no address gets none, so it is
// never fetched and goes to a person as given.
test("merchant-risk: a merchant's page given as a bare domain is read with https:// before it", { timeout: 240_000 }, async (t) => {
  const dir = await scratch(t);
  const clear = { advertises_prohibited: 0.05, advertises_restricted: 0.05, sells_prohibited: 0.05, risk_level: { choice: "low", confidence: 0.85 }, pick: { choice: "item_1", confidence: 0.9 } };
  const fauxDecider = fauxTable(dir, { "Kettlewick Roasters": clear });
  // Every path of the one known host is its page; each URL fetched is written down.
  const fetched = join(dir, "fetched.txt");
  writeFileSync(join(dir, "any-path-web.mjs"), `import { appendFileSync } from "node:fs";
export default () => ({
  lookup: async () => ["93.184.216.34"],
  fetchImpl: async (url) => {
    if (url.pathname !== "/robots.txt") appendFileSync(${JSON.stringify(fetched)}, url.href + "\\n");
    return url.pathname === "/robots.txt" ? new Response("", { status: 404 })
      : new Response("<html><head><title>Kettlewick</title></head><body><p>Kettlewick Roasters. Coffee beans, roasted weekly.</p></body></html>", { status: 200, headers: { "content-type": "text/html" } });
  },
});
`);
  withEnv(t, { TYPESAFE_API_KEY: standIn(), PARALLEL_API_KEY: standIn(), AGENTRUN_SMOKE_DECISION_MS: "0", AGENTRUN_FAUX_SYSTEM_ONE_DELAY_MS: "0" }, ["OPENROUTER_API_KEY", "FIRECRAWL_API_KEY"]);
  const server = await serve(t, { fauxJev: fauxDecider, fauxParallel: fauxDecider, fauxWeb: join(dir, "any-path-web.mjs") });
  assert.equal((await server.api("PUT", "/settings/tools", { web_fetch: { provider: "kernel" } })).status, 200);
  const applied = await server.api("POST", "/templates/merchant-risk/apply", { parameters: {} });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const run = (url) => runOf(server, applied.body.agent_id, { merchant_name: "Kettlewick Roasters", url }, dir, url);
  for (const [given, read] of [
    ["kettlewick.example", "https://kettlewick.example/"],
    ["www.kettlewick.example/shop", "https://www.kettlewick.example/shop"],
    ["https://kettlewick.example/b", "https://kettlewick.example/b"],
    ["http://kettlewick.example/c", "http://kettlewick.example/c"],
  ]) {
    writeFileSync(fetched, "");
    const done = await run(given);
    assert.equal(done.result?.output?.decision, "approve", `${given}: ${JSON.stringify(done.review ?? done.error)}`);
    assert.equal(readFileSync(fetched, "utf8"), `${read}\n`, given);
  }
  for (const given of ["a coffee roaster in Leeds", "javascript:alert(1)", "owner@kettlewick.example"]) {
    writeFileSync(fetched, "");
    const done = await run(given);
    assert.deepEqual([done.review?.node, readFileSync(fetched, "utf8")], ["site_unreadable", ""], given);
    assert.ok(done.review.reason.includes(`its page at ${given} could not be read`), done.review.reason);
  }
});
