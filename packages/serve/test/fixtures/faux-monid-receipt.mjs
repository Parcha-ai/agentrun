import faux from "./faux-monid.mjs";

export const attempts = [];
export default async function request(url, init) {
  const path = new URL(url).pathname;
  if (path === "/v1/inspect") return faux(url, init);
  attempts.push(path);
  const runId = "example-run";
  if (path === "/v1/run") return Response.json({ runId, status: "TIMED_OUT" }, { status: 408 });
  if (path !== "/v1/runs/" + runId || attempts.length === 2) return Response.json({}, { status: 404 });
  return Response.json({ runId, status: "COMPLETED", output: { found: true },
    billing: { reportedCost: { value: 2000, unit: "MICRO_DOLLAR", currency: "USD" } } });
}
