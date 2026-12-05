// Under --faux only: the fetch serve's keyed Firecrawl provider sends its requests through (web-run.ts
// FAUX_FIRECRAWL_KEYED_ENV), in place of Firecrawl's API, and its key check as a key is saved. /v2/team/credit-usage answers
// that the key holds credits, /v2/search two results, /v2/scrape the page asked as
// markdown. It counts as authorized only the canary key, and files one line per call in the file
// AGENTRUN_TEST_FAUX_FIRECRAWL_CALLS names: its path, whether its key was the canary, and its body.
import { appendFileSync } from "node:fs";

/** The Firecrawl key the tests set: a value a run's model must never be able to read. */
export const CANARY = "fc-canary-6d2e91f0b7a4";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export default async function fakeFirecrawl(url, init = {}) {
  const authorized = new Headers(init.headers).get("authorization") === `Bearer ${CANARY}`;
  const body = init.body === undefined ? {} : JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body));
  const path = new URL(String(url)).pathname;
  if (process.env.AGENTRUN_TEST_FAUX_FIRECRAWL_CALLS) appendFileSync(process.env.AGENTRUN_TEST_FAUX_FIRECRAWL_CALLS, `${JSON.stringify({ path, authorized, body })}\n`);
  if (!authorized) return json(401, { success: false, error: "Unauthorized: invalid token" });
  // The free call a key is checked with as it is saved in Settings → API Keys (key-check.ts).
  if (path === "/v2/team/credit-usage") return json(200, { success: true, data: { remaining_credits: 1000 } });
  if (path === "/v2/search") {
    return json(200, { success: true, creditsUsed: 2, data: { web: [
      { url: "https://first.example/widgets", title: "Widgets, explained", description: "All about widgets." },
      { url: "https://second.example/gadgets", title: "Gadgets", description: "A second result." },
    ] } });
  }
  if (path === "/v2/scrape") return json(200, { success: true, data: { markdown: "# Read by keyed Firecrawl", metadata: { title: "Keyed", sourceURL: body.url, url: body.url, statusCode: 200, creditsUsed: 1 } } });
  return json(404, { success: false, error: "not found" });
}
