// A route's closed response object plus the fields the MCP tool adds. The HTTP document stays unchanged.
import { heldResponseSchema } from "./openapi.js";
import { output } from "./mcp-tool.js";
import type { Json } from "./validate.js";

const string = { type: "string" };
const object = (properties: Json) => ({ type: "object", additionalProperties: false, properties, required: Object.keys(properties) });
const array = (items: Json) => ({ type: "array", items });
const fields = (schema: Json) => schema.properties as Record<string, Json>;
const extend = (schema: Json, required: Json, optional: Json = {}) => ({
  ...schema, properties: { ...fields(schema), ...required, ...optional }, required: [...(schema.required as string[]), ...Object.keys(required)],
});

export const TEXT_OUTPUT = output(object({ text: string }));

const routed = (heldResponseSchema("get", "providers").oneOf as Json[])[0]!;
const kind = extend(routed, { unconfigured: array(string) });
const listed = fields(heldResponseSchema("get", "held")).computers!.items as Json;
const { id, provider, name, limits, expires_at, age_s, gpu, size, size_text, gpu_seconds } = fields(listed);
const pending = object({ id, provider, name, limits, expires_at, age_s, gpu, size, size_text, gpu_seconds, state: { const: "starting" } });
const released = heldResponseSchema("delete", "held/{id}");
const processEnd = fields(released).processes!.items as Json;
const call = heldResponseSchema("post", "held/{id}/call");
const exec = fields(heldResponseSchema("get", "held/{id}/exec/{process_id}"));
const bytes = { type: ["integer", "null"], minimum: 0 };
const ended = extend(object({
  process: exec.process_id, exitCode: exec.exit_code, signal: exec.signal, ended_by: exec.ended_by,
  stdout: string, stderr: string, stdout_bytes: bytes, stderr_bytes: bytes, encoding: { enum: ["utf8", "base64"] },
}), {}, { note: string, unread: exec.unread });

export const COMPUTER_OUTPUT = {
  providers: output(kind, object({ kinds: array(kind) })),
  start: output(heldResponseSchema("post", "held", 201), extend(heldResponseSchema("post", "held", 202), { idempotency_key: string, next: string })),
  call: output(...(call.oneOf as Json[]).map((shape) => extend(shape, {}, { note: string })), object({ truncated: { const: true }, text: string })),
  exec: output(extend(heldResponseSchema("post", "held/{id}/exec"), { poll: string }), object({ ok: { const: true }, value: ended })),
  push: output(heldResponseSchema("post", "held/{id}/push")),
  volumes: output(heldResponseSchema("get", "volumes")),
  volume_delete: output(heldResponseSchema("delete", "volumes/{name}")),
  port: output(heldResponseSchema("post", "held/{id}/ports")),
  list: output(object({ computers: array({ oneOf: [listed, pending] }) })),
  release: output(
    { ...released, properties: { ...fields(released), processes: array(extend(processEnd, { task_id: string })) } },
    object({ id, released: { const: "requested" }, next: string }),
  ),
};
