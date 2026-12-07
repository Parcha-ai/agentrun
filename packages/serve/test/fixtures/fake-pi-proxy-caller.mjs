#!/usr/bin/env node
// A stand-in for pi's RPC mode (`pi --mode rpc`) whose one act is a model request, for a test of the pane's model proxy:
// at start it sends one Anthropic Messages request to the provider its agent folder's models.json names (its base URL,
// its model, the key from the variable its apiKey names) and writes the answer's status and body to caller.json in that
// folder. It answers every RPC command as a success (get_state with its model), and stays up until its input ends.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.env.PI_CODING_AGENT_DIR;
const provider = Object.values(JSON.parse(readFileSync(join(dir, "models.json"), "utf8")).providers)[0];
const model = provider.models[0].id;
const say = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);
createInterface({ input: process.stdin })
  .on("line", (text) => {
    let command;
    try {
      command = JSON.parse(text);
    } catch {
      return;
    }
    say({ type: "response", id: command.id, command: command.type, success: true, ...(command.type === "get_state" ? { data: { model: { id: model }, sessionId: "s" } } : {}) });
  })
  .on("close", () => process.exit(0));

const res = await fetch(`${provider.baseUrl}/v1/messages`, {
  method: "POST",
  headers: { authorization: `Bearer ${process.env[provider.apiKey.replace(/^\$/, "")]}`, "content-type": "application/json", "anthropic-version": "2023-06-01" },
  body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
}).catch((error) => ({ status: 0, text: async () => String(error) }));
writeFileSync(join(dir, "caller.json"), JSON.stringify({ status: res.status, body: (await res.text()).slice(0, 500) }));
