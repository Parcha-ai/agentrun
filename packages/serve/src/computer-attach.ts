// A person's own computer paired with this server, the attach binding's server side (spec/computer/attach.md): the
// owner's pairing code (POST /v2/computers/pairings), the driver's trade of that code for its computer's token (POST
// /v2/computers/pair, which needs no token of the server's: the code is the credential), the attach socket the driver
// dials with that token (GET /v2/computers/attach, a WebSocket), the paired computers as GET /v2/computers lists them,
// and their removal (DELETE /v2/computers/{id}). The computer package's AttachHub holds each computer's live socket; this
// module checks who dials, wraps the WebSocket as the AttachSocket the hub takes, and keeps the store's rows.
//
// A code is good once for PAIRING_CODE_TTL_MS, and a token until its computer is removed: the store keeps the SHA-256 of
// each, never the value. A wrong, used or expired code is one answer, 404 with no word about which, and each source
// address gets PAIR_TRIES_PER_MINUTE tries a minute.
//
// A hosted machine that dials this server (a dial provider's, spec/computer/attach.md) is let in by the token its create
// minted (machineTokens), kept as its SHA-256 until the machine's backstop or its delete: its socket goes to the hub under
// the machine's name, and it fetches this server's computerd build with the same token (GET /v2/computers/daemon,
// DAEMON_FETCHES_PER_MINUTE a minute per machine).
//
// One process: the hub is this process's memory, so a run takes a paired computer from a runner in the process that
// holds its socket (the CLI's start, with its runner beside the server), or from a runner in a process of its own that
// relays (below). A runner of its own process with no relay refuses one in words (workspace/attached-computers.ts
// ONE_PROCESS_WORDS); a second server on the same store is refused at its start.
//
// A hosted machine a runner in a process of its own made (dial-relay.ts) dials this server the same way, and its token's
// row names that runner: the server relays its socket to the runner's attach listener (`relay`), where these same routes
// (`owner`, the runner's) take it into the runner's hub. The relay is two sockets, each with this module's limits (a frame
// over MAX_LINE_BYTES, a binary frame, ATTACH_IDLE_MS of silence), joined frame by frame: a close of either closes the
// other with its code. Each direction's queue is bounded (RELAY_HIGH_WATER_BYTES): a side whose peer does not read is
// itself not read until that queue drains, and one past RELAY_BUFFER_CAP_BYTES closes both.
//
// A paired computer goes the same way while a run holds it (workspace/paired-route.ts): its route, a server setting the
// run's claim takes, names the runner whose hub holds the box for the run. The server's upgrade reads the route: none
// keeps the socket in this hub; a live one relays it to that runner's listener, whose routes take it only while the route
// still names that runner and incarnation; a stale one (its runner gone or restarted) is 503 in words, the route dropped
// and its words kept on the row. The server's tick (every PAIRED_ROUTE_MS) compares each route with where the box's
// socket is, and closes a socket that is in the wrong place with 1001: the box's own redial lands where its route says.
import type { DialHandover } from "./dial-handover.js";
import { createHash, randomBytes, randomInt } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { ATTACH_CLOSE, ATTACH_HEARTBEAT_MS, ATTACH_IDLE_MS, ATTACH_MACHINE_REDIAL_MAX_MS, ATTACH_PATH, ATTACH_REDIAL_MAX_HEADER, ATTACH_SUBPROTOCOL, type AttachHub, attachSubprotocolOf, type AttachSocket, type ComputerKind, type ComputerOs, embeddedHelloProblem, type HelloResult, helloProblem, hostedDaemonPath, laterProtocol, MAX_LINE_BYTES, type MachineTokens, mintedComputer, newMachineToken, type PairedComputer, PAIRING_CODE_PATTERN, PAIRING_CODE_TTL_MS, RUN_LABEL, stoppedAtWords, upgradeRefusal } from "@parcha/agentrun-computer";
import { WebSocket, WebSocketServer } from "ws";
import { BODY_FIELDS, hasExactFields } from "./body-fields.js";
import { ApiError, type InputIssue, invalid } from "./errors.js";
import { dialHost, type LiveReach, RELAY_CONNECT_MS, RELAY_TOKEN_HEADER, relayProofHeaders } from "./live-reach.js";
import { peerKey } from "./owner.js";
import { registerNotSecretWrite } from "./secret-writes.js";
import { liveRelays } from "./runner/presence.js";
import { type DeviceOwner, type MintedTokenRow, type MintedTokens, type OwnedComputers, type OwnedPairingCode, type PairedComputerRow, type PairedComputers, RUNNER_STALE_MS, type Runners } from "./store/index.js";
import { type EmbeddedGrant, type EmbeddedGrants, embeddedPairingId, grantedDevice, matchesProfile, reservedPairing } from "./workspace/embedded-grant.js";
import { OWNED_COMPUTERS_MAX, OWNED_TEXT_MAX, ownerMark } from "./workspace/owned-computers.js";
import { pairedOf, PAIRED_ID_PREFIX, RUNNER_APART_WORDS, servesNoKind } from "./workspace/attached-computers.js";
import { allRoutes, clearedRoute, DROPPED_RUN_MS, droppedRunOf, EMPTY_ROUTE, notAttachedWords, PAIRED_BRING_MS, replaceRoute, ROUTE_COMES_BACK, type Route, type RouteSettings, routeKeyOf, routeRestartedWords, seeRoute } from "./workspace/paired-route.js";
import type { PairedPresence } from "./workspace/paired-presence.js";

// Where they were first defined, for the readers that import them from here.
export { liveRelays, type RelayRow } from "./runner/presence.js";
export { RELAY_CONNECT_MS } from "./live-reach.js";

// Pairing and revocation never write an owner's secret. Each route checks its own credential.
registerNotSecretWrite("createEmbeddedPairing", "The backend issues a single-use code for its reservation. Only its scoped hash is stored.");
registerNotSecretWrite("createOwnedPairing", "The backend issues a single-use code for one person. Only its hash is stored.");
registerNotSecretWrite("readOwnedPairing", "The computer asks whose a code is; nothing is written.");
registerNotSecretWrite("pairOwnedComputer", "The computer redeems its person's code for its own token.");
registerNotSecretWrite("deleteOwnedComputer", "Removing a person's computer revokes its token and writes nothing.");
registerNotSecretWrite("withdrawOwnedComputers", "Removing a person's computers revokes their tokens and writes nothing.");
registerNotSecretWrite("createPairing", "A pairing code is shown once and kept as its hash: it is a one-time code, not a secret of the owner's.");
registerNotSecretWrite("receiveBoardEvent", "The computer reports only a double-clap event using its own pairing credential.");
registerNotSecretWrite("pairEmbeddedDevice", "The board redeems a scoped code for its own device token.");
registerNotSecretWrite("pairComputer", "The driver trades a pairing code for its own computer's token; nothing of the owner's is written.");
registerNotSecretWrite("deleteEmbeddedDevice", "The scoped backend revokes its assigned board's pairing.");
registerNotSecretWrite("deleteComputer", "Removing a paired computer revokes its token and writes nothing.");

/** The characters of a pairing code: no 0, O, 1 or I, so a person reads it off a screen without a doubt. */
export const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** A computer's token starts with this, so a secret scanner knows one. */
export const ATTACH_TOKEN_PREFIX = "art_";
/** Pair tries a source address makes in a minute; the next waits. */
export const PAIR_TRIES_PER_MINUTE = 10;
/** Daemon fetches a minted machine's token makes in a minute (GET /v2/computers/daemon); the next is 429. */
export const DAEMON_FETCHES_PER_MINUTE = 10;
const MINUTE_MS = 60_000;
/** The most keys a minute limit keeps at once; past it, those with no try in the window go first. */
const LIMIT_KEYS = 10_000;
/** The one key the keys the full table has no room for are counted under (no address's or machine's has a space). */
const OVERFLOW_KEY = "every key past the table";
/** The longest name a person gives a computer, in characters. */
export const PAIRED_NAME_MAX = 100;
/** A WebSocket close frame's reason holds at most this many bytes of UTF-8. */
const CLOSE_REASON_BYTES = 123;

/** What the store keeps of a secret: its SHA-256, in hex. */
export const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

