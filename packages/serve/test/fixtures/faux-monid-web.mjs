// Under `faux` only (startServe's `fauxMonid`): faux monid (faux-monid.mjs) with exa's endpoints too, for the save's
// warning about a monid endpoint that searches the web or reads its pages beside the built-in web_search and web_fetch.
// Its listing (GET /v1/endpoints, one page) is exa's endpoints alone; an inspect of one of them answers here, every other
// request goes to faux monid.
import fakeMonid, { KEY } from "./faux-monid.mjs";

/** exa's endpoints as this fake lists them: two searches, the page read (exa/contents) and its research agent
 *  (agent/runs), which no row of MONID_WEB names: the exa provider row covers it, as every exa endpoint. */
export const EXA = ["/search", "/answer", "/contents", "/agent/runs"];
const PRICE = { type: "PER_CALL", amount: { value: 0.005, currency: "USD" } };

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export default async function fakeMonidWeb(url, init = {}) {
  const path = new URL(String(url)).pathname;
  const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  if (new Headers(init.headers).get("authorization") !== `Bearer ${KEY}`) return fakeMonid(url, init);
  if (path === "/v1/endpoints") return json(200, { items: EXA.map((endpoint) => ({ provider: "exa", endpoint, displayName: endpoint, price: PRICE })), total: EXA.length });
  if (path === "/v1/inspect" && body?.provider === "exa" && EXA.includes(body.endpoint)) {
    return json(200, { id: "insp-exa", provider: "exa", endpoint: body.endpoint, description: `exa ${body.endpoint}.`, input: { body: { type: "object", properties: { query: { type: "string" } } } }, price: PRICE });
  }
  return fakeMonid(url, init);
}
