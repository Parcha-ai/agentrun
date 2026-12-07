// A page web_fetch can't read whole, on a run: its answer names web_save where the run is granted it (adapter-run-spec.ts
// webHostTools hands web_fetch the name), and nothing where it is not; and web_save, called as the answer says, keeps the
// whole page as a file the run reads. A template eval's web fake stands in for the network: no socket, no key.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { webHostTools } from "../dist/runner/adapter-run-spec.js";
import { TOOLS } from "../dist/tools.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { scratch } from "./support.mjs";

const URL_BIG = "https://www.gutenberg.example/cache/epub/2600/pg2600.txt";
/** `n` characters of numbered lines, so a part out of order or missing shows. */
function lines(n) {
  let out = "";
  for (let i = 0; out.length < n; i += 1) out += `line ${String(i).padStart(8, "0")} of a long public text page.\n`;
  return out.slice(0, n);
}
const BODY = lines(3_300_000);
const fixture = {
  search: { answers: [], default: { results: [] } },
  fetch: { answers: [{ url: URL_BIG, text: BODY }], default: { error: "fetch failed" } },
  save: { answers: [{ url: URL_BIG, content_type: "text/plain; charset=utf-8", text: BODY }] },
};
const SAVES = /To keep the whole page, save it as a file with web_save \(its url, and a path whose extension names its type, such as page\.txt or page\.html\), then read that file\.$/;

async function workOf(t) {
  const work = join(await scratch(t), "work");
  mkdirSync(work, { recursive: true });
  return work;
}
const hostOn = (work, extra = {}) => ({ where: { root: work, work, ref: { id: "run-1" } }, env: {}, install() {}, web: fixture, ...extra });
const ctxOf = (work) => ({ results: new Map(), env: async () => ({ cwd: work }), context: {} });
const lastLine = (text) => text.split("\n").at(-1);

test("web_fetch's answer for a page past its reach names web_save only where the run is granted it", async (t) => {
  const work = await workOf(t);
  const fetchOn = async (granted) => {
    const tools = await webHostTools(hostOn(work), granted, ctxOf(work));
    const fetch = tools.find((tool) => tool.name === "web_fetch");
    return (await fetch.call({ url: URL_BIG, max_chars: 50_000 }, { callId: `c-${granted.length}` })).text;
  };
  const granted = await fetchOn(["web_fetch", "web_save"]);
  assert.match(lastLine(granted), /^Characters 0-\d+ of 3300000 \(web_fetch reads only its first 1,000,000\): call web_fetch again with offset=\d+ for the rest\./);
  assert.match(lastLine(granted), SAVES);
  const alone = await fetchOn(["web_fetch"]);
  assert.doesNotMatch(alone, /web_save/);
  assert.equal(alone.split("\n")[0], granted.split("\n")[0], "the page itself is the same either way");
});

test("bound with no save tool on its host (a workflow's model node), web_fetch names none", async (t) => {
  const work = await workOf(t);
  const { tools: [tool] } = await TOOLS.web_fetch.bind(hostOn(work));
  const out = await tool.execute({ url: URL_BIG, max_chars: 50_000 }, {}, undefined);
  assert.doesNotMatch(out.output[0].text, /web_save/);
});

test("web_save, called as web_fetch's answer says, keeps the whole 3.3 MB page as a file the run reads", async (t) => {
  const work = await workOf(t);
  // The run's own Workspace, as the run spec hands it (Mode 1's local folder here): web_save files only there.
  const tools = await webHostTools(hostOn(work, { workspace: localWorkspace(work) }), ["web_fetch", "web_save"], ctxOf(work));
  const save = tools.find((tool) => tool.name === "web_save");
  const saved = JSON.parse((await save.call({ url: URL_BIG, path: "page.txt" }, { callId: "c-save" })).text);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.bytes, Buffer.byteLength(BODY));
  assert.equal(readFileSync(join(work, saved.path), "utf8"), BODY, "the whole page, past web_fetch's million characters");
});
