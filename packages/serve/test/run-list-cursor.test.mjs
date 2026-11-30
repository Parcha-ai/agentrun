// The runs lists' cursor (GET /runs and GET /agents/{agent_id}/runs, without `scope`) is the base64url, unpadded, of a
// decimal offset into the newest-first list: `cursor=<base64url("k")>` reads the list from its k-th row, and a page's
// `next_cursor` is the base64url of the offset after it, null on the last. A host that merges this list with runs of its
// own computes the cursor from its offset, so the format is part of the API: this file pins it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, serve } from "./support.mjs";

/** The cursor of the list's k-th row: base64url of the decimal k, no padding. */
const at = (k) => Buffer.from(String(k), "utf8").toString("base64url");

test("the runs lists' cursor is the base64url of a decimal offset into the newest-first list, and next_cursor the offset after the page", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", agent("listed"))).status, 201);
  const N = 12; // offsets past 9, where a decimal and a hex offset differ
  for (let i = 0; i < N; i++) assert.equal((await api("POST", "/agents/listed/runs", { input: { content: `Run ${i}.` } })).status, 202);
  assert.deepEqual([at(2), at(20)], ["Mg", "MjA"], "the encoding: base64url of the decimal, unpadded");
  for (const path of ["/runs", "/agents/listed/runs"]) {
    const whole = await api("GET", `${path}?limit=100`);
    assert.equal(whole.status, 200, JSON.stringify(whole.body));
    const all = whole.body.runs.map((run) => run.run_id);
    assert.equal(all.length, N);
    assert.equal(whole.body.next_cursor, null, "one page holds them all: no next");
    for (let k = 0; k <= N; k++) {
      const page = await api("GET", `${path}?limit=2&cursor=${at(k)}`);
      assert.equal(page.status, 200, `${path} cursor ${k}: ${JSON.stringify(page.body)}`);
      assert.deepEqual(page.body.runs.map((run) => run.run_id), all.slice(k, k + 2), `${path}: the page from row ${k}`);
      assert.equal(page.body.next_cursor, k + 2 < N ? at(k + 2) : null, `${path}: next_cursor after row ${k}'s page`);
    }
    const first = await api("GET", `${path}?limit=2`);
    assert.deepEqual([first.body.runs.map((run) => run.run_id), first.body.next_cursor], [all.slice(0, 2), "Mg"], `${path}: no cursor reads from row 0`);
  }
});
