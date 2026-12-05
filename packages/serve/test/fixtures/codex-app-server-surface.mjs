// The client surface of a Codex app-server binary, read from its own schema (`app-server generate-json-schema
// --experimental`): every request method with its params' fields, and every client notification. The pane's front
// (runner/codex-front-methods.ts) offers a TUI a few of these; codex-app-server-surface.json is the pinned Codex's.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function appServerSurface(binary) {
  const out = await mkdtemp(join(tmpdir(), "codex-schema-"));
  try {
    await run(binary, ["app-server", "generate-json-schema", "--experimental", "--out", out], { timeout: 120_000, maxBuffer: 16 << 20, env: { PATH: "/usr/bin:/bin", HOME: out, CODEX_HOME: out } });
    const requests = JSON.parse(await readFile(join(out, "ClientRequest.json"), "utf8"));
    const notifications = JSON.parse(await readFile(join(out, "ClientNotification.json"), "utf8"));
    const fields = (schema, ref) => {
      const name = typeof ref === "string" ? ref.split("/").pop() : undefined;
      const def = name ? schema.definitions?.[name] : undefined;
      return Object.keys(def?.properties ?? {}).sort();
    };
    const params = {};
    for (const entry of requests.oneOf) params[entry.properties.method.enum[0]] = fields(requests, entry.properties.params?.$ref);
    const sorted = Object.fromEntries(Object.keys(params).sort().map((method) => [method, params[method]]));
    return { requests: sorted, notifications: notifications.oneOf.map((entry) => entry.properties.method.enum[0]).sort() };
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}
