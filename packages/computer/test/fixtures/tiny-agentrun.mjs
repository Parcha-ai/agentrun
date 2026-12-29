// The few answers of AgentRun's server the live check of it asks for, for a test with no Docker: a run "runs" and its
// file says whether a container made it. --on-the-host says it did not; --no-swap-limit is a host whose Docker cannot
// limit swap, where the server's Docker sandbox makes no container.
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { port: { type: "string" }, "on-the-host": { type: "boolean" }, "no-swap-limit": { type: "boolean" } } });
let reads = 0;
createServer((req, res) => {
	const json = (value) => res.end(JSON.stringify(value));
	if (req.url === "/v2/health") return json({ status: "ok" });
	if (req.headers.authorization !== `Bearer ${process.env.AGENTRUN_TOKEN}`) return void ((res.statusCode = 401), json({ error: "no token" }));
	if (req.url.endsWith("/files/out.txt")) return void res.end(values["on-the-host"] ? "ID=debian\nhost=the-sandbox\n" : "ID=debian\nhost=f00d\nin-docker\n");
	if (req.method === "POST") return json({ run_id: "run-1" });
	if (values["no-swap-limit"]) return json({ status: "failed", error: { message: "this host does not enforce swap limits" } });
	return json({ status: ++reads % 2 ? "running" : "completed" });
}).listen(Number(values.port), "127.0.0.1");
