// A faux System One whose answers a test chooses: the engine's faux answers each call, then each answer is replaced from
// the table in the JSON file AGENTRUN_FAUX_DECISION_TABLE names, `{ "<marker>": { "<question id>": <yes-probability> |
// { "choice": "<option>", "confidence": <n> } } }`, for the first marker the call's state holds (a document's file name,
// say). A question the matching row leaves out keeps the faux's hashed answer, and a call no marker matches keeps all of
// them. A route's question is `branch`, a pick's `pick`.
import { readFileSync } from "node:fs";
import fauxSystemOne from "@parcha/agentrun-decisions/testing/faux-system-one";

/** The request's JSON: the multipart form's `request` part (a call with images, a FormData or its encoded Blob), else the
 *  JSON body. A Blob reads again, so the faux that answered first has not used it up. */
async function requestOf(init) {
  const body = init.body;
  const type = new Headers(init.headers).get("content-type") ?? "";
  if (body instanceof FormData || body instanceof Blob || type.startsWith("multipart/form-data")) {
    const form = body instanceof FormData ? body : await new Response(body, { headers: { "content-type": type } }).formData();
    const part = form.get("request");
    return JSON.parse(typeof part === "string" ? part : await part.text());
  }
  return JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body));
}

export default async function fauxDecisionTable(url, init = {}) {
  const answered = await fauxSystemOne(url, init);
  if (!String(url).endsWith("/v1/systemone") || !answered.ok) return answered;
  const table = JSON.parse(readFileSync(process.env.AGENTRUN_FAUX_DECISION_TABLE, "utf8"));
  const state = JSON.stringify((await requestOf(init)).state ?? null);
  const row = Object.entries(table).find(([marker]) => state.includes(marker))?.[1];
  const body = await answered.json();
  for (const [id, chosen] of Object.entries(row ?? {})) {
    const answer = body.answers?.[id];
    if (!answer) continue;
    if (typeof chosen === "number") body.answers[id] = { type: "noul", noul: chosen };
    else body.answers[id] = { ...answer, choice: chosen.choice, confidence: chosen.confidence, probabilities: Object.fromEntries(Object.keys(answer.probabilities ?? {}).map((option) => [option, option === chosen.choice ? chosen.confidence : (1 - chosen.confidence) / Math.max(1, Object.keys(answer.probabilities).length - 1)])) };
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}
