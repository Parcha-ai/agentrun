// Loaded into a run's own process (NODE_OPTIONS=--import) so a fal call there never reads fal's live OpenAPI document:
// the schema read answers with a fixed submit input of one prompt, and any other fal host answers 500 here. Every other
// URL goes to the real fetch, so loopback fakes keep working.
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!/(^|\.)fal\.(ai|run|media)$/.test(url.hostname)) return real(input, init);
  const endpoint = url.searchParams.get("endpoint_id");
  if (url.pathname !== "/api/openapi/queue/openapi.json" || !endpoint) return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });
  // Each schema read is filed in the process's temp folder, so the test sees this answer was the one used.
  if (process.env.TMPDIR) appendFileSync(join(process.env.TMPDIR, "fal-openapi-reads"), endpoint + "\n");
  const document = {
    info: { "x-fal-metadata": { endpointId: endpoint } },
    paths: { [`/${endpoint}`]: { post: { requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/Input" } } } } } } },
    components: { schemas: { Input: { type: "object", required: ["prompt"], properties: { prompt: { type: "string" } } } } },
  };
  return new Response(JSON.stringify(document), { status: 200, headers: { "content-type": "application/json" } });
};
