// A tool's result renders its row by what the row shows, never by what the tool returned. A row shows a preview of a
// result (CAPS.preview characters), so the URL scrub reads about that much of it, however long the result: a run whose
// tool returned 20 MB once held the server's event loop for seconds on every read of the run, its view and its
// Timeline alike, each scrubbing the whole result twice (its preview, and a failure's words a successful call never
// shows). The cut scrub (scrubbedCut) serves what the whole scrub cut there serves, character for character.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPS, timelineOf } from "../dist/timeline/timeline.js";
import { cut, scrubbedCut, scrubRead, scrubUrls } from "../dist/timeline/util.js";
import { assistant, call, result, user } from "./timeline-lib-support.mjs";

/** About `chars` characters of a page a tool returned: prose, lines, and URLs whose query values the row elides. */
const page = (chars) => "Widget prices by supplier, see https://supplier.example/list?token=held-value&page=2 for more.\n".repeat(Math.ceil(chars / 94)).slice(0, chars);

test("a successful result of a megabyte is scrubbed for its preview alone, and the row reads as the whole scrub makes it", () => {
  const big = page(1_000_000);
  const entries = [user("Price the widgets."), assistant([call("c1", "bash", { command: "cat prices.txt" })]), result("c1", "bash", big)];
  const before = scrubRead.chars;
  const rows = timelineOf(entries, { settled: true });
  const read = scrubRead.chars - before;
  const row = rows.find((one) => one.kind === "tool_result");
  assert.equal(row.tool_result_preview, cut(scrubUrls(big), CAPS.preview), "the preview the whole scrub cut there makes");
  assert.ok(read <= 8 * CAPS.preview, `the scrub read ${read} characters of a ${big.length}-character result`);
});

test("a failed result's row still says why, from its first line, scrubbed", () => {
  const entries = [user("Price the widgets."), assistant([call("c1", "bash", { command: "curl it" })]), result("c1", "bash", `\n  fetch failed at https://supplier.example/list?token=held-value\n${page(10_000)}`, 0, { isError: true })];
  const row = timelineOf(entries, { settled: true }).find((one) => one.kind === "tool_result");
  assert.match(row.summary, new RegExp("fetch failed at https://supplier\\.example/list\\?tok" + "en=…"));
  assert.doesNotMatch(row.summary, /held-value/);
});

/** A small generator of the same texts every run (no randomness a red could not repeat). */
function* texts() {
  const parts = ["", " ", "\n", "plain words ", "http://", "https://", "HTTPS://A.EXAMPLE/P?K=V", "https://a.example/x?token=v&page=2",
    "'https://a.example/?k=v','https://b.example/y?t=w'", "http:// gap", "https://a.example/O'Reilly?token=v", "<https://a.example/?k=v|label>",
    "https://a.example/go?next=https://b.example/c?x=1", `https://a.example/?huge=${"v".repeat(700)}&tail=1`, "x".repeat(600), "https://a.example/#frag'x", ".,;)", "\"q\""];
  yield* parts;
  let seed = 7;
  const pick = () => parts[(seed = (seed * 1103515245 + 12345) % 2147483648) % parts.length];
  for (let n = 0; n < 400; n++) yield Array.from({ length: 1 + (n % 9) }, pick).join("");
}

test("the cut scrub serves exactly what the whole scrub, then the cut, serves", () => {
  for (const text of texts()) {
    for (const max of [4, 5, 9, 20, 60, 100, 500, 2000]) {
      assert.equal(scrubbedCut(text, max), cut(scrubUrls(text), max), JSON.stringify({ text: text.slice(0, 200), max }));
    }
  }
});
