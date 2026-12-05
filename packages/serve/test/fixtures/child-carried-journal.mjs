// Run as a run's own process is started (run-child-host.ts): `node --import <serve>/dist/secrets.js` with the claim's
// keys on descriptor 3 and the carried names on AGENTRUN_CARRIED_KEYS. It builds its redactor as run-child.ts does
// (runProcessRedactor), writes a rollout line over 32 KiB that holds the carried key through a native journal whose
// writer carries the run's record cut (as the adapter loop's sessions do), reads it back on a fresh drive, and prints
// what it saw as JSON: booleans and counts only, never the key.
import { openDrive } from "@parcha/agentrun-kernel/kernel";
import { NativeJournal, readJournal } from "@parcha/agentrun-kernel/process";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";

const [serve, name] = process.argv.slice(2);
const { carriedRecordCut, runProcessRedactor } = await import(`${serve}/dist/runner/redact.js`);
const { handedSecret } = await import(`${serve}/dist/secrets.js`);
const seen = { envHolds: process.env[name] !== undefined, handed: handedSecret(name) !== undefined };
const { redact, unhanded } = runProcessRedactor("run-1");
seen.unhanded = unhanded;
const key = handedSecret(name) ?? "";
const rows = JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ id: i, url: `https://example.com/item/${i}`, title: `item-${i}` })));
const line = JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: `${rows} GET https://api.example.com/search?q=x&key=${key} 403` } });
const store = memorySessionStore();
const base = await store.open("run-1");
const writer = { ...base, cut: carriedRecordCut(redact, "run-1") };
const signal = new AbortController().signal;
const journal = new NativeJournal(await openDrive({ writer, signal }), { onPoison: (error) => (seen.halted = String(error?.message ?? error).replace(key, "<key>")) });
journal.append("rollout:t", line);
try {
  await journal.flush();
  seen.blobs = journal.records("rollout:t").filter((record) => record.blob).length;
  const [read] = await readJournal(await openDrive({ writer, signal }), "rollout:t");
  seen.readsBackCut = read?.data === line.replace(key, "[redacted]");
} catch (error) {
  seen.error = String(error?.message ?? error).replace(key, "<key>");
}
seen.storeHoldsKey = key !== "" && JSON.stringify(await base.read()).includes(key);
process.stdout.write(JSON.stringify(seen));
