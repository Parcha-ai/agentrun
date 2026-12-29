// A call's `after` only narrows the time filter a server sets for Firecrawl (its `tbs` setting), never widens it. The
// setting's earliest day is read from it: qdr's past hour, day, week, month or year counted back from now and floored
// to the UTC day, or cdr's cd_min. A later `after` replaces that start, keeping cd_max and every other part (sbd:1); an
// earlier one, or a setting no start is read from, leaves the setting as it is.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as web from "./fixtures/web-entries.mjs";
import { firecrawlSearchBody } from "../dist/providers/firecrawl.js";
import { keyedServer, ok } from "./fixtures/fake-keyed.mjs";

const NOW = Date.parse("2026-12-13T15:00:00.000Z");
const tbs = (setting, after, now = NOW) => firecrawlSearchBody("q", 4, setting === undefined ? {} : { tbs: setting }, after, now).tbs;

test("qdr:w and an after earlier than its week: the server's tbs goes out as it is", () => {
  assert.equal(tbs("qdr:w", "2026-12-01"), "qdr:w");
  assert.equal(tbs("qdr:w", "2026-12-06"), "qdr:w", "the week's first day itself narrows nothing");
});

test("qdr:w and an after inside its week: cd_min is the after", () => {
  assert.equal(tbs("qdr:w", "2026-12-11"), "cdr:1,cd_min:12/11/2026");
  assert.equal(tbs("qdr:w", "2026-12-07"), "cdr:1,cd_min:12/7/2026");
});

test("each qdr period's start is now less the period, floored to the UTC day", () => {
  const near = Date.parse("2026-12-13T00:30:00.000Z");
  assert.equal(tbs("qdr:h", "2026-12-12", near), "qdr:h", "an hour back from 00:30 is the 12th");
  assert.equal(tbs("qdr:h", "2026-12-13", near), "cdr:1,cd_min:12/13/2026");
  assert.equal(tbs("qdr:d", "2026-12-12"), "qdr:d");
  assert.equal(tbs("qdr:d", "2026-12-13"), "cdr:1,cd_min:12/13/2026");
  assert.equal(tbs("qdr:m", "2026-11-13"), "qdr:m");
  assert.equal(tbs("qdr:m", "2026-11-14"), "cdr:1,cd_min:11/14/2026");
  assert.equal(tbs("qdr:y", "2025-12-13"), "qdr:y");
  assert.equal(tbs("qdr:y", "2025-12-14"), "cdr:1,cd_min:12/14/2025");
  const monthEnd = Date.parse("2026-03-31T12:00:00.000Z");
  assert.equal(tbs("qdr:m", "2026-02-28", monthEnd), "qdr:m", "a month back from March 31 is February's last day");
  assert.equal(tbs("qdr:m", "2026-03-01", monthEnd), "cdr:1,cd_min:3/1/2026");
});

test("cdr with cd_min and cd_max: a later after replaces cd_min and keeps cd_max; an earlier one leaves it as it is", () => {
  assert.equal(tbs("cdr:1,cd_min:12/1/2026,cd_max:12/31/2026", "2026-12-11"), "cdr:1,cd_min:12/11/2026,cd_max:12/31/2026");
  assert.equal(tbs("cdr:1,cd_min:12/01/2026,cd_max:12/31/2026", "2026-12-11"), "cdr:1,cd_min:12/11/2026,cd_max:12/31/2026", "MM/DD/YYYY read as M/D/YYYY");
  assert.equal(tbs("cdr:1,cd_min:12/1/2026,cd_max:12/31/2026", "2026-11-15"), "cdr:1,cd_min:12/1/2026,cd_max:12/31/2026");
  assert.equal(tbs("cdr:1,cd_min:12/1/2026", "2026-12-11"), "cdr:1,cd_min:12/11/2026");
});

test("the server's other parts survive a narrowed window: sbd:1 beside qdr or cdr", () => {
  assert.equal(tbs("sbd:1,qdr:w", "2026-12-11"), "sbd:1,cdr:1,cd_min:12/11/2026");
  assert.equal(tbs("qdr:w,sbd:1", "2026-12-11"), "sbd:1,cdr:1,cd_min:12/11/2026");
  assert.equal(tbs("sbd:1,qdr:w", "2026-12-01"), "sbd:1,qdr:w", "not narrowed: as it is");
  assert.equal(tbs("sbd:1,cdr:1,cd_min:12/1/2026,cd_max:12/31/2026", "2026-12-11"), "sbd:1,cdr:1,cd_min:12/11/2026,cd_max:12/31/2026");
  assert.equal(tbs("sbd:1", "2026-12-11"), "sbd:1,cdr:1,cd_min:12/11/2026", "a setting with no window has no start to widen");
});

test("a server tbs no start is read from goes out as it is, whatever the after", () => {
  for (const setting of ["qdr:d3", "qdr:x", "cdr:1,cd_max:12/31/2026", "cdr:1,cd_min:13/45/2026", "cdr:1,cd_min:2/30/2026", "cd_min:12/1/2026", "qdr:w,cdr:1,cd_min:12/1/2026", "qdr:w,qdr:d", "lr:lang_1en", "sbd:1,foo:bar"]) {
    assert.equal(tbs(setting, "2026-12-11"), setting, setting);
  }
});

test("with no tbs setting cd_min is the after; with no after the setting goes out as it is", () => {
  assert.equal(tbs(undefined, "2026-12-11"), "cdr:1,cd_min:12/11/2026");
  assert.equal(tbs("qdr:w", undefined), "qdr:w");
  assert.equal("tbs" in firecrawlSearchBody("q", 4, {}, undefined, NOW), false);
});

test("a keyed Web search narrows the server's tbs on the Web's clock, and never widens it", async (t) => {
  const fc = await keyedServer(t, () => ok({ success: true, data: { web: [{ url: "https://fc.example/1", title: "One", description: "d" }] }, creditsUsed: 2 }));
  const w = web.createWeb({ order: { search: ["firecrawl"], fetch: [] }, keys: { firecrawl: "fc-tbs-canary" }, endpoints: { firecrawl: fc.url }, settings: { firecrawl: { tbs: "sbd:1,qdr:w" } }, now: () => NOW });
  await w.search({ objective: "news", after: "2026-12-01" });
  await w.search({ objective: "news", after: "2026-12-11" });
  assert.deepEqual(fc.got.map((one) => one.body.tbs), ["sbd:1,qdr:w", "sbd:1,cdr:1,cd_min:12/11/2026"]);
});

test("keyless Firecrawl takes no tbs setting, so its after is its whole time filter", () => {
  assert.notDeepEqual(web.settingsProblemsOf({ "firecrawl-keyless": { tbs: "qdr:w" } }), [], "a tbs setting for keyless Firecrawl is refused");
});
