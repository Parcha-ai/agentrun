// Whether the clients and the CLI offer an operation at all: the server serves it here (no x-agentrun-serve-unsupported),
// resources.json does not omit it, and the document says it is for an audience the map emits (`emit`: customer and
// owner), or it is a machine's operation the clients had before the audiences were stamped (`machineKept`), which stays
// until a breaking release drops them. A map with no `emit` (a test's) offers every audience. An offered operation
// that only the owner's browser makes (x-agentrun-browser-only) is still in the clients' tables, with no method or
// command.
export const offered = (op, map) => !op.unsupported && map.omit[op.operationId] === undefined
  && (map.emit === undefined || map.emit.includes(op.audience) || (map.machineKept ?? []).includes(op.operationId));
