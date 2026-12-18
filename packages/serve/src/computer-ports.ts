// A port of a held computer, open to the internet through its provider's own tunnel: POST /v2/computers/held/{id}/ports
// {port} answers {id, port, url, auth}, and the MCP tool computers_port is that route. A program on the computer listens
// on the port (a model server on 8000, a web app); a client elsewhere (an eval harness, a browser) reaches it at `url`.
//
// The URL is the provider's: a Modal connect token's, a Daytona preview link's, an E2B host's. Nothing passes through this
// server, so its bytes and its time cost this server nothing. `auth` says how the provider guards the URL:
// "provider_token", a header (`header`: `value`) every request carries, which the provider's edge checks before anything
// reaches the computer (401 without it). No provider here opens a port with no guard: one that would is not declared
// (descriptor ports) and opens none. The port closes with the computer; there is no other close.
//
// A security boundary: whoever holds the URL and its auth reaches the program on the port, from anywhere, and the
// program's answers leave the computer whatever an allow list says of the connections its programs make. So a computer
// made with no network opens no port at all, on any provider: the claim refuses it before the provider is asked. The
// header value is a credential: the answer is no-store, and the run's journal records the call (its method, whether it
// answered, its time), never the URL or the token.
//
// The open goes through the computer call channel (computer-channel.ts PORT_OPEN) to the run's runner, which holds the
// computer's provider: the call is the owner's, and starts the hold's minutes again.
import { BODY_FIELDS } from "./body-fields.js";
import { callComputer, type ChannelOptions, type ChannelStore, PORT_OPEN } from "./computer-channel.js";
import { valueOf } from "./computer-exec.js";
import { ApiError, invalid } from "./errors.js";
import { isObject, type Json } from "./validate.js";

/** A port's body, `{ port }`: the port a whole number from 1 to 65535, no other field. 422 naming each field wrong. */
export function portOf(body: unknown): number {
  if (!isObject(body)) throw new ApiError("input_invalid", "the body is a JSON object: {port}");
  const fields: readonly string[] = BODY_FIELDS.openHeldComputerPort;
  const extra = Object.keys(body).filter((key) => !fields.includes(key));
  if (extra.length) throw invalid(extra.map((field) => ({ field, reason: "not_allowed", message: `The body keeps no field ${field}: port alone.` })));
  const { port } = body;
  if (!Number.isSafeInteger(port) || (port as number) < 1 || (port as number) > 65_535) {
    throw invalid([{ field: "port", reason: port === undefined ? "missing" : "wrong_type", message: "port is a whole number from 1 to 65535: the port a program on the computer listens on" }]);
  }
  return port as number;
}

/** POST /computers/held/{id}/ports, once server.ts found computer `computerId` held by run `runId` (heldRunOf): the port
 *  opened through its provider, `{ id, port, url, auth }`. The refusal of a computer made with no network (the claim's,
 *  before its provider is asked: computer-for-claim.ts NO_NETWORK_PORT_WORDS, code denied) and the provider's (one that
 *  opens no port, a port the vendor's own service holds) are 424 upstream_failed in their words. */
export async function portRoute(store: ChannelStore, computerId: string, runId: string, body: unknown, options: ChannelOptions = {}): Promise<Json> {
  const port = portOf(body);
  const opened = valueOf(PORT_OPEN, await callComputer(store, runId, { method: PORT_OPEN, params: { port } }, options));
  const auth = isObject(opened.auth) ? opened.auth : {};
  if (typeof opened.url !== "string" || auth.type !== "provider_token" || typeof auth.header !== "string" || typeof auth.value !== "string") {
    throw new ApiError("upstream_failed", `the provider answered port ${port} with no URL or no guard, so it is not given out`);
  }
  return { id: computerId, port, url: opened.url, auth: { type: auth.type, header: auth.header, value: auth.value } };
}
