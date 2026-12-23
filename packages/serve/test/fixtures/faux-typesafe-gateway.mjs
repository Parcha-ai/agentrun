// A model gateway on loopback that serves TypeSafe's API under /typesafe, as LiteLLM's pass-through does
// (`/typesafe/v1/systemone`), for tests of Jev's gateway route (decisions.ts jevGatewayBase). No key, no network. It
// records every request it is sent except a bare GET / probe (no authorization, no body) (method, path, bearer,
// the requested model and the state's `doc` when the body names one) and answers a POST to
// /typesafe/v1/systemone with an answer to each question, to a bearer the test said it takes (`keys`; else any). Any
// other path is recorded and answered 404, so a request sent to the wrong place shows in `requests`. `hold`: a request it
// keeps unanswered until `release()` is called, when it returns true, so a test can have two runs' requests in flight
// at once. `exhausted`: keys whose budget is spent, answered as LiteLLM answers one (`exhaustedStatus`, 400 by default;
// its budget_exceeded error body), before any upstream call. `redirectTo`: a URL every TypeSafe request is answered with a
// 307 to, so a test can see whether a client follows it.
//
//   const gateway = await startTypesafeGateway({ keys: ["not-a-secret-canary-jev-1"] });
//   gateway.requests[0] // { method: "POST", path: "/typesafe/v1/systemone", bearer: "not-a-secret-canary-jev-1", doc }
import { createServer } from "node:http";

/** The path Jev's requests take on the gateway. */
export const SYSTEMONE_PATH = "/typesafe/v1/systemone";

/** LiteLLM's answer to a key whose max_budget is spent (proxy auth's ProxyException, type budget_exceeded). */
export const BUDGET_EXCEEDED = { error: { message: "Authentication Error - Budget has been exceeded! Current cost: 0.000084, Max budget: 0.00005", type: "budget_exceeded", param: null, code: "400" } };

/** Jev's answer to each of `questions`, shaped as TypeSafe's API answers it. */
function answersOf(questions) {
  return Object.fromEntries(Object.entries(questions ?? {}).map(([id, q]) => {
    if (q.type === "choice") {
      const options = Object.keys(q.criteria);
      return [id, { type: "choice", choice: options[0], confidence: 0.8, probabilities: Object.fromEntries(options.map((o, i) => [o, i === 0 ? 0.85 : 0.15 / Math.max(1, options.length - 1)])) }];
    }
    if (q.type === "score") return [id, { type: "score", score: 0, confidence: 0.8, legend: Object.fromEntries(q.criteria.map((v, i) => [i, v])), probabilities: Object.fromEntries(q.criteria.map((_, i) => [i, i === 0 ? 1 : 0])) }];
    return [id, { type: "noul", noul: id === "disclosure" ? 0.01 : id === "injection" ? Number(process.env.AGENTRUN_TEST_FAUX_JEV_INJECTION ?? 0.95) : 0.92 }];
  }));
}

/**
 * @param {{ observe?: (body: any) => void, unknown?: boolean, omitUsage?: boolean, inputTokens?: number, cost?: number, keys?: string[], exhausted?: string[], exhaustedStatus?: number, exhaustedError?: object, rateLimited?: boolean, redirectTo?: string, hold?: (request: { path: string, bearer: string | undefined, doc: unknown }) => boolean }} [options]
 * @returns {Promise<{ url: string, requests: { method: string, path: string, bearer: string | undefined, doc: unknown, model: unknown }[], release(): void, close(): Promise<void> }>}
 */
export async function startTypesafeGateway(options = {}) {
  const requests = [];
  let release;
  const released = new Promise((resolve) => (release = resolve));
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        body = {};
      }
      const auth = req.headers.authorization;
      const bearer = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : auth;
      const path = (req.url ?? "/").split("?")[0];
      const request = { method: req.method ?? "", path, bearer, doc: body?.state?.doc, model: body?.model };
      const rootProbe = req.method === "GET" && req.url === "/" && auth === undefined && chunks.length === 0;
      if (!rootProbe) requests.push(request);
      const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (req.method !== "POST" || path !== SYSTEMONE_PATH) return json(404, { error: { message: `no route ${path}` } });
      if ("typesafe-danger-zone-long-context" in req.headers) return json(400, { error: { message: "gateway requires standard context" } });
      if (options.redirectTo) return res.writeHead(307, { location: options.redirectTo }).end();
      if (options.rateLimited) return json(429, { error: { type: "rate_limit", message: "Try later" } });
      if (options.exhausted?.includes(bearer)) return json(options.exhaustedStatus ?? 400, { ...BUDGET_EXCEEDED, error: { ...BUDGET_EXCEEDED.error, code: String(options.exhaustedStatus ?? 400), ...options.exhaustedError } });
      if (options.keys && !options.keys.includes(bearer)) return json(401, { error: { message: "invalid key" } });
      if (options.hold?.(request)) await released;
      options.observe?.(body);
      if (options.unknown) return res.destroy();
      json(200, { model: body.model ?? "jev-1.16.0", answers: answersOf(body.questions), usage: options.omitUsage ? undefined : { input_tokens: options.inputTokens ?? 120, output_tokens: 0, cost: options.cost } });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    release: () => release(),
    close: () => new Promise((resolve) => (release(), server.closeAllConnections(), server.close(() => resolve()))),
  };
}