/** A new pairing code: eight characters of PAIRING_ALPHABET in two groups of four ("K7PD-W3QX"). */
export function newPairingCode(pick: (below: number) => number = randomInt): string {
  const chars = Array.from({ length: 8 }, () => PAIRING_ALPHABET[pick(PAIRING_ALPHABET.length)]!);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

/** A code as a person typed it, in its one form ("k7pd w3qx" is "K7PD-W3QX"), or undefined when it is not one. */
export function pairingCodeOf(typed: unknown): string | undefined {
  if (typeof typed !== "string") return undefined;
  const bare = typed.toUpperCase().replace(/[\s-]+/g, "");
  const code = `${bare.slice(0, 4)}-${bare.slice(4)}`;
  return bare.length === 8 && PAIRING_CODE_PATTERN.test(code) ? code : undefined;
}

/** A new paired computer's id: PAIRED_ID_PREFIX and 16 lowercase letters and digits. */
export const newPairedId = (pick: (below: number) => number = randomInt): string =>
  `${PAIRED_ID_PREFIX}${Array.from({ length: 16 }, () => "abcdefghijkmnpqrstuvwxyz23456789"[pick(32)]).join("")}`;

/** The computerd builds a minted machine fetches (GET /v2/computers/daemon?arch=), each at hostedDaemonPath: the file a
 *  hosted provider uploads by default, so the route serves the bytes whose SHA-256 the provider puts in the machine's env. */
const DAEMON_ARCHES = ["amd64", "arm64"] as const;
const isDaemonArch = (arch: string | null): arch is (typeof DAEMON_ARCHES)[number] => (DAEMON_ARCHES as readonly (string | null)[]).includes(arch);

/** `reason` cut to what a close frame holds (123 bytes of UTF-8), never inside a character. */
export function closeReason(reason: string): string {
  if (Buffer.byteLength(reason) <= CLOSE_REASON_BYTES) return reason;
  let cut = "";
  for (const char of reason) {
    if (Buffer.byteLength(cut + char) > CLOSE_REASON_BYTES - 3) break;
    cut += char;
  }
  return `${cut}...`;
}

/** A limit of `perMinute` tries a minute by key: the pair route's by source address (`keyOf` peerKey: an IPv6 one by its
 *  /64), the daemon route's by the minted token's machine. */
export class MinuteLimit {
  readonly #tries = new Map<string, number[]>();
  constructor(
    private readonly perMinute: number,
    private readonly keyOf: (key: string) => string = (key) => key,
    private readonly now: () => number = Date.now,
    private readonly keys = LIMIT_KEYS,
  ) {}

  /** Counts a try by `key`: ok, or how long until the next is let in. */
  allow(given: string): { ok: true } | { ok: false; retryAfterMs: number } {
    const now = this.now();
    let key = this.keyOf(given);
    if (!this.#tries.has(key) && this.#tries.size >= this.keys) {
      for (const [known, at] of this.#tries) if (!at.some((one) => now - one < MINUTE_MS)) this.#tries.delete(known);
      // A table still full of keys trying now counts every key it has no room for as one: the table never grows past its
      // bound, and no key goes uncounted.
      if (this.#tries.size >= this.keys) key = OVERFLOW_KEY;
    }
    const recent = (this.#tries.get(key) ?? []).filter((at) => now - at < MINUTE_MS);
    if (recent.length >= this.perMinute) return { ok: false, retryAfterMs: recent[0]! + MINUTE_MS - now };
    this.#tries.set(key, [...recent, now]);
    return { ok: true };
  }
}

/** The pair route's limit: PAIR_TRIES_PER_MINUTE tries a minute by source address. */
export const pairTries = (now: () => number = Date.now, keys = LIMIT_KEYS): MinuteLimit => new MinuteLimit(PAIR_TRIES_PER_MINUTE, peerKey, now, keys);

/** A 429 for a limit's refusal, saying how long to wait. */
const limited = (what: string, retryAfterMs: number): ApiError => {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return new ApiError("rate_limited", `${what}; try again in ${seconds} s`, { retry_after_ms: retryAfterMs }, { "retry-after": String(seconds) });
};

const KINDS: ReadonlySet<string> = new Set(["linux", "desktop", "android", "ios", "browser", "embedded"]);
const OSES: ReadonlySet<string> = new Set(["linux", "windows", "macos", "android", "ios", "esp-idf"]);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Ordinary operator codes hash the normalized code alone. A board code is bound to its reservation. */
const boardCodeHash = (id: string, code: string) => sha256Hex(id + ":" + code);
/** A person's code has a hash of its own, so the operator's pairing never takes one, nor this the operator's. */
const ownedCodeHash = (code: string) => sha256Hex("owned:" + code);
/** One answer for a computer that is another person's, removed or unknown. */
export const noOwnedComputer = (id: string) => new ApiError("not_found", `no computer ${id} of this person in this workspace`);

/** A text the backend gives to be shown at the computer, in one line; or undefined. */
const shownText = (value: unknown): string | undefined => {
  const text = typeof value === "string" ? value.trim() : "";
  return text === "" || Array.from(text).length > OWNED_TEXT_MAX || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) ? undefined : text;
};

/** POST /v2/computers/pair's body checked: its code in its one form, the name, and the driver's hello; or input_invalid
 *  naming each field that is wrong. The protocol version is the caller's next check (pairRefusal), not this one's. */
export function pairBodyOf(body: unknown): { code: string; name: string; hello: HelloResult } {
  const issues: InputIssue[] = [];
  const said = isObject(body) ? body : {};
  if (!isObject(body)) issues.push({ field: "body", reason: "wrong_type", message: "the body is {code, name, hello}: the pairing code the console showed, the computer's name, and its driver's hello" });
  const code = pairingCodeOf(said.code);
  if (isObject(body) && code === undefined) issues.push({ field: "code", reason: "invalid", message: "code is the pairing code the console showed: eight letters and digits, such as K7PD-W3QX" });
  const name = typeof said.name === "string" ? said.name.trim() : "";
  if (isObject(body) && (name === "" || Array.from(name).length > PAIRED_NAME_MAX || /\p{Cc}/u.test(name))) {
    issues.push({ field: "name", reason: "invalid", message: `name is what you call the computer, 1 to ${PAIRED_NAME_MAX} characters on one line` });
  }
  const hello = said.hello;
  if (isObject(body)) {
    if (!isObject(hello)) issues.push({ field: "hello", reason: "wrong_type", message: "hello is the driver's own answer to hello: {protocol, version, os, kind, arch, groups}" });
    else {
      for (const field of ["protocol", "version", "arch"] as const) {
        if (typeof hello[field] !== "string" || hello[field] === "") issues.push({ field: `hello.${field}`, reason: "missing", message: `hello.${field} is a string, as the driver's hello answers it` });
      }
      if (typeof hello.os !== "string" || !OSES.has(hello.os)) issues.push({ field: "hello.os", reason: "invalid", message: `hello.os is one of ${[...OSES].join(", ")}` });
      if (typeof hello.kind !== "string" || !KINDS.has(hello.kind)) issues.push({ field: "hello.kind", reason: "invalid", message: `hello.kind is one of ${[...KINDS].join(", ")}` });
      if (!Array.isArray(hello.groups) || !hello.groups.every((group) => typeof group === "string")) issues.push({ field: "hello.groups", reason: "wrong_type", message: "hello.groups is a list of the driver's capability groups" });
    }
  }
  if (issues.length > 0) throw invalid(issues);
  return { code: code!, name, hello: hello as unknown as HelloResult };
}

/** Why a driver's hello may not pair here, in the version rule's words (attach.ts helloMismatch), or undefined: its
 *  protocol version must be one this server takes (helloProblem: 0.2 or a later 0.x). The words name the side to
 *  update, and the code stays good, for the driver once it is updated. */
export function pairRefusal(name: string, hello: HelloResult): string | undefined {
  const problem = helloProblem(hello.protocol, "server");
  if (!problem) return embeddedHelloProblem(hello);
  const update = laterProtocol(hello.protocol) ? "the server is older, so once whoever runs it updates it, pair" : `update the driver on ${name}, then pair`;
  return `${name}'s driver ${hello.version} ${problem}: ${update} with the same code`;
}

/** A paired computer as GET /v2/computers lists it under `paired`: whatever its hello says it is (its os and version, its
 *  device, its screen, its groups and features: the live hello's while it is attached, else its last one), the
 *  setting kinds it serves and why it serves none, whether it is attached now, its driver's build, and the run that holds it and until when.
 *  Nothing here is any one OS's: a driver on any OS is shown by the same fields. */
export type PairedView = {
  id: string;
  name: string;
  kind: string;
  serves: string[];
  /** When it serves no kind, why, naming what its driver lacks (servesNoKind); null when it serves one. */
  unserved: string | null;
  /** Why the network policy or a runner without a relay prevents runs from using this computer, even online. */
  runs_refused: string | null;
  os: string;
  os_version: string | null;
  device: { maker: string; model: string } | null;
  arch: string;
  screen: { width: number; height: number; scale: number } | null;
  groups: string[];
  features: Record<string, true | { off: string }>;
  driver: string;
  /** Its socket is up: in this server's hub, or relayed to the runner that holds its run. */
  online: boolean;
  held_by_run: string | null;
  held_until: string | null;
  /** The runner whose hub holds it for the run (its route, workspace/paired-route.ts); null while this server's hub does. */
  held_on: string | null;
  /** Why a run's route of it was refused or dropped, in words (its runner gone or restarted, it did not reach the runner
   *  in time), until it next attaches here; null when there is nothing to say. */
  hold_note: string | null;
  /** The pairing (createPairing's id) whose code paired it. */
  pairing: string;
  created_at: string;
  /** Its last hello: the live socket's while it is attached (never null while online), else the last one kept. */
  seen_at: string | null;
};

/** A person's computer as they are shown it: what it is and whether a run holds it, never the runner that has it. */
export type OwnedView = Omit<PairedView, "serves" | "unserved" | "runs_refused" | "features" | "held_until" | "held_on" | "hold_note" | "pairing">;
export function ownedView(view: PairedView): OwnedView {
  const { id, name, kind, os, os_version, device, arch, screen, groups, driver, online, held_by_run, created_at, seen_at } = view;
  return { id, name, kind, os, os_version, device, arch, screen, groups, driver, online, held_by_run, created_at, seen_at };
}

/** A hello's features as the list shows them: each that is on (true) or off with why ({off: words}); anything else a
 *  driver sent is left out, so a malformed hello never reaches the console as a shape it does not know. */
function featuresOf(features: unknown): Record<string, true | { off: string }> {
  if (!isObject(features)) return {};
  return Object.fromEntries(Object.entries(features).flatMap(([name, value]): [string, true | { off: string }][] => (value === true ? [[name, true]] : isObject(value) && typeof value.off === "string" ? [[name, { off: value.off }]] : [])));
}

/** `row` as GET /v2/computers lists it. `runsRefused`: why no run here can use it (RUNNER_APART_WORDS), or null. `route`:
 *  its route (workspace/paired-route.ts), which names the run that holds it and the runner whose hub does while a run's
 *  claim routed it there; `relayed`: its socket is relayed to that runner now (createAttachRoutes relayedPaired). */
export function pairedView(row: PairedComputerRow, hub: Pick<AttachHub, "online" | "since" | "hello" | "claimed" | "deadline">, serves: readonly string[], runsRefused: string | null = null, route: Route = EMPTY_ROUTE, relayed = false): PairedView {
  const paired = row.hello as Partial<HelloResult>;
  // Kind and os stay what it paired as (another is refused at hello); the rest follows its driver's live hello.
  const hello: Partial<HelloResult> = hub.hello(row.id) ?? paired;
  // A run's hold on a runner's hub is the route's; on this server's hub, the hub's own.
  const routed = route.runner !== null;
  const holder = routed ? route.run : (hub.claimed(row.id)?.[RUN_LABEL] ?? null);
  const until = routed ? (route.until === null ? undefined : new Date(route.until)) : holder === null ? undefined : hub.deadline(row.id);
  // The hub has the socket live before the store keeps its hello (attach's accept, then seen), so a list between the
  // two reads the hub's time: an online computer is never listed as never seen.
  const seen = hub.since(row.id)?.getTime() ?? row.seenAt;
  return {
    id: row.id,
    name: row.name,
    kind: String(paired.kind ?? ""),
    serves: [...serves],
    unserved: serves.length === 0 ? (servesNoKind(row.name, paired) ?? null) : null,
    runs_refused: runsRefused,
    os: String(paired.os ?? ""),
    os_version: typeof hello.osVersion === "string" ? hello.osVersion : null,
    device: hello.device && typeof hello.device.maker === "string" && typeof hello.device.model === "string" ? { maker: hello.device.maker, model: hello.device.model } : null,
    arch: String(hello.arch ?? paired.arch ?? ""),
    screen: hello.screen && [hello.screen.width, hello.screen.height, hello.screen.scale].every((n) => typeof n === "number") ? { width: hello.screen.width, height: hello.screen.height, scale: hello.screen.scale } : null,
    groups: Array.isArray(hello.groups) ? hello.groups.map(String) : [],
    features: featuresOf(hello.features),
    driver: hub.hello(row.id)?.version ?? row.driver,
    online: hub.online(row.id) || relayed,
    held_by_run: holder,
    held_until: until === undefined ? null : until.toISOString(),
    held_on: route.runner,
    hold_note: route.refused,
    pairing: row.pairingId,
    created_at: new Date(row.createdAt).toISOString(),
    seen_at: seen === null ? null : new Date(seen).toISOString(),
  };
}

/** The close ws starts on a frame it refuses (its receiver's error codes): 1009 for one over maxPayload, 1007 for text
 *  that is not UTF-8; any other is 1002. */
const RECEIVER_CLOSES: Readonly<Record<string, number>> = { WS_ERR_UNSUPPORTED_MESSAGE_LENGTH: 1009, WS_ERR_INVALID_UTF8: 1007 };

/** How the socket's liveness is timed: ATTACH_HEARTBEAT_MS and ATTACH_IDLE_MS, unless a test gives its own. */
export type AttachTiming = { readonly heartbeatMs: number; readonly idleMs: number };

/** One WebSocket as the hub takes it (attach.ts AttachSocket): text frames in and out; a ping each heartbeat; closed
 *  with ATTACH_CLOSE.idle once nothing (no frame, ping or pong) is heard for idleMs, and with ATTACH_CLOSE.binary on a
 *  binary frame. A frame over MAX_LINE_BYTES is the server's maxPayload, which closes it with 1009 itself. `closing` is
 *  told each close this side starts, when it starts: a peer that does not answer it (an idle one) ends the socket only
 *  once ws gives up on it. A socket paused is never idle (its pongs wait unread); it is heard again from its resume. */
export function attachSocketOf(ws: WebSocket, timing: AttachTiming = { heartbeatMs: ATTACH_HEARTBEAT_MS, idleMs: ATTACH_IDLE_MS }, closing?: (code: number, reason: string) => void): AttachSocket {
  const texts: ((text: string) => void)[] = [];
  const closes: ((code: number, reason: string) => void)[] = [];
  let ended: { code: number; reason: string } | undefined;
  let heard = Date.now();
  const hear = () => void (heard = Date.now());
  // A ping still unsent (behind frames a peer does not read): the next beat sends none, so pings never pile up.
  let pinging = false;
  const close = (code: number, reason: string) => {
    if (ws.readyState === ws.CLOSING || ws.readyState === ws.CLOSED) return;
    ws.close(code, closeReason(reason));
    closing?.(code, reason);
  };
  const beat = setInterval(() => {
    // A socket this side paused (a relay's backpressure, joinSockets) goes unread: its silence is this side's, not idle.
    if (ws.isPaused) hear();
    if (Date.now() - heard >= timing.idleMs) return close(ATTACH_CLOSE.idle, `nothing heard for ${Math.round(timing.idleMs / 1000)} s`);
    if (ws.readyState === ws.OPEN && !pinging) {
      pinging = true;
      ws.ping(undefined, undefined, () => void (pinging = false));
    }
  }, Math.min(timing.heartbeatMs, timing.idleMs));
  beat.unref();
  ws.on("ping", hear);
  ws.on("pong", hear);
  ws.on("message", (data, binary) => {
    hear();
    if (binary) return close(ATTACH_CLOSE.binary, "the attach binding takes text frames only");
    // The server's binaryType is nodebuffer: a message, fragmented or not, is one Buffer.
    const text = (data as Buffer).toString("utf8");
    for (const listener of texts) listener(text);
  });
  // A socket that errs (a frame over maxPayload, a broken frame) is closed by ws, which then emits close; ws stops reading
  // it there, so a peer's answer to that close may never be read: the close it started is told at once.
  ws.on("error", (error: Error & { code?: unknown }) => {
    if (typeof error.code === "string" && error.code.startsWith("WS_ERR_")) closing?.(RECEIVER_CLOSES[error.code] ?? 1002, error.message);
  });
  ws.on("close", (code, reason) => {
    clearInterval(beat);
    ended = { code, reason: reason.toString("utf8") };
    for (const listener of closes.splice(0)) listener(ended.code, ended.reason);
  });
  return {
    send: (text) => void (ws.readyState === ws.OPEN ? ws.send(text) : undefined),
    close,
    onText: (listener) => void texts.push(listener),
    onClose: (listener) => (ended ? listener(ended.code, ended.reason) : void closes.push(listener)),
  };
}

export interface AttachRoutesOptions {
  /** `settings`: where the paired computers' routes are (workspace/paired-route.ts); absent, no paired computer is
   *  routed (every one is this hub's on the server, and none is taken on a runner's listener). */
  readonly store: { readonly pairedComputers: PairedComputers; readonly ownedComputers?: OwnedComputers; readonly mintedTokens: MintedTokens; readonly settings?: RouteSettings };
  /** A person's own computers are paired and let in here (env-switch.ts OWNED_COMPUTERS_ENV); else none is, and one that
   *  dials is told so and dials again. On an API-only server and a runner's listener too. */
  readonly owned?: boolean;
  readonly hub: AttachHub;
  /** Told each event worth a line: a computer paired, attached, refused at its hello, removed; a machine's token minted
   *  or revoked. Never a code or a token, nor a token's hash. */
  readonly log?: (event: string, fields: Record<string, string>) => void;
  /** API-only accepts minted machines and, if granted, the one embedded driver's paired token. */
  readonly machinesOnly?: boolean;
  readonly embeddedGrant?: EmbeddedGrants;
  /** No runner in this server's process (ServeOptions.runnerApart): while no runner relays (`relayed`), a pairing code
   *  and the pair answer say no run here can use a paired computer, and what to do so one can (RUNNER_APART_WORDS).
   *  Not runnerApart, the route tick stops at its read while no route row is there and no box is relayed. */
  readonly runnerApart?: boolean;
  /** Whether a runner in a process of its own relays now (server.ts relayed), read at each pairing code and pair answer;
   *  absent: none does. */
  readonly relayed?: () => Promise<boolean>;
  /** The socket's liveness timing: the protocol's unless a test gives its own. */
  readonly timing?: AttachTiming;
  readonly now?: () => number;
  /** Told each socket taken, with its computer, before its hello: the binding's conformance run (attach-conformance.ts)
   *  watches the raw socket to see how a driver answers a close, a drop and a frame it must refuse. */
  readonly onSocket?: (computer: string, ws: WebSocket) => void;
  /** On the server: stops `run` as a person's Stop on its page does, for the person who pressed Stop at the paired
   *  computer it holds (ATTACH_CLOSE.stopped). `held` false: its runner went, and it had not taken the computer again, so
   *  it is stopped only while at work. `pressedAt`: the person pressed it there, told then (ms); absent for a computer
   *  removed from its account. Tried again when it throws (STOP_TRIES). */
  readonly onPersonStop?: (run: string, held: boolean, pressedAt?: number) => Promise<unknown>;
  /** A runner in a process of its own (dial-relay.ts): the tokens it mints name it and this incarnation, and the socket
   *  takes a machine's token only where its row names both. */
  readonly owner?: { readonly runner: string; readonly incarnation: string };
  /** The server's relay of a dial whose token another runner minted: where each runner's attach listener answers, and
   *  the hosts it may dial with the proxy's proof (live-reach.ts). Without it such a dial is refused 503. */
  readonly relay?: { readonly runners: Pick<Runners, "live">; readonly reach: LiveReach };
  /** On the server: the runner beside it in its process (Serve.beside, runner/beside.ts), whose run's route keeps a
   *  paired box in this hub. A route that names it and its incarnation is this hub's: the upgrade takes the box here,
   *  and the tick moves it here (from a runner apart that still has it) and never away. */
  readonly beside?: { readonly runner: string; readonly incarnation: string };
  /** On a server that serves its store beside others (shared-store.ts): which of them holds each paired computer. */
  readonly presence?: PairedPresence;
}

/** A request's Bearer token, or undefined. */
export const bearerOf = (authorization: string | undefined): string | undefined => /^Bearer (\S+)$/.exec(String(authorization ?? ""))?.[1];

/** Write the same HTTP refusal on the server and the runner's attach listener. */
export const denyAttach = (socket: Duplex, status: string, words = "", headers: Record<string, string> = {}) => {
  const lines = Object.entries({ ...headers, "content-type": "text/plain; charset=utf-8", "content-length": String(Buffer.byteLength(words)) }).map(([name, value]) => `${name}: ${value}\r\n`).join("");
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${lines}\r\n${words}`);
};

/** A close code one side of a relay may send the other: its own, or 1001 for one a peer may not send (1005, 1006). */
const sendable = (code: number): number => ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999) ? code : ATTACH_CLOSE.going);

const MIB = 1024 * 1024;
/** How often a Stop pressed at a computer is written before it is given up, and the wait after the first try, longer by as
 *  much after each. */
const STOP_TRIES = 5;
const STOP_RETRY_MS = 250;

/** Bytes a relay may queue toward one side before it stops reading the other (joinSockets): four frames of the most. */
export const RELAY_HIGH_WATER_BYTES = 4 * MAX_LINE_BYTES;
/** Bytes queued toward a side at or below which the relay reads the other side again. */
export const RELAY_LOW_WATER_BYTES = MAX_LINE_BYTES;
/** Bytes queued toward one side past which the relay closes both sides with RELAY_OVERFLOW_CLOSE: reached only when
 *  the reader's pause does not stop the other side's frames. */
export const RELAY_BUFFER_CAP_BYTES = 16 * MAX_LINE_BYTES;
/** The close both sides of a relay get when one side's queue passes its cap: policy violation, which a driver redials. */
export const RELAY_OVERFLOW_CLOSE = 1008;

/** Each relayed socket's close as its relay starts it (joinSockets): the socket read again, so its peer's answer is not
 *  left behind a pause, and the other side closed at once with the same code. */
const relayCloses = new WeakMap<WebSocket, (code: number, reason: string) => void>();

/** Closes an attach socket with `code` and `reason`: through its relay where joinSockets joined it, else as it is. */
export function closeAttach(ws: WebSocket, code: number, reason: string): void {
  const relayed = relayCloses.get(ws);
  if (relayed !== undefined) return relayed(code, reason);
  ws.close(code, closeReason(reason));
}

/** A relay's byte limits per direction (joinSockets), and who is told when one side's queue passes its cap. */
export interface RelayLimits {
  readonly highWaterBytes?: number;
  readonly lowWaterBytes?: number;
  readonly capBytes?: number;
  /** Told once, as the relay closes both sides: which side (0 the first socket, 1 the other) held `queued` bytes. */
  readonly onOverflow?: (side: 0 | 1, queued: number) => void;
}

/** Two WebSockets joined frame by frame, each an attach socket with `timing` (attachSocketOf: its idle close, its binary
 *  refusal, the server's maxPayload), each closing the other with its code and reason: once it ended, or as soon as it
 *  starts a close of its own, so an idle peer's close reaches the other side at once.
 *
 *  Each direction holds a bounded queue: once a side has more than `highWaterBytes` written to it and not yet sent, the
 *  relay stops reading the other side (ws pause), and reads it again once that queue is down to `lowWaterBytes`. A
 *  sender that keeps writing while its peer does not read waits on its own socket, not in this process's memory. A
 *  queue past `capBytes` (frames the pause did not stop) closes both sides with RELAY_OVERFLOW_CLOSE. */
export function joinSockets(one: WebSocket, other: WebSocket, timing?: AttachTiming, limits: RelayLimits = {}): void {
  const high = limits.highWaterBytes ?? RELAY_HIGH_WATER_BYTES;
  const low = limits.lowWaterBytes ?? RELAY_LOW_WATER_BYTES;
  const cap = limits.capBytes ?? RELAY_BUFFER_CAP_BYTES;
  const raw = [one, other] as const;
  const sides: AttachSocket[] = [];
  // A side's close reads the other again, so its close handshake is not left waiting behind a pause.
  const closeOther = (at: number, code: number, reason: string) => {
    raw[1 - at]!.resume();
    sides[1 - at]!.close(sendable(code), reason);
  };
  const [a, b] = raw.map((ws, at) => attachSocketOf(ws, timing, (code, reason) => closeOther(at, code, reason)));
  sides.push(a!, b!);
  raw.forEach((ws, at) => relayCloses.set(ws, (code, reason) => {
    ws.resume();
    sides[at]!.close(code, reason);
  }));
  let overflowed = false;
  const forward = (from: 0 | 1) => (text: string) => {
    const [source, target] = [raw[from], raw[1 - from]!];
    if (target.readyState !== target.OPEN || overflowed) return;
    target.send(text, () => {
      if (source.isPaused && target.bufferedAmount <= low) source.resume();
    });
    const queued = target.bufferedAmount;
    if (queued > cap) {
      overflowed = true;
      limits.onOverflow?.((1 - from) as 0 | 1, queued);
      const reason = `the relay held more than ${Math.round(cap / MIB)} MiB for a side that does not read`;
      for (const side of sides) side.close(RELAY_OVERFLOW_CLOSE, reason);
      return;
    }
    if (queued > high && !source.isPaused) source.pause();
  };
  a!.onText(forward(0));
  b!.onText(forward(1));
  a!.onClose((code, reason) => closeOther(0, code, reason));
  b!.onClose((code, reason) => closeOther(1, code, reason));
}

/** The attach socket's 401: a token no paired computer or hosted machine has good. */
const TOKEN_REFUSED = "no paired computer or hosted machine has this token: pair the computer again from the console's Computers page (a hosted machine's token ends at its delete or its backstop)";
/** The daemon route's 401: a token no hosted machine has good. */
const MACHINE_TOKEN_REFUSED = "no hosted machine has this token: a machine's token ends at its delete or its backstop";

/** A minted machine's dial, as the words about it say it: by its run where its create named one, the machine after;
 *  else by the machine. Never its token. */
const dialOf = (row: Pick<MintedTokenRow, "run" | "machine">): string => (row.run !== null ? `a dial for run ${row.run} (machine ${row.machine})` : `a dial for machine ${row.machine}`);

/** Why a minted machine's socket closed at its token's revoke. */
const machineGone = (machine: string): string => `${machine} was deleted: its token ends`;

/** The pairing routes, the attach socket and the daemon route over one store and one hub, and the tokens a dial
 *  provider mints. */
export function createAttachRoutes(options: AttachRoutesOptions) {
  const { store, hub, log = () => {}, now = Date.now } = options;
  /** Why no run here can use a paired computer, read at each answer: on a server whose runner runs apart, while no
   *  runner relays. */
  const runsRefused = async (): Promise<string | null> => (options.runnerApart !== true || (await options.relayed?.()) === true ? null : RUNNER_APART_WORDS);
  const paired = store.pairedComputers;
  /** The computers that belong to a person, where they are served. */
  const owned = options.owned === true ? store.ownedComputers : undefined;
  const minted = store.mintedTokens;
  const settings = store.settings;
  const tries = pairTries(now);
  const fetches = new MinuteLimit(DAEMON_FETCHES_PER_MINUTE, undefined, now);
  const sockets = new Set<WebSocket>();
  /** The hosted machines whose socket is in this hub, by name: the socket `letGo` closes. */
  const machineHome = new Map<string, WebSocket>();
  /** The machines this runner let go for the run's next one (letGo): their redial is turned away here until a claim here
   *  takes one back, though the token's row names this runner until the next claim moves it. */
  const letGone = new Set<string>();
  /** The stops a person pressed at their computer, still being written (personStopped): the close waits for them. */
  const stopping = new Set<Promise<void>>();
  let closing = false;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_LINE_BYTES, clientTracking: false, handleProtocols: (asked) => attachSubprotocolOf([...asked]) ?? false });
  /** The upgrades of hosted machines, made for a run or not: their answer says how long such a machine waits between two dials at most. */
  const machineDials = new WeakSet<IncomingMessage>();
  wss.on("headers", (headers, req) => {
    if (machineDials.has(req)) headers.push(`${ATTACH_REDIAL_MAX_HEADER}: ${ATTACH_MACHINE_REDIAL_MAX_MS / 1000}`);
  });

  // The server's side of the paired computers' routes (no owner: this is the server, not a runner's listener).
  /** Each paired computer whose socket is in this hub, by its id: the socket the tick closes for a move. */
  const home = new Map<string, WebSocket>();
  /** Each paired computer whose socket this server relays, by its id: the box's socket and the runner it goes to. */
  const relayedPaired = new Map<string, { readonly ws: WebSocket; readonly runner: string; readonly incarnation: string }>();
  /** Each paired computer the tick closed for a move, and when: mid-redial until PAIRED_BRING_MS after, never refused
   *  as not attached meanwhile. */
  const moving = new Map<string, number>();
  /** Each paired computer whose relayed dial is opening now. */
  const dialing = new Set<string>();
  /** The paired computers (not removed) by id, with their names: read once at the first tick, then kept by this
   *  server's own pair and remove answers (only the server writes paired rows). */
  let known: Map<string, string> | undefined;
  /** The pair (its name) and remove (null) answers given while that first read is pending, by computer id: its snapshot
   *  may predate them (on Postgres a read and a write are separate connections), so they go over it before it is
   *  `known`. A read that starts after an answer's commit sees it, so an answer given while no read is pending needs no
   *  keeping, and a read that fails leaves the answers to the next one. */
  let early: Map<string, string | null> | undefined;
  /** The servers' word of who holds each paired computer: kept only where several share the store. A write that fails is
   *  logged, and the next renewal writes it again. Resolves to whether the others are told (or there are none). */
  const presence = options.presence;
  const told = async (id: string, write: Promise<unknown> | undefined): Promise<boolean> => {
    try {
      await write;
      return true;
    } catch (error) {
      log("computer_presence_unkept", { computer: id, error: error instanceof Error ? error.message : String(error), level: "error" });
      return false;
    }
  };
  /** Whether a tick is running: the interval does not wait on one, and a tick then does nothing. */
  let ticking = false;

  /** A pair (`name`) or a remove (null) answered: told to `known`, or kept for the first read while it is pending. */
  function note(id: string, name: string | null): void {
    if (known === undefined) return void early?.set(id, name);
    if (name === null) known.delete(id);
    else known.set(id, name);
  }

  /** The paired computers by id: `known`, or the first read, with the answers given meanwhile over its snapshot. */
  async function knownNow(): Promise<Map<string, string>> {
    // Another server of the store pairs and removes too: read each time.
    if (presence !== undefined) return new Map((await paired.list()).map((row) => [row.id, row.name]));
    if (known !== undefined) return known;
    early = new Map();
    try {
      const read = new Map<string, string>((await paired.list()).map((row) => [row.id, row.name]));
      for (const [id, name] of early) {
        if (name === null) read.delete(id);
        else read.set(id, name);
      }
      // In the same step as the answers' merge, so none given after it misses `known`.
      known = read;
      return read;
    } finally {
      early = undefined;
    }
  }

  /** Whether `route` is a run's of the runner beside this server, in this process (`beside`): the box's place is this
   *  hub. A route of an earlier server's runner beside it names another runner (a new name and incarnation at each
   *  start), so it is stale as any runner's that is gone. */
  const besideRoute = (route: Route): boolean => options.beside !== undefined && route.runner === options.beside.runner && route.incarnation === options.beside.incarnation;

  /** POST /v2/computers/pairings: a new code, good once until it expires. The store keeps its hash. */
  async function createPairing(): Promise<{ id: string; code: string; expires_at: string; runs_refused: string | null }> {
    const code = newPairingCode();
    const id = `pairing-${randomBytes(9).toString("base64url")}`;
    const expiresAt = now() + PAIRING_CODE_TTL_MS;
    await paired.addCode(id, sha256Hex(code), expiresAt);
    return { id, code, expires_at: new Date(expiresAt).toISOString(), runs_refused: await runsRefused() };
  }

  async function createEmbeddedPairing(grant: EmbeddedGrant): Promise<{ code: string; expires_at: string }> {
    const id = embeddedPairingId(grant);
    const code = newPairingCode();
    const expiresAt = now() + PAIRING_CODE_TTL_MS;
    if (!await paired.reserveCode(id, boardCodeHash(id, code), expiresAt, grant.computer)) {
      throw new ApiError("name_taken", "This reservation has already paired. A new enrollment needs a fresh computer id.");
    }
    return { code, expires_at: new Date(expiresAt).toISOString() };
  }

  /** POST /v2/computers/pair: the code traded for the computer's id and token, once; `address` the try's source. */
  async function pair(body: unknown, address: string, grants?: EmbeddedGrants): Promise<{ computer: string; token: string; runs_refused: string | null }> {
    const allowed = tries.allow(address);
    if (!allowed.ok) throw limited("too many pairing tries from this address", allowed.retryAfterMs);
    const { code, name, hello } = pairBodyOf(body);
    let grant: EmbeddedGrant | undefined;
    if (grants) {
      if (!isObject(body) || !hasExactFields(body, BODY_FIELDS.pairEmbeddedDevice) ||
          !grants.some((item) => matchesProfile(hello, item.profile))) {
        throw new ApiError("input_invalid", "Send only code, name and the reserved device's protocol 0.3 hello.");
      }
      // Only the code selects a reservation. Even if two profiles could distinguish a collision,
      // reject ambiguous live codes. The exchange below rechecks the scoped hash and its expiry.
      const pairing = await paired.reservationFor(grants.map((item) => boardCodeHash(embeddedPairingId(item), code)));
      grant = grants.find((item) => embeddedPairingId(item) === pairing);
      if (!grant) throw new ApiError("not_found", "No such embedded pairing code.");
      if (!matchesProfile(hello, grant.profile)) throw new ApiError("input_invalid", "The hello does not match the reserved device.");
    }
    const refused = pairRefusal(name, hello);
    if (refused) throw invalid([{ field: "hello.protocol", reason: "invalid", message: refused }]);
    // A hello that serves no kind pairs a computer no agent could pick: refused, the code kept for the updated driver.
    const unserved = grant?.profile === "thermometer.v1" ? undefined : servesNoKind(name, hello);
    if (unserved) throw invalid([{ field: "hello.groups", reason: "invalid", message: unserved }]);
    const id = grant?.computer ?? newPairedId();
    const codeHash = grant ? boardCodeHash(embeddedPairingId(grant), code) : sha256Hex(code);
    const token = newMachineToken();
    const made = await paired.pair(codeHash, { id, name, hello: hello as unknown as Record<string, unknown>, labels: {}, tokenSha256: sha256Hex(token) });
    if (!made) throw new ApiError("not_found", grant ? "No such embedded pairing code." : "no such pairing code: make a new one on the console's Computers page");
    log("computer_paired", { computer: id, kind: hello.kind, os: hello.os, driver: hello.version });
    note(id, name);
    return { computer: id, token, runs_refused: grant ? null : await runsRefused() };
  }

  const ownedHere = (): OwnedComputers => {
    if (owned === undefined) throw new ApiError("not_found", "A person's own computers are not served here.");
    return owned;
  };

  /** POST /v2/owned-computers/pairings: a code for `owner`'s next computer, in place of an unused one before.
   *  `account` and `place`: what the backend calls the person and the workspace, shown at the computer. */
  async function createOwnedPairing(owner: DeviceOwner, body: unknown): Promise<{ code: string; expires_at: string }> {
    const rows = ownedHere();
    const said = isObject(body) ? body : {};
    const [account, place] = [shownText(said.account), shownText(said.place)];
    if (account === undefined || place === undefined || !hasExactFields(said, BODY_FIELDS.createOwnedPairing)) {
      throw new ApiError("input_invalid", `Send only account and place: what the person and the workspace are called at the computer, each 1 to ${OWNED_TEXT_MAX} characters on one line.`);
    }
    if ((await rows.list(owner)).length >= OWNED_COMPUTERS_MAX) throw new ApiError("name_taken", `This person has ${OWNED_COMPUTERS_MAX} computers in this workspace: remove one first.`);
    const code = newPairingCode();
    const expiresAt = now() + PAIRING_CODE_TTL_MS;
    await rows.addCode({ id: `pairing-${randomBytes(9).toString("base64url")}`, codeSha256: ownedCodeHash(code), expiresAt, owner, account, place });
    return { code, expires_at: new Date(expiresAt).toISOString() };
  }

  /** The live code a computer's request holds, or undefined, which its route answers as a request with no credential: a
   *  body without a code, a wrong, used or late one, a server that keeps none, and an address past its tries are all one,
   *  so nobody without a code learns that people pair computers here. Each request counts as a try. */
  const ownedCode = async (body: unknown, address: string): Promise<{ rows: OwnedComputers; hash: string; found: Pick<OwnedPairingCode, "owner" | "account" | "place"> } | undefined> => {
    if (owned === undefined || !tries.allow(address).ok) return undefined;
    const code = isObject(body) ? pairingCodeOf(body.code) : undefined;
    if (code === undefined) return undefined;
    const hash = ownedCodeHash(code);
    const found = await owned.codeFor(hash);
    return found && { rows: owned, hash, found };
  };

  /** POST /v2/owned-computers/pairings/owner: whose computer a code would make this one, for its person to read there and
   *  agree to. The code stays good. Undefined: `ownedCode`. */
  async function readOwnedPairing(body: unknown, address: string): Promise<{ owner: string; account: string; place: string } | undefined> {
    const held = await ownedCode(body, address);
    if (held === undefined) return undefined;
    if (!hasExactFields(body as Record<string, unknown>, BODY_FIELDS.readOwnedPairing)) throw new ApiError("input_invalid", "Send only code.");
    return { owner: ownerMark(held.found.owner), account: held.found.account, place: held.found.place };
  }

  /** POST /v2/owned-computers/pair: the code traded for the computer's id and token, once, by the computer whose person
   *  agreed to `owner` there. Whose it is comes from the code alone; an `owner` that is not the code's leaves it good.
   *  Undefined: `ownedCode`, and the second of two that pair with one code. */
  async function pairOwned(body: unknown, address: string): Promise<{ computer: string; token: string; account: string; place: string } | undefined> {
    const held = await ownedCode(body, address);
    if (held === undefined) return undefined;
    const { rows, hash, found } = held;
    const said = body as Record<string, unknown>;
    if (!hasExactFields(said, BODY_FIELDS.pairOwnedComputer)) throw new ApiError("input_invalid", "Send only code, name, hello and owner, as the pairing's owner answer gave it.");
    const { name, hello } = pairBodyOf(said);
    const refused = pairRefusal(name, hello);
    if (refused) throw invalid([{ field: "hello.protocol", reason: "invalid", message: refused }]);
    const unserved = hello.kind === "embedded" ? `${name} is a board, which no person's pairing takes` : servesNoKind(name, hello);
    if (unserved) throw invalid([{ field: "hello.groups", reason: "invalid", message: unserved }]);
    if (said.owner !== ownerMark(found.owner)) throw invalid([{ field: "owner", reason: "invalid", message: "owner is not whom this code is for: ask again, and show the person what it answers" }]);
    const id = newPairedId();
    const token = newMachineToken();
    if (!await rows.pair(hash, found.owner, { id, name, hello: hello as unknown as Record<string, unknown>, labels: {}, tokenSha256: sha256Hex(token) })) return undefined;
    log("computer_paired", { computer: id, kind: hello.kind, os: hello.os, driver: hello.version });
    return { computer: id, token, account: found.account, place: found.place };
  }

  /** DELETE /v2/owned-computers/{id}: `owner`'s computer removed, as remove does the operator's. */
  async function removeOwned(id: string, owner: DeviceOwner): Promise<void> {
    const rows = ownedHere();
    const row = await rows.get(id);
    if (row === undefined || !(await rows.revoke(id, owner))) throw noOwnedComputer(id);
    await removedOwned(row);
  }

  /** DELETE /v2/owned-computers: every computer of `owner`'s here removed, and a code of theirs not used yet: the backend's
   *  one call when the person may no longer have them (they left the workspace, their account ended). Served with the
   *  switch off too: those paired before stay in the store, and would come back with it. */
  async function withdrawOwned(owner: DeviceOwner): Promise<{ removed: string[] }> {
    const rows = await (store.ownedComputers ?? ownedHere()).withdraw(owner);
    // Each cut though another's route could not be removed; all of them are dead in the store already.
    await Promise.all(rows.map(removedOwned));
    return { removed: rows.map(({ id }) => id) };
  }

  /** A person's computer, revoked in the store: cut off, then the run that had it stopped as a Stop pressed there stops one.
   *  It has no other computer to go on with, and would spend on one that no longer answers. */
  async function removedOwned({ id, name }: Pick<PairedComputerRow, "id" | "name">): Promise<void> {
    // Read before the cut, which ends the run's hold and takes the route away.
    const claimed = hub.claimed(id)?.[RUN_LABEL];
    const at = now();
    const route = settings === undefined ? EMPTY_ROUTE : await seeRoute(settings, id).then((seen) => seen.route, (error: unknown) => {
      log("computer_removal_route_unread", { computer: id, error: error instanceof Error ? error.message : String(error), level: "error" });
      return EMPTY_ROUTE;
    });
    await removed(id, `${name} was removed from its account: pair it again to use it`);
    if (options.onPersonStop === undefined) return;
    kept(id, stopRunOf(id, claimed, async () => route, at).then((run) => void (run && log("computer_removal_stopped_run", { computer: id, run }))));
  }

  /** DELETE /v2/computers/{id}: its token revoked, a run's hold on it ended, its socket closed with 4401 (a relayed one
   *  too, which the relay carries to the runner's hub), and its route gone. */
  async function remove(id: string): Promise<void> {
    const row = await paired.get(id);
    if (row === undefined || row.revokedAt !== null || !(await paired.revoke(id))) throw new ApiError("not_found", `no paired computer ${id}: GET /v2/computers lists them under paired`);
    note(id, null);
    await removed(id, `${row.name} was removed from this server's console: pair it again to use it`);
  }

  /** Paired computer `id`, revoked in the store: a run's hold on it ended and its socket closed in the words `gone`, and
   *  its route removed. */
  async function removed(id: string, gone: string): Promise<void> {
    hub.revoke(id, gone);
    const relayed = relayedPaired.get(id);
    if (relayed !== undefined) closeAttach(relayed.ws, ATTACH_CLOSE.unauthorized, gone);
    // Not in the revoke's transaction: a route left by a crash between the two names a revoked computer, whose token
    // the upgrade refuses anyway, and the tick removes it.
    await settings?.remove(routeKeyOf(id)).catch((error: unknown) => log("computer_route_unremoved", { computer: id, error: error instanceof Error ? error.message : String(error), level: "error" }));
    log("computer_removed", { computer: id });
  }

  /** A dial provider's tokens (computer package MachineTokens): a new one per create, kept as its SHA-256 by the machine
   *  (its name, from its create's request id) until `expiresAt` (its backstop); a revoke (its delete) ends it and closes
   *  its socket with 4401. */
  const machineTokens: MachineTokens = {
    async mint(machine, { kind, os, arch, expiresAt, run }) {
      const until = expiresAt.getTime();
      if (!Number.isFinite(until)) throw new TypeError(`a machine token's expiresAt is a time, not ${JSON.stringify(expiresAt)}`);
      const token = newMachineToken();
      await minted.mint({ machine, tokenSha256: sha256Hex(token), kind, os, arch, expiresAt: until, ...(options.owner ?? {}), ...(run !== undefined ? { run } : {}) });
      log("machine_token_minted", { ...(run !== undefined ? { run } : {}), machine, kind, os, arch, expires_at: new Date(until).toISOString() });
      return token;
    },
    async revoke(machine) {
      await minted.revoke(machine);
      hub.revoke(machine, machineGone(machine));
      log("machine_token_revoked", { machine });
    },
    // The server's relay refusal of this machine's dial, kept on its token's row (relayDial): the minting runner's
    // create, waiting on its own hub, ends in these words at once.
    async refused(machine) {
      return (await minted.get(machine))?.refused ?? undefined;
    },
  };

  /** The hand-over of a run's dialing machine between two runners (dial-handover.ts): a runner's listener alone. */
  const handover: DialHandover | undefined = options.owner === undefined ? undefined : {
    holder: options.owner,
    letGo(machine) {
      letGone.add(machine);
      const ws = machineHome.get(machine);
      if (ws !== undefined) closeAttach(ws, ATTACH_CLOSE.going, "its run moves to another runner");
      log("machine_let_go", { machine });
    },
    async take(move, claim) {
      if (!(await minted.move({ ...move, to: options.owner! }, claim))) return false;
      letGone.delete(move.machine);
      log("machine_taken_over", { run: claim.runId, machine: move.machine });
      return true;
    },
  };

  /** Who dials the attach socket, as the hub takes it: a paired computer by its id, or a minted machine by its name (its
   *  hello must say the kind, os and arch it was minted for). `standing` reads its row again once the hub has the socket:
   *  `revoked` (its token is gone: closed with 4401 in `gone`, pair again) or, for a paired computer on a runner's
   *  listener, `moved` (its route no longer names this runner and incarnation: closed with 1001 in `moved`, its redial
   *  routed, its pairing kept). `seen` keeps a paired computer's hello. Its log lines are `<event>_attached` and
   *  `<event>_refused`. */
  type Dialer = { computer: PairedComputer; field: string; event: string; gone: string; moved: string; standing: () => Promise<"good" | "revoked" | "moved">; seen: (hello: HelloResult) => Promise<void> };
  const pairedDialer = (row: PairedComputerRow, rows: Pick<PairedComputers, "get" | "seen">): Dialer => ({
    computer: pairedOf(row),
    field: "computer",
    event: "computer",
    gone: `${row.name} was removed from this server's console: pair it again to use it`,
    moved: `${row.name} moved while it said hello: its route left this runner, and its redial goes where the route says`,
    // Revoked first: a removal drops the route too. On a runner's listener the route must still name this runner and
    // incarnation; one that left it (a cancelled bring, a run moved) is a move, never a revoke.
    standing: async () => ((await rows.get(row.id))?.revokedAt !== null ? "revoked" : options.owner !== undefined && !(await routedHere(row.id)) ? "moved" : "good"),
    seen: (hello) => rows.seen(row.id, hello as unknown as Record<string, unknown>),
  });

  /** Whether paired computer `id`'s route names this runner's listener (`owner`) and its incarnation. */
  async function routedHere(id: string): Promise<boolean> {
    if (options.owner === undefined || settings === undefined) return false;
    const { route } = await seeRoute(settings, id);
    return route.runner === options.owner.runner && route.incarnation === options.owner.incarnation;
  }
  const machineDialer = (row: MintedTokenRow): Dialer => ({
    computer: mintedComputer(row.machine, { kind: row.kind as ComputerKind, os: row.os as ComputerOs, arch: row.arch }),
    field: "machine",
    event: "machine",
    gone: machineGone(row.machine),
    moved: `${row.machine} moved to its run's next runner: its redial goes there`,
    // Its row again: revoked, or handed to the run's next runner meanwhile (MintedTokens.move), which is a move.
    standing: async () => {
      const at = await minted.get(row.machine);
      return at === undefined || at.revokedAt !== null ? "revoked" : options.owner !== undefined && (letGone.has(row.machine) || !takes(at)) ? "moved" : "good";
    },
    seen: async () => undefined,
  });

  /** The minted machine whose good token `authorization` bears (Bearer), or undefined. */
  async function machineBy(authorization: string | undefined): Promise<MintedTokenRow | undefined> {
    const bearer = bearerOf(authorization);
    return bearer?.startsWith(ATTACH_TOKEN_PREFIX) ? minted.byToken(sha256Hex(bearer)) : undefined;
  }

  /** Whether the socket here takes `row`'s machine: on a runner's listener (owner), only a token that runner minted in
   *  this incarnation; on the server, one its own process minted (another runner's is relayed, `relayDial`). */
  const takes = (row: MintedTokenRow): boolean => (options.owner ? row.runner === options.owner.runner && row.incarnation === options.owner.incarnation : row.runner === null);

  /** A dial the server relays to a runner's listener, as relayDial takes it: the runner and incarnation its row names,
   *  `token` (the header that names its token on the hop: a machine's bearer, a paired box's SHA-256 alone), the dial in
   *  words (never its token), how that runner stands to it ("made it", "holds it"), the tails of the words for a runner
   *  gone and one restarted, its log event's prefix and fields, `keep` (where its refusal is kept: `stale` when the
   *  runner is gone or restarted), and `joined`, told the box's socket once the relay is up. */
  type RelayTarget = {
    readonly runner: string;
    readonly incarnation: string | null;
    readonly token: Record<string, string>;
    readonly subject: string;
    readonly whose: string;
    readonly gone: string;
    readonly restarted: string;
    readonly event: "machine" | "computer";
    readonly named: Record<string, string>;
    readonly keep: (words: string, stale: boolean) => Promise<unknown>;
    readonly joined?: (ws: WebSocket) => void;
  };

  /** A minted machine's dial to the runner that minted it, as relayDial takes it. */
  const machineTarget = (row: MintedTokenRow, bearer: string): RelayTarget => {
    const runner = row.runner!;
    return {
      runner, incarnation: row.incarnation, token: { authorization: `Bearer ${bearer}` }, subject: dialOf(row), whose: "made it",
      gone: "its run makes a new machine at its next claim",
      restarted: `runner ${runner}, which made it, restarted since, and the machine was its earlier process's: its run makes a new machine at its next claim`,
      event: "machine", named: { ...(row.run !== null ? { run: row.run } : {}), machine: row.machine, runner },
      // Kept on the token's row, where the runner's create waiting for this machine reads it (MachineTokens refused).
      keep: (words) => minted.refuse(sha256Hex(bearer), words),
    };
  };

  /** A paired computer's dial to the runner its route names (`seen`: the route's row as read), as relayDial takes it. A
   *  stale route's refusal drops the route and keeps its words on the row, in one compare-and-set on the row as read: the
   *  box's next dial lands in this hub. Any other refusal is noted on the route, so the claim waiting for the box ends at
   *  once in its words. */
  const pairedTarget = (row: PairedComputerRow, route: Route, seen: unknown, bearer: string): RelayTarget => {
    const runner = route.runner!;
    return {
      runner, incarnation: route.incarnation, token: { [RELAY_TOKEN_HEADER]: sha256Hex(bearer) }, subject: `${row.name} (${row.id}) for run ${route.run}`, whose: "holds it",
      gone: ROUTE_COMES_BACK,
      restarted: routeRestartedWords(runner),
      event: "computer", named: { run: route.run!, computer: row.id, runner },
      // Read again and tried again while the row still holds this route (the tick may have noted it meanwhile).
      keep: async (words, stale) => {
        let was = seen;
        let current = route;
        for (let tried = 0; tried < 5; tried++) {
          if (await replaceRoute(settings!, row.id, was, stale ? { ...EMPTY_ROUTE, run: route.run, until: now() + DROPPED_RUN_MS, refused: words } : { ...current, refused: words })) return true;
          const again = await seeRoute(settings!, row.id);
          if (again.route.runner !== route.runner || again.route.incarnation !== route.incarnation || again.route.run !== route.run) return false;
          ({ seen: was, route: current } = again);
        }
        return false;
      },
      joined: (ws) => {
        dialing.delete(row.id);
        relayedPaired.set(row.id, { ws, runner, incarnation: route.incarnation! });
        ws.once("close", (code) => {
          if (relayedPaired.get(row.id)?.ws !== ws) return;
          relayedPaired.delete(row.id);
          if (code === ATTACH_CLOSE.stopped) personStopped(row);
          left(row.id);
        });
        void told(row.id, presence?.attached(row.id, true, () => relayedPaired.get(row.id)?.ws === ws));
        // A note an earlier dial left on the route (not attached now) goes, now that the box is there.
        if (route.refused !== null) void replaceRoute(settings!, row.id, seen, { ...route, refused: null }).catch(() => undefined);
      },
    };
  };

  /** The server's relay of a dial (its token `bearer`) to the runner its row names (`target`): refused 503 in words that
   *  name the dial (its run, then the machine or the computer), never its token, where that runner keeps no fresh
   *  listener, restarted since, answers at a host this server does not dial, or does not take it; else the box's socket
   *  is joined to one opened to the runner's listener with the proxy's proof for this token, runner and incarnation, each
   *  with this module's limits. The token goes on that hop as `target.token` names it: a paired box's never as itself. */
  async function relayDial(target: RelayTarget, bearer: string, req: IncomingMessage, socket: Duplex, head: Buffer, deny: (status: string, words?: string) => void): Promise<void> {
    const { runner, named, event } = target;
    // Kept before the answer, so whoever reads the row after the 503 (the waiting create, the box's next dial) reads it.
    // The box and the row get `told` where the words name where the runner answers (an internal host and port, a
    // socket's error): the row's words reach a person too (a paired box's hold note, the waiting claim's failure, a
    // minted machine's create), so those stay in the log line alone.
    const refuse = async (why: string, stale = false, told = why): Promise<void> => {
      const said = `${target.subject}: ${told}`;
      log(`${event}_relay_refused`, { ...named, why: `${target.subject}: ${why}`, level: "warn" });
      await target.keep(said, stale).catch((error: unknown) => log(`${event}_relay_refusal_unkept`, { ...named, error: error instanceof Error ? error.message : String(error), level: "error" }));
      deny("503 Service Unavailable", said);
    };
    if (options.relay === undefined) return refuse(`runner ${runner} ${target.whose}, and this server relays no dial to a runner`);
    const at = (await liveRelays(options.relay.runners)).find((row) => row.runner === runner);
    if (at === undefined) return refuse(`runner ${runner}, which ${target.whose}, is not running now (no attach listener of its has said it is there for ${RUNNER_STALE_MS / 1000} s): ${target.gone}`, true);
    if (at.incarnation !== target.incarnation) return refuse(target.restarted, true);
    const host = dialHost(at.host, options.relay.reach);
    if (host === undefined) return refuse(`runner ${runner}, which ${target.whose}, answers at ${at.host}, which is not one of this server's runners' hosts (AGENTRUN_RUNNER_HOSTS)`, false, `runner ${runner}, which ${target.whose}, answers at a host this server does not dial (AGENTRUN_RUNNER_HOSTS)`);
    const proofs = relayProofHeaders(options.relay.reach, { tokenSha256: sha256Hex(bearer), runner, incarnation: at.incarnation });
    const upstream = new WebSocket(`ws://${host}:${at.port}${ATTACH_PATH}`, ATTACH_SUBPROTOCOL, {
      headers: { ...target.token, ...proofs },
      maxPayload: MAX_LINE_BYTES, perMessageDeflate: false, followRedirects: false, handshakeTimeout: RELAY_CONNECT_MS,
    });
    let settled = false;
    upstream.once("unexpected-response", (_request, res) => {
      settled = true;
      res.resume();
      upstream.terminate();
      void refuse(`runner ${runner}, which ${target.whose}, did not take it (HTTP ${res.statusCode})`);
    });
    upstream.on("error", (error) => {
      if (settled) return;
      settled = true;
      // The library's words name the address and the step, never a header.
      void refuse(`runner ${runner}, which ${target.whose}, did not answer at ${host}:${at.port} (${error.message})`, false, `runner ${runner}, which ${target.whose}, did not answer`);
    });
    upstream.once("open", () => {
      settled = true;
      if (socket.destroyed || closing) {
        upstream.terminate();
        return void socket.destroy();
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        for (const one of [ws, upstream]) {
          sockets.add(one);
          one.once("close", () => sockets.delete(one));
        }
        // The side that did not read: 0 the box's socket, 1 the runner's listener.
        joinSockets(ws, upstream, options.timing, { onOverflow: (side, queued) => log(`${event}_relay_overflow`, { ...named, unread: side === 0 ? "box" : "runner", queued_bytes: String(queued), level: "warn" }) });
        target.joined?.(ws);
        log(`${event}_relayed`, named);
      });
    });
  }

  /** A paired computer's dial on the server, its route read (`seen`, `route`): relayed to the runner the route names,
   *  marked as dialing (the tick refuses no box mid-dial) until the relay is up or refused. */
  async function relayPaired(row: PairedComputerRow, route: Route, seen: unknown, bearer: string, req: IncomingMessage, socket: Duplex, head: Buffer, deny: (status: string, words?: string) => void): Promise<void> {
    const done = () => void dialing.delete(row.id);
    dialing.add(row.id);
    socket.once("close", done);
    try {
      // Told before the dial: another server's tick calls no box missing while this one relays it.
      await told(row.id, presence?.moving(row.id, PAIRED_BRING_MS));
      if (socket.destroyed) return done();
      await relayDial(pairedTarget(row, route, seen, bearer), bearer, req, socket, head, (status, words) => (done(), deny(status, words)));
    } catch (error) {
      done();
      throw error;
    }
  }

  /** GET /v2/computers/daemon?arch=: the path of this server's computerd build for `arch`, for the minted machine whose
   *  token `authorization` bears. 401 for a token no machine has good (unknown, revoked or past its end); 429 past
   *  DAEMON_FETCHES_PER_MINUTE a minute by one machine; 422 for an arch with no build. */
  async function daemon(authorization: string | undefined, arch: string | null): Promise<string> {
    const machine = await machineBy(authorization);
    if (machine === undefined) throw new ApiError("unauthenticated", MACHINE_TOKEN_REFUSED, {}, { "www-authenticate": "Bearer" });
    const allowed = fetches.allow(machine.machine);
    if (!allowed.ok) throw limited("too many daemon fetches with this machine's token", allowed.retryAfterMs);
    if (!isDaemonArch(arch)) throw invalid([{ field: "arch", reason: "invalid", message: `arch is the machine's, ${DAEMON_ARCHES.join(" or ")}` }]);
    return hostedDaemonPath(arch);
  }

  /** GET /v2/computers/attach's upgrade: the token's paired computer or minted machine, then the protocol, then the hub's
   *  hello. A refusal is an HTTP answer before the upgrade (401 for a token neither has good, 426 when no
   *  subprotocol it asks for names a protocol this server takes, in words naming the side to update: upgradeRefusal). A
   *  minted machine's socket goes to the hub under its name.
   *
   *  The embedded path accepts only the assigned board. On a runner's listener (`owner`), its token comes as `hop`, its SHA-256 alone as the server's
   *  relay hop names it (dial-relay.ts reads it off RELAY_TOKEN_HEADER, its proof checked): a paired token as a bearer
   *  is one it does not know, and a hash finds no minted machine (whose token comes as its bearer). */
  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, deny: (status: string, words?: string, headers?: Record<string, string>) => void, hop?: { readonly tokenSha256: string } | "embedded"): void {
    void (async () => {
      if (closing) return deny("503 Service Unavailable", "this server is stopping");
      const bearer = bearerOf(req.headers.authorization);
      const pairedSha256 = options.owner
        ? (typeof hop === "object" ? hop.tokenSha256 : undefined)
        : bearer?.startsWith(ATTACH_TOKEN_PREFIX) ? sha256Hex(bearer) : undefined;
      const candidate = (!options.machinesOnly || options.embeddedGrant) && pairedSha256 !== undefined ? await paired.byToken(pairedSha256) : undefined;
      // The dedicated endpoint never falls through to a hosted machine. A reserved pairing also keeps
      // its original scope on a relay hop and when a driver uses the original attach address.
      const boardOnly = hop === "embedded" || (candidate !== undefined && reservedPairing(candidate));
      const needsGrant = options.machinesOnly || boardOnly;
      const grant = grantedDevice(options.embeddedGrant, candidate);
      const operators = !needsGrant || grant ? candidate : undefined;
      if (boardOnly && (!operators || !matchesProfile(pairedOf(operators).hello, grant?.profile))) return deny("401 Unauthorized", TOKEN_REFUSED, { "www-authenticate": "Bearer" });
      const machine = operators === undefined && hop === undefined ? await machineBy(req.headers.authorization) : undefined;
      // A person's own computer (owned): on an API-only server too, and never at the boards' endpoint.
      const persons = candidate === undefined && machine === undefined && pairedSha256 !== undefined && hop !== "embedded" ? await store.ownedComputers?.byToken(pairedSha256) : undefined;
      if (persons !== undefined && owned === undefined) return deny("503 Service Unavailable", "a person's own computers are switched off here: dial again later");
      const found = operators ?? persons;
      // On a runner's listener, a paired computer's token is taken only while its route names this runner and incarnation:
      // any other is one it does not know.
      const row = found !== undefined && options.owner !== undefined && !(await routedHere(found.id)) ? undefined : found;
      // Another runner's machine, on the server: relayed to that runner's listener below. On a runner's listener, a token
      // of any other's (another runner's, another incarnation's, the server's) is one it does not know.
      const relayed = machine !== undefined && !options.owner && machine.runner !== null;
      const dialer = row !== undefined ? pairedDialer(row, persons !== undefined ? store.ownedComputers! : paired) : machine !== undefined && (relayed || takes(machine)) ? machineDialer(machine) : undefined;
      if (dialer === undefined) return deny("401 Unauthorized", options.machinesOnly ? MACHINE_TOKEN_REFUSED : TOKEN_REFUSED, { "www-authenticate": "Bearer" });
      // Let go here, and its next runner has not taken it yet: 503, so its daemon dials again (a 401 would end it).
      if (machine !== undefined && letGone.has(machine.machine)) return deny("503 Service Unavailable", `${dialOf(machine)} is moving to its run's next runner: dial again`);
      const asked = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((one) => one.trim()).filter(Boolean);
      if (attachSubprotocolOf(asked) === undefined) return deny("426 Upgrade Required", upgradeRefusal(dialer.computer, asked), { "sec-websocket-protocol": ATTACH_SUBPROTOCOL });
      // A paired computer on the server: its route says where its socket goes (no route, or a run's of the runner beside
      // this server: this hub).
      const routed = row !== undefined && !options.owner && settings !== undefined ? await seeRoute(settings, row.id) : undefined;
      if (socket.destroyed || closing) return void socket.destroy();
      if (machine !== undefined) machineDials.add(req);
      if (relayed) return relayDial(machineTarget(machine, bearer!), bearer!, req, socket, head, deny);
      if (row !== undefined && routed !== undefined && routed.route.runner !== null && !besideRoute(routed.route)) return relayPaired(row, routed.route, routed.seen, bearer!, req, socket, head, deny);
      wss.handleUpgrade(req, socket, head, (ws) => {
        sockets.add(ws);
        ws.once("close", () => sockets.delete(ws));
        const attach = attachSocketOf(ws, options.timing);
        const { computer, field, event } = dialer;
        options.onSocket?.(computer.id, ws);
        if (machine !== undefined) {
          machineHome.set(computer.id, ws);
          ws.once("close", () => void (machineHome.get(computer.id) === ws && machineHome.delete(computer.id)));
        }
        /** What this socket closed with, once it did. */
        let closedWith: number | undefined;
        if (routed !== undefined) {
          home.set(computer.id, ws);
          ws.once("close", (code) => {
            closedWith = code;
            if (home.get(computer.id) !== ws) return;
            home.delete(computer.id);
            if (code === ATTACH_CLOSE.stopped) personStopped(row!);
            left(computer.id);
          });
        }
        void hub.accept(computer, attach, boardOnly ? (hello) => matchesProfile(hello, grant?.profile) : undefined).then(async (said) => {
          if (!said.ok) return log(`${event}_refused`, { [field]: computer.id, code: said.error.code, why: said.error.message });
          // The row read for the token may be older than a removal that committed, and its hub.revoke, while this socket
          // was still being accepted (a Postgres read and write are separate connections): read the row again, now that the
          // socket is the hub's. A removal committing after this read revokes the hub's socket after this accept, closing it.
          // A route that left this runner meanwhile (only a runner's listener reads one here) is a move, as the server's
          // tick closes one: this socket alone closes with 1001 and its driver redials; the pairing is untouched.
          const standing = await dialer.standing();
          if (standing === "revoked") {
            hub.revoke(computer.id, dialer.gone);
            return log(`${event}_refused`, { [field]: computer.id, why: "removed while it attached" });
          }
          if (standing === "moved") {
            ws.close(ATTACH_CLOSE.going, closeReason(dialer.moved));
            return log(`${event}_refused`, { [field]: computer.id, why: "its route left this runner while it attached" });
          }
          await dialer.seen(said.value);
          if (routed !== undefined) await told(computer.id, presence?.attached(computer.id, false, () => home.get(computer.id) === ws));
          // The note a refused or dropped route left (routed.route.refused) goes, now that the box is here; a route of the
          // runner beside this server stays, and the run a dropped route still names, the note alone gone.
          // Read again: the note of a Stop before this dial may have landed since.
          const noted = routed === undefined ? undefined : await seeRoute(settings!, computer.id).catch(() => undefined);
          // A box that quit before this read was let in all the same, so its note goes too: not where a Stop closed it, whose
          // note this may be, nor where a newer socket took its place, which reads the note itself, nor on a route that names a
          // runner, whose note says rightly that the box is not here.
          const quit = closedWith !== undefined && closedWith !== ATTACH_CLOSE.stopped && !home.has(computer.id) && !relayedPaired.has(computer.id) && (await elsewhere(computer.id).catch(() => "hub")) === undefined;
          if (noted !== undefined && noted.route.refused !== null && ((quit && noted.route.runner === null) || home.get(computer.id) === ws)) await replaceRoute(settings!, computer.id, noted.seen, clearedRoute(noted.route, now())).catch(() => undefined);
          log(`${event}_attached`, { [field]: computer.id, driver: said.value.version });
          // Let virtual boards and thermometer bridges wait for admission. Unlike a WebSocket ping this reaches the driver across a relay.
          if (said.value.kind === "embedded" && hub.hello(computer.id) === said.value &&
              (said.value.features?.["wasm.simulated"] === true || said.value.features?.["events.temperature_f"] === true)) {
            const connection = hub.connection(computer.id);
            if (connection) await connection.client.call("ping", {}, { signal: AbortSignal.timeout(5000) }).finally(() => connection.close());
          }
        }).catch((error: unknown) => {
          log(`${event}_refused`, { [field]: computer.id, why: error instanceof Error ? error.message : String(error), level: "error" });
          attach.close(ATTACH_CLOSE.going, "the server could not take this socket");
        });
      });
    })().catch(() => deny("500 Internal Server Error"));
  }

  /** The person at paired computer `row` pressed Stop there: its socket here, in this hub or relayed, closed with
   *  ATTACH_CLOSE.stopped. The run that holds it is stopped in the store, so it ends whichever server or runner has it,
   *  and the run's route says why, for a claim still waiting for the box. A route dropped as its
   *  runner went names its run a little longer (droppedRunOf). A computer no run holds, nor held so, stops none. */
  function personStopped(row: PairedComputerRow): void {
    if (options.onPersonStop === undefined || reservedPairing(row)) return;
    const claimed = hub.claimed(row.id)?.[RUN_LABEL];
    const pressed = now();
    kept(row.id, (async () => {
      const run = await stopRunOf(row.id, claimed, async () => (settings === undefined ? EMPTY_ROUTE : (await seeRoute(settings, row.id)).route), pressed, pressed);
      if (run === null) return;
      log("computer_stopped_by_person", { computer: row.id, ...(run !== undefined ? { run } : {}) });
      if (run === undefined || settings === undefined) return;
      const { seen, route } = await seeRoute(settings, row.id);
      if (route.run !== run) return;
      await replaceRoute(settings, row.id, seen, { ...(route.runner === null ? EMPTY_ROUTE : route), refused: stoppedAtWords(row.name) });
      // Let in again since the press, here or on another server: any socket but the pressed one is a later dial, and the
      // driver dials again only once its person allows it. Then the note goes. Looked at once the note is written, as a
      // dial reads the note once it is attached: whichever comes second finds the other.
      const back = relayedPaired.has(row.id) || (hub.online(row.id) && !hub.stopped(row.id)) || (await elsewhere(row.id)) !== undefined;
      if (!back) return;
      const noted = await seeRoute(settings, row.id);
      if (noted.route.refused === stoppedAtWords(row.name)) await replaceRoute(settings, row.id, noted.seen, clearedRoute(noted.route, now()));
    })());
  }

  /** Stops the run that has computer `id`: `claimed`, the one that holds it in this hub, else the one its route names, read
   *  by `routed`, or named until lately (droppedRunOf, as of `at`). Its id; undefined where no run has it; null where the
   *  stop could not be written after STOP_TRIES. */
  async function stopRunOf(id: string, claimed: string | undefined, routed: () => Promise<Route>, at: number, pressedAt?: number): Promise<string | undefined | null> {
    let run = claimed;
    let held = true;
    for (let tried = 1; ; tried++) {
      try {
        if (run === undefined) {
          const route = await routed();
          held = route.runner !== null;
          run = (held ? route.run : droppedRunOf(route, at)) ?? undefined;
        }
        if (run !== undefined) await options.onPersonStop!(run, held, pressedAt);
        return run;
      } catch (error) {
        const last = tried === STOP_TRIES;
        log("computer_stop_failed", { computer: id, ...(run !== undefined ? { run } : {}), tried: String(tried), error: error instanceof Error ? error.message : String(error), level: last ? "error" : "warn" });
        if (last) return null;
        await new Promise((resolve) => setTimeout(resolve, STOP_RETRY_MS * tried));
      }
    }
  }

  /** A stop still being written, which the close waits for (`stopping`). */
  function kept(id: string, work: Promise<unknown>): void {
    const written = work.then(() => undefined, (error: unknown) => log("computer_stop_unkept", { computer: id, error: error instanceof Error ? error.message : String(error), level: "warn" }));
    stopping.add(written);
    void written.finally(() => stopping.delete(written));
  }

  /** A paired computer's socket here closed: gone, or, closed for a move or by this server's stop, on its way back. */
  function left(id: string): void {
    void told(id, closing ? presence?.moving(id, PAIRED_BRING_MS) : presence?.gone(id));
  }

  /** Where paired computer `id` is attached on another server of this store: in its hub, relayed by it, or neither. */
  const elsewhere = async (id: string): Promise<"hub" | "relayed" | undefined> => {
    const at = await presence?.elsewhere(id);
    return at?.state === "attached" ? (at.relayed ? "relayed" : "hub") : undefined;
  };

  /** The runner paired computer `id`'s socket is relayed to now, or undefined (in this hub, or attached nowhere). */
  const relayedTo = (id: string): string | undefined => relayedPaired.get(id)?.runner;

  /** Closes a paired computer's socket with ATTACH_CLOSE.moved for a move, naming no run and no computer, and notes it as moving: its driver redials, and
   *  the upgrade sends it where its route says. The other servers are told first, as they would call it missing: while
   *  they can't be, the socket stays, and the next tick moves it. A board's is closed with ATTACH_CLOSE.going, which its
   *  firmware knows, and so is one whose kind can't be read. */
  const move = async (id: string, ws: WebSocket): Promise<void> => {
    const kind = await paired.get(id).then((row) => row?.hello.kind, () => "embedded");
    if (!(await told(id, presence?.moving(id, PAIRED_BRING_MS)))) return;
    moving.set(id, now());
    closeAttach(ws, kind === "embedded" ? ATTACH_CLOSE.going : ATTACH_CLOSE.moved, "the server moved this connection: dial again");
  };

  /** The server's route tick (every PAIRED_ROUTE_MS, server.ts, its runner apart or beside it): one read of every route
   *  row, compared with where each box's socket is now (this hub, or the runner it is relayed to, in this process's
   *  memory). A route of the runner beside this server (besideRoute) says this hub. A socket in the wrong place (here
   *  with a runner apart's route, relayed to a runner its route no longer names, relayed with no route or with the
   *  runner beside's) is closed (move), its redial routed; a box routed and attached nowhere, neither moving nor
   *  mid-dial, gets its route noted "not attached now", which ends its claim's wait at once. An empty row, and a row of a
   *  computer that is no longer paired, goes. Nothing while no computer is paired; with this server's runner beside it
   *  (not runnerApart), nothing past that one read while no route row is there and no box is relayed. It judges no
   *  runner's liveness: a stale route is dropped at the box's next upgrade. One tick runs at a time: one called while
   *  another runs does nothing. */
  async function tick(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      await judgeRoutes();
    } finally {
      ticking = false;
    }
  }

  /** One tick's work (tick). */
  async function judgeRoutes(): Promise<void> {
    if (options.owner !== undefined || settings === undefined || closing) return;
    const mine = await withOwned(await knownNow(), [...home.keys(), ...relayedPaired.keys()]);
    if (presence !== undefined) await judgePresence(mine);
    // Whether a person has a computer is not read each second: their routes are, below.
    if (owned === undefined && mine.size === 0 && relayedPaired.size === 0) return;
    const rows = await allRoutes(settings);
    // With its runner beside it, only a runner apart on another host takes a route: the read says whether one did. A
    // box still relayed counts too, since the drop that ended its route (with no note) removed the row.
    if (options.runnerApart !== true && rows.length === 0 && relayedPaired.size === 0) return;
    const known = await withOwned(mine, rows.map((row) => row.id));
    // Read after the routes: a server that takes a routed box's dial says so before it relays it.
    const others = await presence?.allElsewhere();
    const at = now();
    for (const [id, since] of moving) if (at - since > PAIRED_BRING_MS) moving.delete(id);
    const routes = new Map(rows.map((row) => [row.id, row.route]));
    for (const [id, relayed] of relayedPaired) {
      const route = routes.get(id);
      // No run holds it now, one beside this server does, or one on another runner.
      if (route === undefined || route.runner === null || besideRoute(route) || route.runner !== relayed.runner || route.incarnation !== relayed.incarnation) await move(id, relayed.ws);
    }
    for (const { id, seen, route } of rows) {
      // A box paired on another server since `known` was read is no stranger.
      const name = known.get(id) ?? (presence === undefined ? undefined : await stillPaired(id));
      if (name === undefined || (route.refused === null && route.runner === null && droppedRunOf(route, at) === null)) {
        await replaceRoute(settings, id, seen, EMPTY_ROUTE).catch(() => undefined);
        continue;
      }
      if (route.runner === null) continue;
      const here = home.get(id);
      // A box in this hub under a run of the runner beside this server is where its route says: it stays.
      if (here !== undefined && besideRoute(route)) continue;
      if (here !== undefined) await move(id, here);
      else if (!relayedPaired.has(id) && !moving.has(id) && !dialing.has(id) && !others?.has(id) && route.refused === null) {
        await replaceRoute(settings, id, seen, { ...route, refused: notAttachedWords(name) }).catch(() => undefined);
      }
    }
  }

  /** `known` with those of `ids` not in it that are a person's computers now, and their names. */
  async function withOwned(known: Map<string, string>, ids: readonly string[]): Promise<Map<string, string>> {
    const asked = ids.filter((id) => !known.has(id));
    if (owned === undefined || asked.length === 0) return known;
    return new Map([...known, ...(await owned.names(asked))]);
  }

  /** Paired computer `id`'s name as the store has it now, or undefined once it is removed. */
  async function stillPaired(id: string): Promise<string | undefined> {
    const row = (await paired.get(id)) ?? (await owned?.get(id));
    return row === undefined || row.revokedAt !== null ? undefined : row.name;
  }

  /** The sockets here checked against the other servers' doings: a computer removed through another is closed with 4401,
   *  as remove closes one here, and one whose newer socket another server holds is closed with 1001. */
  async function judgePresence(known: Map<string, string>): Promise<void> {
    for (const id of [...home.keys(), ...relayedPaired.keys()]) {
      if (known.has(id) || (await stillPaired(id)) !== undefined) continue;
      const gone = "this computer was removed from the server's console: pair it again to use it";
      const relayed = relayedPaired.get(id);
      hub.revoke(id, gone);
      if (relayed !== undefined) closeAttach(relayed.ws, ATTACH_CLOSE.unauthorized, gone);
    }
    for (const id of await presence!.renew()) {
      const ws = home.get(id) ?? relayedPaired.get(id)?.ws;
      if (ws !== undefined) closeAttach(ws, ATTACH_CLOSE.going, `${known.get(id) ?? id} is attached to another server by a newer connection`);
    }
  }

  /** Every attach socket closed with 1001 (the server is going), and no new one taken; resolves once each has ended. A
   *  peer that does not answer the close within a second is cut, so the server's own close never waits on it. */
  async function close(): Promise<void> {
    closing = true;
    const ended = [...sockets].map((ws) => new Promise<void>((done) => (ws.readyState === ws.CLOSED ? done() : ws.once("close", () => done()))));
    for (const ws of sockets) closeAttach(ws, ATTACH_CLOSE.going, "the server is stopping");
    const cut = setTimeout(() => { for (const ws of sockets) ws.terminate(); }, 1000);
    await Promise.all(ended);
    clearTimeout(cut);
    await Promise.all(stopping);
    await presence?.settled();
  }

  return { createPairing, createEmbeddedPairing, pair, remove, createOwnedPairing, readOwnedPairing, pairOwned, removeOwned, withdrawOwned, upgrade, close, machineTokens, daemon, tick, relayedTo, elsewhere, runsRefused, ...(handover ? { handover } : {}) };
}

export type AttachRoutes = ReturnType<typeof createAttachRoutes>;
