// Whose script an id names, where several servers serve one store (shared-store.ts). A script runs in one server's
// process, and its answers and its stop come as requests of their own, which may reach another server. So the id of a
// script started there carries its server's address, signed under the seal key they share, and a server that does not
// hold the script passes the request on to that address as it came. The owner checks its token and workspace itself.
//
// Nothing is stored: the address goes with the script. An id is passed on only while its script can still run, so a
// request never follows an address the platform has since given to something else. The hop is plain HTTP, as a server's
// to its runners' is (live-reach.ts): for the servers' own private network.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingHttpHeaders, type IncomingMessage, request, type ServerResponse } from "node:http";
import { type AddressInfo, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { ApiError } from "./errors.js";
import { inBlock, type Interfaces, type Ipv4Block, ipv4Of } from "./live-reach.js";
import { loopbackBound } from "./serves-others.js";

export type ServerAddress = { readonly host: string; readonly port: number };

/** How long past a script's own time its id is still passed on. */
const MARGIN_MS = 10_000;
/** How long the owner may take to accept the connection, and to answer. */
const PASS_MS = 10_000;
/** Marks a request passed on once: the server that gets it answers it, whatever its id says. */
const PASSED_HEADER = "x-agentrun-script-passed";
/** Headers of one connection alone (RFC 9110 7.6.1), with `expect`, which this server has answered. */
const OF_ONE_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "expect"]);

/** Where the store's other servers reach the one listening `at`: the address it is bound to, or, bound to every one, its
 *  own IPv4 address, one in the runners' `blocks` first. Undefined when it has none, as a server bound to loopback (behind
 *  a proxy of its own machine) has none: there the address is each other server's own. */
export function ownAddress(at: AddressInfo | string | null, blocks: readonly Ipv4Block[] = [], interfaces: Interfaces = networkInterfaces): ServerAddress | undefined {
  if (at === null || typeof at === "string") return undefined;
  if (loopbackBound([at.address])) return undefined;
  if (at.address !== "0.0.0.0" && at.address !== "::") return { host: at.address, port: at.port };
  const own = Object.values(interfaces()).flatMap((many) => many ?? []).filter((one) => one.family === "IPv4" && !one.internal).map((one) => one.address);
  const inside = own.find((address) => {
    const read = ipv4Of(address);
    return read !== undefined && blocks.some((block) => inBlock(read, block));
  });
  const host = inside ?? own[0];
  return host === undefined ? undefined : { host, port: at.port };
}

/** Script ids that say which server runs the script. */
export class ScriptOwners {
  readonly #key: Buffer;
  readonly #address: () => ServerAddress | undefined;
  readonly #now: () => number;

  /** `address`: this server's own (ownAddress), read as an id is made. */
  constructor(sealKey: Buffer, address: () => ServerAddress | undefined, now: () => number = Date.now) {
    this.#key = createHmac("sha256", sealKey).update("agentrun-serve script owner").digest();
    this.#address = address;
    this.#now = now;
  }

  #mac(body: string): string {
    return createHmac("sha256", this.#key).update(body).digest("base64url");
  }

  /** `id`, of a script that runs for `ms` at most, with this server's address; undefined when it has none the others
   *  reach. */
  signed(id: string, ms: number): string | undefined {
    const at = this.#address();
    if (at === undefined) return undefined;
    const body = `${id}.${Buffer.from(JSON.stringify([at.host, at.port, this.#now() + ms + MARGIN_MS])).toString("base64url")}`;
    return `${body}.${this.#mac(body)}`;
  }

  /** The other server that runs script `id`: undefined for an id no server here signed, one whose script has had its
   *  time, or this server's own. */
  ownerOf(id: string): ServerAddress | undefined {
    const cut = id.lastIndexOf(".");
    const body = id.slice(0, Math.max(cut, 0));
    const given = Buffer.from(id.slice(cut + 1));
    const good = Buffer.from(this.#mac(body));
    if (given.length !== good.length || !timingSafeEqual(given, good)) return undefined;
    const [host, port, until] = JSON.parse(Buffer.from(body.slice(body.lastIndexOf(".") + 1), "base64url").toString()) as [string, number, number];
    const own = this.#address();
    if (until <= this.#now() || (own?.host === host && own.port === port)) return undefined;
    return { host, port };
  }
}

export const newScriptId = (): string => `scr_${randomBytes(16).toString("base64url")}`;

/** Whether another server passed `req` on already. */
export const passedOn = (req: IncomingMessage): boolean => req.headers[PASSED_HEADER] !== undefined;

const endToEnd = (headers: IncomingHttpHeaders): IncomingHttpHeaders => Object.fromEntries(Object.entries(headers).filter(([name]) => !OF_ONE_HOP.has(name)));

/** `req`, its body unread, asked of the server at `to`, and its answer given on `res`. An owner that does not answer is a
 *  503: it stopped, and the script with it. */
export async function passTo(to: ServerAddress, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // A body of no said length is chunked here too, said outright: Node frames a DELETE's body no other way.
  const headers = { ...endToEnd(req.headers), ...(req.headers["transfer-encoding"] === undefined ? {} : { "transfer-encoding": "chunked" }), [PASSED_HEADER]: "1" };
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => {
      req.unpipe(out);
      out.destroy();
      if (res.headersSent) {
        res.destroy();
        return resolve();
      }
      req.resume();
      reject(new ApiError("unavailable", `The server that runs this script did not answer (${(error as NodeJS.ErrnoException).code ?? error.message}). If it stopped, the script stopped with it.`));
    };
    const out = request({ host: to.host, port: to.port, ...(isIP(to.host) === 6 ? { family: 6 } : {}), method: req.method, path: req.url, agent: false, headers, timeout: PASS_MS }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, endToEnd(answer.headers));
      answer.once("error", failed);
      answer.once("end", resolve);
      answer.pipe(res);
    });
    out.once("timeout", () => out.destroy(new Error(`no answer within ${PASS_MS / 1000} s`)));
    // Kept past the first: a body still being written when the owner has answered fails again.
    out.on("error", failed);
    res.once("close", () => out.destroy());
    req.pipe(out);
  });
}
