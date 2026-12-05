// The bundled decision-workflow packages' tests' helpers: documents drawn with Ghostscript and attached to a run as an
// owner attaches them, fakes whose answers a test chooses (Jev, OpenRouter's decision models, Parallel) and a fake
// network for web_fetch, each written into the test's scratch directory. No key, no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";

export const FAUX_DECISIONS = new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).pathname;
export const FAUX_SYSTEM_ONE = new URL("../../decisions/dist/testing/faux-system-one.js", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A fake's key: random, never a word, and never sent anywhere (each provider's fetch is a fake). */
export const standIn = () => randomBytes(24).toString("base64url");

/** web_fetch's network, written into `dir` (its module path): each host in `pages` resolves to a public address and
 *  serves its text as a page; every other name is unknown. */
export function fauxWeb(dir, pages) {
  writeFileSync(join(dir, "faux-web.mjs"), `const pages = ${JSON.stringify(pages)};
export default () => ({
  lookup: async (host) => {
    if (Object.hasOwn(pages, host)) return ["93.184.216.34"];
    throw Object.assign(new Error("getaddrinfo ENOTFOUND " + host), { code: "ENOTFOUND" });
  },
  fetchImpl: async (url) => url.pathname === "/" && Object.hasOwn(pages, url.hostname)
    ? new Response("<html><head><title>" + pages[url.hostname].split(".")[0] + "</title></head><body><p>" + pages[url.hostname] + "</p></body></html>", { status: 200, headers: { "content-type": "text/html" } })
    : new Response("Not here.", { status: 404, headers: { "content-type": "text/plain" } }),
});
`);
  return join(dir, "faux-web.mjs");
}

/** A one-page PDF drawn with Ghostscript, its text the document's name. */
export function pdf(file, title) {
  execFileSync("sh", ["-c", `cat > '${file}.ps'`], { input: `%!PS\n/Helvetica findfont 18 scalefont setfont\n72 700 moveto (${title}) show\nshowpage\n` });
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${file}`, `${file}.ps`]);
}

/** `bytes` uploaded as `path` (POST /v2/files?path=), on a connection of its own: the file's id. */
export function upload(server, path, bytes) {
  return new Promise((resolve, reject) => {
    const req = request(`${server.baseUrl}/files?path=${encodeURIComponent(path)}`, { method: "POST", agent: false, headers: { authorization: `Bearer ${server.token}`, "content-type": "application/pdf", "content-length": bytes.length } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => (res.statusCode === 201 ? resolve(JSON.parse(text).file.file_id) : reject(new Error(`upload ${path}: ${res.statusCode} ${text}`))));
    });
    req.once("error", reject).end(bytes);
  });
}

/** Each `inputs/<file>` an input names, in order. */
export const attachedIn = (input) => JSON.stringify(input).match(/"inputs\/[^"]+"/g)?.map((quoted) => JSON.parse(quoted).slice("inputs/".length)) ?? [];

/** A faux System One and Parallel whose answers a test chooses, written into `dir` (its module path): the engine's faux
 *  (Parallel: the dwf smoke's) answers each call, then each answer is replaced from the table in `table` (JSON), `{ "<marker>": { "<question id>": <yes-probability>
 *  | { "choice": "<option>", "confidence": <n> } } }`, for the first marker the call's state holds (a document's file
 *  name). A question the row leaves out keeps the faux's hashed answer. A route's question is `branch`, a pick's `pick`.
 *  A row's `by_model` holds answers for one model alone, keyed by a part of the model's name the call sends.
 *  An answer of "refusal" is the provider refusing that question.
 *  A call with images sends a multipart Blob, which reads again after the faux has read it. */
export function fauxTable(dir, table) {
  writeFileSync(join(dir, "table.json"), JSON.stringify(table));
  writeFileSync(join(dir, "faux-table.mjs"), `import { readFileSync } from "node:fs";
import fauxSystemOne from ${JSON.stringify(new URL("../../decisions/dist/testing/faux-system-one.js", import.meta.url).href)};
import fauxParallel from ${JSON.stringify(new URL("../scripts/dwf-smoke/faux-decisions.mjs", import.meta.url).href)};
const table = JSON.parse(readFileSync(${JSON.stringify(join(dir, "table.json"))}, "utf8"));
async function requestOf(init) {
  const type = new Headers(init.headers).get("content-type") ?? "";
  if (init.body instanceof FormData || init.body instanceof Blob || type.startsWith("multipart/form-data")) {
    const form = init.body instanceof FormData ? init.body : await new Response(init.body, { headers: { "content-type": type } }).formData();
    const part = form.get("request");
    return JSON.parse(typeof part === "string" ? part : await part.text());
  }
  return JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body));
}
export default async (url, init = {}) => {
  const parallel = String(url).endsWith("/v1/decisions");
  const answered = await (parallel ? fauxParallel : fauxSystemOne)(url, init);
  if (!(parallel || String(url).endsWith("/v1/systemone")) || !answered.ok) return answered;
  const asked = await requestOf(init);
  const state = JSON.stringify(asked.state ?? null);
  const { by_model = {}, ...shared } = Object.entries(table).find(([marker]) => state.includes(marker))?.[1] ?? {};
  const row = { ...shared, ...Object.entries(by_model).find(([part]) => String(asked.model ?? "").includes(part))?.[1] };
  const body = await answered.json();
  for (const [id, chosen] of Object.entries(row)) {
    const answer = body.answers?.[id];
    if (!answer) continue;
    const options = Object.keys(answer.probabilities ?? {});
    body.answers[id] = chosen === "refusal" ? { type: "refusal" } : typeof chosen === "number" ? { type: "noul", noul: chosen } : { ...answer, choice: chosen.choice, confidence: chosen.confidence, probabilities: Object.fromEntries(options.map((o) => [o, o === chosen.choice ? chosen.confidence : (1 - chosen.confidence) / Math.max(1, options.length - 1)])) };
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
};
`);
  return join(dir, "faux-table.mjs");
}

/** A run of `agentId` on `input`, each document it names drawn into `docs` (or left unreadable: `broken`), uploaded and
 *  attached: the run once it ends. */
export async function runOf(server, agentId, input, docs, title, { broken = [] } = {}) {
  const fileIds = [];
  for (const name of attachedIn(input)) {
    // A name in `broken` is sent as bytes no PDF reader opens.
    if (broken.includes(name)) writeFileSync(join(docs, name), "not a PDF");
    else pdf(join(docs, name), `${title} ${name}`);
    fileIds.push(await upload(server, name, readFileSync(join(docs, name))));
  }
  const started = await server.api("POST", `/agents/${agentId}/runs`, { input, ...(fileIds.length ? { file_ids: fileIds } : {}) });
  assert.equal(started.status, 202, `${title}: ${JSON.stringify(started.body)}`);
  for (const end = Date.now() + 120_000; ; await sleep(200)) {
    const run = (await server.api("GET", `/runs/${started.body.run_id}`)).body;
    if (["completed", "failed", "stopped"].includes(run.status)) return run;
    assert.ok(Date.now() < end, `${title}: the run ends within two minutes`);
  }
}
