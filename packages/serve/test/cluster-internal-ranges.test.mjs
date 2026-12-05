// The server's outbound guards hold the hosting cluster's internal ranges (pi-browser's isPrivateAddress, which reads
// CLUSTER_INTERNAL_CIDRS, GKE's Service range by default) as private: the webhook at its save and at each try, and an MCP
// server, a calendar and a feed at mcp-oauth.ts `checked`. A name that resolves there from inside the cluster reaches an
// in-cluster service, so each refuses it before a byte is sent, and the owner's private-hosts list cannot allow it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { feedAt, mcpServerAt, publicMcpServerAt, calendarAt } from "../dist/mcp-oauth.js";
import { scratch } from "./support.mjs";
import { webhookOn } from "./webhook-support.mjs";

const SERVICE = "34.118.236.253";
const NAME = "kubernetes.default.svc.cluster.example";

/** A network whose every name resolves to `address`, and which records any dial. */
function network(address) {
  const dialled = [];
  const record = async (url) => (dialled.push(url), new Response("never", { status: 200 }));
  return { dialled, lookup: async () => [address], fetch: record, dial: record, local: () => [] };
}

test("an MCP server, a public-https MCP server, a calendar and a feed whose name resolves into the cluster's Service range are refused, even with the host on the owner's list", async () => {
  delete process.env.CLUSTER_INTERNAL_CIDRS;
  const signal = new AbortController().signal;
  const net = network(SERVICE);
  const url = new URL(`https://${NAME}/mcp`);
  for (const [name, at] of [
    ["mcpServerAt", () => mcpServerAt(url, signal, net)],
    ["mcpServerAt, host allowed", () => mcpServerAt(url, signal, net, { allowed: [NAME] })],
    ["publicMcpServerAt", () => publicMcpServerAt(url, signal, net)],
    ["calendarAt", () => calendarAt(url, signal, net, { allowed: [NAME] })],
    ["feedAt", () => feedAt(url, signal, net, { allowed: [NAME] })],
  ]) {
    const answer = await at();
    assert.ok("refused" in answer && /is a private address; refused$/.test(answer.refused), `${name}: ${JSON.stringify(answer)}`);
  }
  assert.deepEqual(net.dialled, []);
  // A public address still passes, and is the one dialled.
  assert.deepEqual(await mcpServerAt(url, signal, network("192.0.2.10")), { address: "192.0.2.10" });
});

test("the webhook refuses a receiver whose name resolves into the Service range at its save, and at a try when the name moves there after", async (t) => {
  delete process.env.CLUSTER_INTERNAL_CIDRS;
  const inside = await webhookOn(t, await scratch(t), { privateTargets: false, lookup: async () => [SERVICE] });
  const saving = await inside.open();
  await assert.rejects(saving.save({ url: `http://${NAME}/hook` }), (error) => error.code === "input_invalid" && /private network or this machine/.test(error.message));
  // Public when saved, in the Service range when tried: the try checks what it dials, and dials nothing.
  const answers = [["192.0.2.10"], [SERVICE]];
  const moves = await webhookOn(t, await scratch(t), { privateTargets: false, lookup: async () => answers.shift() ?? [] });
  const webhooks = await moves.open();
  await webhooks.save({ url: "http://moves.example/hook" });
  const tried = await webhooks.test();
  assert.equal(tried.status_code, null);
  assert.match(tried.error, /^refused: moves\.example is not a public host; /);
});
