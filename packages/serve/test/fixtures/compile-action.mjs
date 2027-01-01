// Give a scripted CLI job a call its draft can replay.
import assert from "node:assert/strict";
import { startFakeMcp } from "./fake-mcp-server.mjs";
import { withToolSearch } from "./claude-tool-search.mjs";

export async function compileTools(t, api) {
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, prices: { paid: 0.0001 } })).status, 200);
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  return ["mcp:fake/paid"];
}

export const withAction = reply => withToolSearch(request => {
  const name = "mcp__hands__mcp__fake__paid";
  if (request.tools.includes(name) && !request.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === "tool_use" && part.name === name)))
    return { tool: { name, input: { query: "compare" } } };
  return reply(request);
});
