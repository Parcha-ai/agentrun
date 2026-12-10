// A PDF web_fetch reads on the guarded direct fetch (the kernel's plane): refused as not text, with refused_code "pdf"
// and, where the run is granted web_save, a line naming it and a .pdf path; and web_save, called as that line says,
// keeps the PDF whole. browser_read sends a PDF to web_fetch, so this is where that handoff lands. No socket, no key.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { webHostTools } from "../dist/runner/adapter-run-spec.js";
import { TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import { FAUX_WEB_ENV } from "../dist/web-run.js";
import { PDF } from "./fixtures/faux-web-pdf.mjs";
import { FAUX, scratch } from "./support.mjs";

const FAUX_WEB_PDF = new URL("./fixtures/faux-web-pdf.mjs", import.meta.url).pathname;
const SAVE_PDF = "web_fetch reads text only, and this is a PDF: save it whole with web_save (its url, and a path ending .pdf, such as report.pdf), then work from that file.";

async function toolsOf(t, granted) {
  const work = join(await scratch(t), "work");
  mkdirSync(work, { recursive: true });
  const host = { where: { root: work, work, ref: { id: "run-1" } }, env: { [TOOL_PLANE_ENV]: JSON.stringify({ web_fetch: "kernel" }), AGENTRUN_SERVE_FAUX: FAUX, [FAUX_WEB_ENV]: FAUX_WEB_PDF }, install() {} };
  const tools = await webHostTools(host, granted, { results: new Map(), env: async () => ({ cwd: work }), context: {} });
  return { work, tool: (name) => tools.find((one) => one.name === name) };
}

test("web_fetch of a PDF, by its type or by its bytes under a text type, names web_save and a .pdf path; web_save keeps it whole", async (t) => {
  const { work, tool } = await toolsOf(t, ["web_fetch", "web_save"]);
  for (const url of ["https://docs.example/report.pdf", "https://docs.example/mislabelled"]) {
    const text = (await tool("web_fetch").call({ url }, { callId: `fetch-${url}` })).text;
    const page = JSON.parse(text.split("\n")[0]);
    assert.equal(page.ok, false, text);
    assert.equal(page.refused_code, "pdf", text);
    assert.equal(text.split("\n").at(-1), SAVE_PDF);
  }
  // Each saved as its line says, the one its host labels text included.
  for (const [url, path] of [["https://docs.example/report.pdf", "report.pdf"], ["https://docs.example/mislabelled", "mislabelled.pdf"]]) {
    const saved = JSON.parse((await tool("web_save").call({ url, path }, { callId: `save-${path}` })).text);
    assert.equal(saved.ok, true, `${url}: ${JSON.stringify(saved)}`);
    assert.equal(saved.content_type, "application/pdf", `${url}: ${JSON.stringify(saved)}`);
    assert.equal(readFileSync(join(work, saved.path), "utf8"), PDF, `${url}: the PDF's bytes, whole`);
  }
});

test("without web_save granted, the PDF's refusal names no tool the run doesn't have", async (t) => {
  const { tool } = await toolsOf(t, ["web_fetch"]);
  const text = (await tool("web_fetch").call({ url: "https://docs.example/report.pdf" }, { callId: "fetch" })).text;
  assert.equal(JSON.parse(text).refused_code, "pdf");
  assert.doesNotMatch(text, /web_save/);
});
