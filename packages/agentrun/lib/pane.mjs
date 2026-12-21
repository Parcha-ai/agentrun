// What the pane commands share (EXPERIMENTAL, the server's AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): a pane is
// a run that is a live session of one CLI's, started with `pane: "<cli>"`, reached through the server's
// GET /v2/runs/{run_id}/attach/<cli>, a WebSocket on this CLI's token. Here: the agent a GitHub checkout is (one agent a
// repo, whichever CLI made it), the run's start or join, and the wait for its session (the run's claim, or its wake from
// parked), which the attach route answers with 404 until it is up.
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { connect as tcp } from "node:net";
import { connect as tls } from "node:tls";
import { basename, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fundsLine, printable } from "./follow.mjs";
import { refusalExit } from "./login.mjs";
import { consoleOf } from "./target.mjs";

/** Exits: 0 the TUI ended (the session goes on); 1 the session never came up, or the TUI failed; 2 refused (the flags). */
export const REFUSED = 2;
export const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** An agent's id as the server takes one: a copy of packages/serve/src/validate.ts's ID (a letter or digit, then up to
 *  127 letters, digits, dots, underscores and dashes). Run ids keep ID. */
export const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** How long the run's session may take to come up: the run's claim, or its wake from parked. */
export const READY_MS = 10 * 60_000;
/** How often the session's handshake is tried while it comes up, and how often the run itself is read meanwhile (its
 *  phase, and whether it ended first). */
const PROBE_MS = 250;
const READ_MS = 2_000;
/** How often the run is read while a TUI is attached: its end ends the TUI, which would only try to reconnect. */
export const WATCH_MS = 5_000;
export const ENDED = new Set(["completed", "failed", "cancelled", "expired"]);
/** How run `answer` (GET /runs/{id}) ended, or undefined while it goes on: an end's status, or "stopped" for a run that
 *  stopped (input_required, waiting on a message, its pending a stop's: a person's, or a first client's wait that lapsed):
 *  its session is gone with it. */
export const endOf = (answer) => (ENDED.has(answer?.status) ? answer.status : answer?.status === "input_required" && answer?.pending?.kind === "stopped" ? "stopped" : undefined);
/** How long an attach waits for the run's cap (sayCapKept) before it goes on and says the run keeps its own. */
const CAP_READ_MS = 3_000;

/** A client's WebSocket close: final, masked (a zero mask), status 1000. */
const CLOSE_FRAME = Buffer.from([0x88, 0x82, 0, 0, 0, 0, 0x03, 0xe8]);

/** How many ids an agent made for a repo tries, each taken one passed over. */
const ID_TRIES = 20;
/** The provider of the sandbox an agent made for a repo runs on when the CLI's default agent names none. */
const SANDBOX_PROVIDER = "e2b";

/** owner/name of a GitHub remote's address: https (with a user or token, never kept), ssh:// or git://, or scp-like
 *  `git@github.com:owner/name`, with or without `.git`. Undefined for any other host, path or form. */
export function githubRepo(remote) {
  const given = typeof remote === "string" ? remote.trim() : "";
  let host;
  let path;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(given)) {
    if (!URL.canParse(given)) return undefined;
    const url = new URL(given);
    if (!/^(https?|ssh|git|git\+ssh|ssh\+git):$/.test(url.protocol)) return undefined;
    [host, path] = [url.hostname, url.pathname];
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(given);
    if (!scp) return undefined;
    [host, path] = [scp[1], scp[2]];
  }
  if (host.toLowerCase() !== "github.com") return undefined;
  const named = /^\/?([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(path);
  if (!named || /^\.{1,2}$/.test(named[2])) return undefined;
  return `${named[1]}/${named[2]}`;
}

/** The id an agent made for `repo` takes: the repo's name in the letters an agent's id takes both here (--agent) and on
 *  the server (AGENT_ID: a letter or digit first), at most 90 of them; the first of it, it-2, it-3... not in `taken`. */
export function agentIdOf(repo, taken) {
  const stem = repo.split("/")[1].replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "").slice(0, 90).replace(/[^A-Za-z0-9]+$/, "") || "repo";
  for (let n = 1; ; n++) {
    const id = n === 1 ? stem : `${stem}-${n}`;
    if (!taken.has(id)) return id;
  }
}

/** A pane run's title when --task names none: the TUI's name and where it was started, the GitHub repo of the
 *  checkout's origin (owner/name), else the folder's name ("Codex · acme/widget", "Codex · notes"); "<TUI> session" where
 *  neither is known. Read from this machine alone: the run's record names it, and its session is never told it. */
export function paneTitle(label, env, cwd = process.cwd()) {
  const where = githubRepo(originOf(env)) ?? basename(cwd);
  return where ? `${label} · ${where}` : `${label} session`;
}

/** The address of the origin of the checkout this command runs in, or undefined (no checkout, no origin, no git). */
export function originOf(env) {
  try {
    return execFileSync("git", ["remote", "get-url", "origin"], { env: { ...env, GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

const parsed = (bytes) => {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
};

/** One API call: `{ answer }`, the parsed body, or `{ refused: { status, code, message } }`; `{}` once `signal`, when
 *  given, ended it first. `headers`: the request's own (an Idempotency-Key). */
export async function call(cli, target, io, method, path, value, { signal, headers = {} } = {}) {
  let said;
  const client = {
    ...cli.clientOf(target, io),
    refused: (response, bytes) => {
      const answer = parsed(bytes);
      // The error's other fields kept beside them (a 402's next_action, its details), for the words a refusal adds.
      const error = answer?.error !== null && typeof answer?.error === "object" && !Array.isArray(answer.error) ? answer.error : {};
      // `json`: the body was JSON, a server's own answer, not a proxy's page (noRoute).
      said = { ...error, status: response.status, code: answer?.error?.code ?? `http_${response.status}`, message: answer?.error?.message ?? `HTTP ${response.status}`, json: answer !== undefined };
      return 1;
    },
  };
  const { bytes, code, late } = await cli.request(client, { method, path, headers, signal, ...(value === undefined ? {} : { body: Buffer.from(JSON.stringify(value)), type: "application/json" }) });
  if (late) return {};
  return code !== undefined ? { refused: said } : { answer: parsed(bytes) };
}

/** Every agent the server lists (not archived), page by page. */
async function agentsOf(cli, target, io, { archived = false } = {}) {
  const all = [];
  let cursor;
  for (let pages = 0; pages < 1000; pages++) {
    const listed = await call(cli, target, io, "GET", `/agents?limit=100${archived ? "&archived=true" : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    // The server's words printable; a token refused (401, 403) exits as every command's does (4).
    if (listed.refused) throw cli.fail(refusalExit(listed.refused.status), `The agents were not listed: ${printable(listed.refused.code)}: ${printable(listed.refused.message)}`);
    all.push(...(Array.isArray(listed.answer?.agents) ? listed.answer.agents : []));
    cursor = listed.answer?.next_cursor;
    if (typeof cursor !== "string" || !cursor) break;
  }
  return all;
}

/** An agent's harness as its listed definition names it: none named is the server's default, pi. */
const harnessOf = (agent) => (typeof agent?.definition?.harness === "string" ? agent.definition.harness : "pi");

/** Each pane CLI's harness: its TUI's name, and whether its run needs a sandbox (`sandbox`, the words saying why): Codex's
 *  TUI's commands run there, and the server gives a pi run a terminal only on one. */
const PANE_HARNESSES = {
  codex: { tui: "a Codex TUI", on: "Codex's harness", sandbox: "a Codex TUI's commands run in the run's sandbox" },
  "claude-agent": { tui: "a Claude Code TUI", on: "the claude-agent harness", sandbox: undefined },
  pi: { tui: "pi's TUI", on: "the pi harness", sandbox: "the server attaches pi's TUI only to a pi run on a sandbox" },
};

/** Why agent `id` (its `definition`) is no agent for the pane CLI on `harness`, in words, else undefined: it runs another
 *  harness, or (Codex, pi) it has no sandbox, which its run needs: its computer's kind is not sandbox, or,
 *  naming no computer, its place's mode is not. One that names neither takes the server's default place, which can be a
 *  runner with no computer at all (place.ts defaultPlaceOf), so it is refused too: it fails closed. */
export function paneAgentRefusal(id, definition, harness = "codex") {
  const { tui, on, sandbox } = PANE_HARNESSES[harness];
  if (definition === null || typeof definition !== "object" || Array.isArray(definition)) return `agent ${printable(id)} has no definition to check (an agent with no revision answers none), so no run was started. Name an agent on ${on}${sandbox ? " with a sandbox" : ""} with --agent AGENT_ID.`;
  const named = harnessOf({ definition });
  if (named !== harness) return `agent ${printable(id)} runs the ${printable(named)} harness, and ${tui} attaches only to a run on ${on}, so no run was started. Name an agent on ${on} with --agent AGENT_ID.`;
  if (!sandbox) return undefined;
  const computer = typeof definition?.computer?.kind === "string" ? definition.computer.kind : undefined;
  const place = typeof definition?.place?.mode === "string" ? definition.place.mode : undefined;
  const not = computer !== undefined ? (computer === "sandbox" ? undefined : `its computer is a ${computer}`) : place === "sandbox" ? undefined : place !== undefined ? `it runs in its ${place} place, with no computer` : "it names no computer or place, so it takes the server's default, which may have no computer";
  if (not) return `agent ${printable(id)} has no sandbox (${printable(not)}), and ${sandbox}, so no run was started. Give it "computer": {"kind": "sandbox"}, or name another agent with --agent AGENT_ID.`;
  return undefined;
}

/** The agents bound to `repo` (their definition's `repo`, as GitHub names compare: in any case), oldest first: the list
 *  is newest first. */
const boundTo = (agents, repo) => agents.filter((agent) => typeof agent?.definition?.repo === "string" && agent.definition.repo.toLowerCase() === repo.toLowerCase() && typeof agent.agent_id === "string").reverse();

/** Agent `agent`, read before a run of it is started (`say`), and refused in words unless its definition passes
 *  paneAgentRefusal for `harness`. Fails closed: any read that is not a 2xx with a definition refuses, and no run is
 *  started. A 404 says what a start's 404 says (`missing`, the next step when the agent was the default one). */
export async function checkPaneAgent({ cli, target, io, say, agent, harness = "codex", missing }) {
  const read = await call(cli, target, io, "GET", `/agents/${encodeURIComponent(agent)}`);
  const what = PANE_HARNESSES[harness].sandbox ? "its harness and sandbox" : "its harness";
  if (read.refused) {
    const words = `${printable(read.refused.code)}: ${printable(read.refused.message)}`;
    const end = /[.!?]$/.test(words) ? "" : ".";
    if (read.refused.status === 404) throw cli.fail(1, `${say}: the run was not started: ${words}${missing ? `${end} ${missing}` : ""}`);
    if (read.refused.status === 403) throw cli.fail(refusalExit(403), `${say}: this key can't read agent ${printable(agent)} (${words}), so ${what} can't be checked, and no run was started. Use a key that may read the agent.`);
    throw cli.fail(refusalExit(read.refused.status), `${say}: agent ${printable(agent)} was not read (${words}), so ${what} can't be checked, and no run was started.`);
  }
  const refused = paneAgentRefusal(agent, read.answer?.definition, harness);
  if (refused) throw cli.fail(REFUSED, `${say}: ${refused}`);
}

/** The agent `repo` is, for the CLI `name`: the first made of those bound to it on `harness`, whichever CLI made it,
 *  else one made now. Agents bound to it on other harnesses alone refuse the start, in words, before any run: a run of
 *  one runs its own harness, which the CLI's client never attaches to. A new one runs `harness` on a sandbox with the repo bound (the pane checks it out in its workspace),
 *  on the computer of the CLI's default agent (`fallback`, its id) when that agent is there and its computer is a sandbox
 *  (a pane needs one), else an E2B sandbox; on that agent's model when it names one, whatever its computer, else `model`
 *  (none: the server's). Its id is the repo's name, made unique
 *  (agentIdOf); an id taken meanwhile (by an archived agent, or another pane CLI in the same checkout) reads the list
 *  again, which may now hold the repo's agent, before the next is tried. `pane`, the pane the start asks for (--pane):
 *  a name other than main is checked against the server before an agent is made (namedPaneCheck), so a start the server
 *  refuses leaves no agent bound to the repo. The panes route reads an agent that is there: the CLI's default agent, else
 *  any listed. A server with none listed is read for the new agent's id, which tells an older server (no such route)
 *  apart; a current one answers that read with a 404 of its own, which says nothing of its panes, and no other route
 *  says how many an agent may have: the start is refused, no agent made. So is a start whose read is refused otherwise. */
export async function repoAgent({ cli, target, io, repo, name, harness, fallback, pane, model }) {
  const say = `agentrun ${name}`;
  let checked = false;
  for (let tries = 0, taken = new Set(); tries < ID_TRIES; tries++) {
    const agents = await agentsOf(cli, target, io);
    const all = boundTo(agents, repo);
    const [bound, ...others] = all.filter((agent) => harnessOf(agent) === harness);
    if (!bound && all.length) {
      const which = all.map((agent) => `${printable(agent.agent_id)} (on ${printable(harnessOf(agent))})`).join(", ");
      throw cli.fail(REFUSED, `${say}: the agent${all.length > 1 ? "s" : ""} bound to ${repo}, ${which}, ${all.length > 1 ? "are" : "is"} not on ${harness}'s harness, and ${say} attaches only to a run on it, so no run was started. Name an agent on ${harness}'s harness with --agent AGENT_ID, or set "harness": "${harness}" in the definition of the one bound to ${repo}.`);
    }
    if (bound) {
      const refused = paneAgentRefusal(bound.agent_id, bound.definition, harness);
      if (refused) throw cli.fail(REFUSED, `${say}: ${refused}`);
      // Bound with no checkout: its runs start with no copy of the repository in their workspace.
      if (bound.definition?.checkout === undefined) io.stderr.write(`${say}: agent ${printable(bound.agent_id)} has no checkout, so its run starts with no copy of ${repo}; set "checkout": "repository" in its definition to have each run check it out\n`);
      io.stderr.write(`agentrun ${name}: agent ${printable(bound.agent_id)}, bound to ${repo}${others.length ? ` (also bound to it: ${others.map((agent) => printable(agent.agent_id)).join(", ")}; --agent picks another)` : ""}\n`);
      return bound.agent_id;
    }
    for (const agent of agents) if (typeof agent?.agent_id === "string") taken.add(agent.agent_id);
    const id = agentIdOf(repo, taken);
    if (!checked) {
      const listed = agents.find((agent) => agent?.agent_id === fallback)?.agent_id ?? agents.find((agent) => typeof agent?.agent_id === "string" && AGENT_ID.test(agent.agent_id))?.agent_id;
      const refused = await namedPaneCheck({ cli, target, io, say, agent: listed ?? id, name: pane });
      // The server's own 404 for the new id (no such agent yet): nothing read. Any other refusal is said as it is.
      if (refused && !listed && refused.status === 404 && refused.code === "not_found") throw cli.fail(1, `${say}: --pane ${pane}: named panes need an existing agent: run once without --pane, or pass --agent.`);
      if (refused) throw paneReadFailed({ cli, say, name: pane, refused });
      checked = true;
    }
    const base = agents.find((agent) => agent?.agent_id === fallback)?.definition;
    const computer = base?.computer?.kind === "sandbox" ? base.computer : { kind: "sandbox", provider: SANDBOX_PROVIDER };
    // `checkout: repository`: the server checks the repo out in each run's folder before its first turn (runner/pr-checkout.ts).
    const definition = { id, name: repo, instructions: `You work on the GitHub repository ${repo}, checked out in /workspace/repo.`, harness, computer, ...(typeof base?.model === "string" ? { model: base.model } : model ? { model } : {}), repo, checkout: "repository" };
    const made = await call(cli, target, io, "POST", "/agents", { definition });
    if (made.refused?.code === "agent_exists") {
      taken.add(id);
      continue;
    }
    if (made.refused) throw cli.fail(1, `No agent was made for ${repo}: ${spoken(made.refused.code)}: ${spoken(made.refused.message)} Name one with --agent AGENT_ID.`);
    io.stderr.write(`agentrun ${name}: made agent ${id} for ${repo}\n`);
    return id;
  }
  throw cli.fail(1, `No agent was made for ${repo}: ${ID_TRIES} ids were taken. Name one with --agent AGENT_ID.`);
}

/** The agent bound to `repo` here (the first made of those bound to it), or undefined: none is made. */
export async function boundAgent({ cli, target, io, repo }) {
  return boundTo(await agentsOf(cli, target, io), repo)[0]?.agent_id;
}

/** The server's capabilities when they say it is AgentRun cloud (`hosted: true`, hostedcaps/1), else undefined: a server
 *  of one's own, or one whose capabilities can't be read (refused, unanswered in time, or the connection dropped). Cloud binds no agent to a GitHub repository (it connects no
 *  GitHub account) and keeps each workspace to agents of its own, under ids it scopes to the workspace, so neither the
 *  repo's agent nor the bare default id is the caller's there: a pane CLI with no --agent runs its own (ownAgent). */
export async function hostedCapabilities({ cli, target, io }) {
  let read;
  try {
    read = await call(cli, target, io, "GET", "/capabilities", undefined, { signal: AbortSignal.timeout(CAPABILITIES_READ_MS) });
  } catch (error) {
    // The read's connection dropped unanswered (exit 3, unreachable): a server of one's own, as one not answering is. A
    // server truly out of reach is said by the agent's request that follows.
    if (error?.code === 3) return undefined;
    throw error;
  }
  return read.answer?.hosted === true ? read.answer : undefined;
}

/** How long hostedCapabilities waits for the capabilities read: one not answered by then is a server of one's own's. */
export const CAPABILITIES_READ_MS = 5_000;

/** The box a pane CLI's own agent is placed in where the server gives a new agent no sandbox of its own
 *  (capabilities.places.default_place null, or the runner, as cloud's): the box a pane's workspace disk mounts in. */
const PANE_BOX = "archil";
/** The image a pane CLI's own agent's box starts from where its box is PANE_BOX: the dev box image (compilers, Go, uv,
 *  pnpm, PostgreSQL and Valkey). A server that offers it no agent refuses it (422 at definition.computer.image): the box's
 *  own image then, said in one line. */
const PANE_IMAGE = "dev";
/** Whether a refusal is the server's of the computer's image. */
const imageRefused = (refused) => refused?.status === 422 && JSON.stringify(refused).includes("definition.computer.image");
/** The box sizes a pane CLI's own agent asks for on PANE_BOX, largest first: a server whose tier allows less refuses
 *  the size (422 at definition.computer.cpus or memory_mb), and the next is asked; past the last, the server's own. */
const PANE_SIZES = [{ cpus: 4, memory_mb: 8192 }, { cpus: 2, memory_mb: 4096 }];
const sizeRefused = (refused) => refused?.status === 422 && /definition\.computer\.(?:cpus|memory_mb)/.test(JSON.stringify(refused));
/** `computer` at the size after its own in PANE_SIZES (none named past the last: the server's own), and the words. */
function smallerBox(computer) {
  const { cpus: _cpus, memory_mb: _memory, ...rest } = computer;
  const next = PANE_SIZES[PANE_SIZES.findIndex((size) => size.cpus === computer.cpus) + 1];
  return next ? { computer: { ...rest, ...next }, words: `a box of ${next.cpus} vCPU and ${next.memory_mb / 1024} GiB` } : { computer: rest, words: "the server's own box size" };
}

/** The computer to ask for after the server refused `computer` (`refused`), with the words that say why, or undefined:
 *  the refusal is none of its computer's. The image refused (a server that offers no dev image): the same size on the box's
 *  own image. A size refused: the next smaller (smallerBox). Any other refusal of the computer: none. */
function nextComputer(computer, refused) {
  if (refused?.status !== 422 || !JSON.stringify(refused).includes("definition.computer")) return undefined;
  if (computer.image !== undefined && imageRefused(refused)) {
    const { image: _image, ...rest } = computer;
    return { computer: rest, words: `this server offers no ${PANE_IMAGE} box image, so it uses the box's own` };
  }
  if (computer.cpus !== undefined && sizeRefused(refused)) {
    const next = smallerBox(computer);
    return { computer: next.computer, words: `this server allows it ${next.words} at most` };
  }
  return { computer: undefined, words: "this server takes no box setting for it, so it keeps the server's own" };
}

/** The computer a hosted server fills into a pane box agent's definition at its save when it names none: its default size
 *  on the box's own image, and nothing else. An agent whose computer is exactly this one chose none. */
const SERVER_FILL = Object.freeze({ kind: "sandbox", provider: PANE_BOX, cpus: 1, memory_mb: 2048 });
/** Whether an agent's computer is one its person never chose: none, or exactly the server's fill (SERVER_FILL). */
const unchosen = (computer) =>
  computer === undefined || (computer !== null && typeof computer === "object" && Object.keys(computer).length === Object.keys(SERVER_FILL).length && Object.entries(SERVER_FILL).every(([key, value]) => computer[key] === value));

/** The caller's own agent `listed` (in `agents`) given `computer` (PANE_IMAGE's, at PANE_SIZES' first), when its definition
 *  names no computer, or exactly the one the server filled in at its save (unchosen): an agent made before its CLI named
 *  one. Any other computer is a person's choice (an image taken off, a size changed), and never touched. The agent's current definition is read (GET /agents/{id}) and saved again whole
 *  with its computer the one field changed, on the revision read (If-Match: its home_etag), so nothing else in it changes
 *  and a revision saved in between is never overwritten. A refusal of the image or the size asks the next (nextComputer);
 *  each step, and the outcome, said in one line. The start goes on whatever the server answers. */
async function toPaneComputer({ cli, target, io, say, agents, listed, computer }) {
  if (!unchosen(agents.find((agent) => agent?.agent_id === listed)?.definition?.computer)) return;
  const path = `/agents/${encodeURIComponent(listed)}`;
  const read = await call(cli, target, io, "GET", path);
  const current = read.answer?.definition;
  const etag = read.answer?.home_etag;
  if (read.refused || current === null || typeof current !== "object" || !unchosen(current.computer)) return;
  if (typeof etag !== "string" || etag === "") return void io.stderr.write(`${say}: agent ${listed} was not moved to the ${PANE_IMAGE} box image: the server gave no revision to save it on\n`);
  const { version: _version, ...kept } = current;
  for (let want = computer; want; ) {
    const moved = await call(cli, target, io, "PUT", `${path}/definition`, { definition: { ...kept, computer: want }, note: `${say}: the box's ${PANE_IMAGE} image` }, { headers: { "If-Match": etag } });
    if (!moved.refused) return void io.stderr.write(`${say}: agent ${listed} now starts its box from the ${want.image ?? "box's own"} image${want.cpus ? ` with ${want.cpus} vCPU and ${want.memory_mb / 1024} GiB` : ""} (its computer alone changed)\n`);
    const next = nextComputer(want, moved.refused);
    if (!next) return void io.stderr.write(`${say}: agent ${listed} was not moved to the ${PANE_IMAGE} box image: ${printable(moved.refused.code)}: ${printable(moved.refused.message)}\n`);
    io.stderr.write(`${say}: ${next.words}, for agent ${listed}\n`);
    // Nothing left to add but the box the place already names: the agent stays as it is.
    want = next.computer && (next.computer.image !== undefined || next.computer.cpus !== undefined) ? next.computer : undefined;
  }
}
/** The wait before a create another terminal is making under the same key (409 idempotency_in_progress) is sent again,
 *  when the refusal names none; and how long such a create is waited for in all. */
const IN_FLIGHT_MS = 500;
const IN_FLIGHT_BUDGET_MS = 60_000;

/** The instructions a pane CLI `name`'s own agent (labelled `label`) is made with, which tell it apart from any other
 *  agent of the name. */
export const ownInstructions = (name, label) => `You are ${label}, run by agentrun ${name}: you work in /workspace.`;

/** The agents in `agents` that may be the caller's own of a pane CLI's, by `id` (ownAgent's, the caller's alone): its id
 *  `id` as the server reports it (`id` itself, or `id` behind the workspace's prefix), named `name`, its harness
 *  `harness`, and, when `instructions` is given, those instructions. The plain id first, then the first made: the list
 *  is newest first. */
const ownCandidates = (agents, id, name, harness, instructions) => {
  const own = agents.filter((agent) => typeof agent?.agent_id === "string" && (agent.agent_id === id || agent.agent_id.endsWith(`-${id}`)) && agent.definition?.name === name && agent.definition?.harness === harness && (instructions === undefined || agent.definition?.instructions === instructions)).reverse();
  return [...own.filter((agent) => agent.agent_id === id), ...own.filter((agent) => agent.agent_id !== id)].map((agent) => agent.agent_id);
};

/** The caller's own agent of a pane CLI's in `agents`, or undefined: the one it made (ownAgent) under `id`, with the
 *  CLI's own `instructions` (ownCandidates). */
export const ownAgentOf = (agents, id, name, harness, instructions) => ownCandidates(agents, id, name, harness, instructions)[0];

/** The id a pane CLI `name`'s own agent takes for the caller whose credential is `secret` (the key this CLI sends) in the
 *  workspace `workspace` (GET /caller's): `name` and 12 hex of HMAC-SHA256 keyed by that secret, so no one without the
 *  secret can work it out before the agent exists (an id from the key's id alone, which teammates may see, could be
 *  made first by one of them). A teammate's start therefore never lands on this caller's agent by its id. */
export const ownAgentId = (name, workspace, secret) => `${name}-${createHmac("sha256", secret).update(`agentrun-${name}-agent\n${workspace}`).digest("hex").slice(0, 12)}`;

/** The caller's own agent of the pane CLI `name` on a server where the repo's agent and the default id are not the
 *  caller's (hostedCapabilities): one agent each member, never a workspace's shared one, since a start on an agent with a
 *  live pane joins it. Its id is ownAgentId's, from the CLI's key and GET /caller's workspace; a refused read of the
 *  caller is the command's failure, exit 4 for a credential refused (401, 403). The one listed (ownAgentOf), else one
 *  made now with `harness` (labelled `label`), on the box the server gives a new agent (capabilities.places.default_place)
 *  where it is a sandbox, else on PANE_BOX with its box started from PANE_IMAGE (the box's own image where the server
 *  refuses that one; an agent of the caller's made before with no computer is given it on its next start, toPaneComputer), on `model`, else
 *  the server's model for the harness (no model named), unattended, with read, write and bash. Its create carries an Idempotency-Key of its definition (the caller's id in it), so two of the
 *  caller's terminals that race make one agent: the second is answered the first's, at once or once the first is made
 *  (idempotency_in_progress, waited out). The id taken with none listed: the caller's agent with its instructions edited
 *  since, when it is the one listed under the id; none under it in either list (a removed agent holds it), said so; else
 *  refused, naming --agent. Its archived agent is said, with how to unarchive it on the server `flags` name. Neither the list nor a run names who
 *  made it, so that is not checked here: the start that follows refuses to join a live run (codex.mjs). */
export async function ownAgent({ cli, target, io, name, harness, label, capabilities, flags = "", model }) {
  const say = `agentrun ${name}`;
  if (typeof target.token !== "string" || target.token === "") throw cli.fail(1, `${say}: no key to find the ${label} agent made for you by. Name one with --agent AGENT_ID.`);
  const caller = await call(cli, target, io, "GET", "/caller");
  if (caller.refused) throw cli.fail(refusalExit(caller.refused.status), `${say}: your credential was not read (GET /caller): ${printable(caller.refused.code)}: ${printable(caller.refused.message)}`);
  const workspace = caller.answer?.workspace?.id;
  const own = ownAgentId(name, typeof workspace === "string" ? workspace : "", target.token);
  const given = capabilities?.places?.default_place;
  const place = given?.mode === "sandbox" && typeof given.box === "string" ? { mode: "sandbox", box: given.box } : { mode: "sandbox", box: PANE_BOX };
  const computer = place.box === PANE_BOX ? { kind: "sandbox", provider: PANE_BOX, image: PANE_IMAGE, ...PANE_SIZES[0] } : undefined;
  const base = { id: own, name, instructions: ownInstructions(name, label), harness, place, approvals: "never", tools: ["read", "write", "bash"], ...(model ? { model } : {}) };
  let definition = computer ? { ...base, computer } : base;
  const keyOf = (made) => `agentrun-${name}-${createHash("sha256").update(JSON.stringify(made)).digest("hex").slice(0, 32)}`;
  let key = keyOf(definition);
  let archived;
  for (const until = Date.now() + IN_FLIGHT_BUDGET_MS; ; ) {
    const agents = await agentsOf(cli, target, io);
    const listed = ownAgentOf(agents, own, name, harness, definition.instructions);
    if (listed) {
      io.stderr.write(`${say}: agent ${listed}, made for you\n`);
      if (definition.computer) await toPaneComputer({ cli, target, io, say, agents, listed, computer: definition.computer });
      return listed;
    }
    // The caller's agent archived (the list leaves it out): its id is held, and a create under the key would answer it
    // again. Said, with how to have it back, before anything is made.
    if (archived === undefined) {
      archived = await agentsOf(cli, target, io, { archived: true });
      const mine = ownCandidates(archived, own, name, harness)[0];
      if (mine) throw cli.fail(1, `${say}: the ${label} agent made for you, ${printable(mine)}, is archived. A workspace admin can unarchive it with \`agentrun agents unarchive ${printable(mine)}${flags}\`, or name another with --agent AGENT_ID.`);
    }
    const made = await call(cli, target, io, "POST", "/agents", { definition }, { headers: { "Idempotency-Key": key } });
    const id = made.answer?.agent_id;
    if (typeof id === "string" && AGENT_ID.test(id)) {
      io.stderr.write(`${say}: made agent ${id} for you\n`);
      return id;
    }
    // A computer the server refuses (no dev box image, a box larger than it allows the caller, or none of this kind): the
    // next asked (nextComputer), its size kept on the box's own image, each step said once.
    const next = definition.computer ? nextComputer(definition.computer, made.refused) : undefined;
    if (next) {
      io.stderr.write(`${say}: ${next.words}, for the ${label} agent made for you\n`);
      definition = next.computer ? { ...base, computer: next.computer } : base;
      key = keyOf(definition);
      continue;
    }
    if (made.refused?.code === "idempotency_in_progress" && Date.now() < until) {
      const ms = made.refused.retry_after_ms;
      await sleep(Number.isFinite(ms) && ms > 0 ? Math.min(ms, 5_000) : IN_FLIGHT_MS);
      continue;
    }
    if (made.refused?.code === "agent_exists") {
      // The id taken: another terminal made the agent past the key's window, so the list is read again, once, and the
      // create is never sent again.
      const again = await agentsOf(cli, target, io);
      const listedNow = ownAgentOf(again, own, name, harness, definition.instructions);
      if (listedNow) {
        io.stderr.write(`${say}: agent ${listedNow}, made for you\n`);
        if (definition.computer) await toPaneComputer({ cli, target, io, say, agents: again, listed: listedNow, computer: definition.computer });
        return listedNow;
      }
      // Still taken, with none listed as made: the CLI's agent whose instructions were edited since, when it is the one
      // agent of the name and harness here; more than one, which is meant is not guessed.
      const edited = ownCandidates(again, own, name, harness);
      if (edited.length === 1 && AGENT_ID.test(edited[0])) {
        io.stderr.write(`${say}: agent ${edited[0]}, made for you (its instructions edited)\n`);
        // Its instructions are the person's, its computer still the CLI's to upgrade when no one chose one (toPaneComputer).
        if (definition.computer) await toPaneComputer({ cli, target, io, say, agents: again, listed: edited[0], computer: definition.computer });
        return edited[0];
      }
      // No agent under the id in either list: one removed (archived, then purged) still holds it, and no create under it
      // can succeed. Said, never another id tried.
      const under = (agent) => typeof agent?.agent_id === "string" && (agent.agent_id === own || agent.agent_id.endsWith(`-${own}`));
      if (!again.some(under) && !archived.some(under)) throw cli.fail(1, `${say}: the id of the ${label} agent made for you, ${own}, is reserved by a removed agent; name another with --agent AGENT_ID.`);
      const which = edited.length > 1 ? ` (agents under it: ${edited.map(printable).join(", ")})` : "";
      throw cli.fail(1, `${say}: an agent ${own} is here that is not this CLI's ${label} agent${which}. Name one with --agent AGENT_ID.`);
    }
    if (made.refused) {
      const words = `${printable(made.refused.code)}: ${printable(made.refused.message)}`;
      // Refused for the caller's role in the workspace (403, reason role_denied, as the hosted API sends it in
      // details.reason): said with who can change that, and --agent, before the server's own words. Any other 403 (a key
      // without the deploy scope, another workspace) keeps the server's words alone.
      if (made.refused.status === 403 && (made.refused.code === "role_denied" || made.refused.details?.reason === "role_denied")) throw cli.fail(4, `${say}: making the ${label} agent for you needs a workspace role that can deploy agents; ask a workspace admin for one, or name an agent with --agent AGENT_ID. The server answered ${words}${/[.!?]$/.test(words) ? "" : "."}`);
      throw cli.fail(refusalExit(made.refused.status), `${say}: no agent was made: ${words}${/[.!?]$/.test(words) ? "" : "."} Name one with --agent AGENT_ID.`);
    }
    throw cli.fail(1, `${say}: the server made an agent and named no agent id.`);
  }
}

/** A pane's name as the server takes it (serve's pane-names.ts PANE_NAME): 1 to 32 lowercase letters, digits and dashes,
 *  starting with a letter or a digit. `main` names a pane started with none while no other was live. */
export const PANE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const PANE_MAIN = "main";

/** `flag NAME` refused, in words, when NAME is no pane name the server takes; else undefined. */
export const paneNameRefusal = (flag, name) =>
  PANE_NAME.test(name) ? undefined : `${flag} ${name}: a pane's name is 1 to 32 lowercase letters, digits and dashes, starting with a letter or a digit.`;

/** A pane command's --pane checked with its other flags, before any request: the refusal's words, or undefined. */
export const paneFlagRefusal = (say, values) =>
  values.pane === undefined ? undefined : values.run !== undefined ? `${say} takes --pane NAME (a pane by its name) or --run RUN_ID (one already started), not both.` : paneNameRefusal("--pane", values.pane);

/** What a start's body adds for --pane: the pane's name, which the server joins or makes. */
export const paneNamed = (values) => (values.pane !== undefined ? { pane_name: values.pane } : {});

/** `word` as a shell reads it back: as it is when it holds nothing a shell acts on, else in single quotes. */
const shellWord = (word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`);

/** The server a command named (--base-url, --data), as flags that name it again from any folder: --data as the absolute
 *  path it resolved to (cli.mjs targetOf resolves it so). Never a token, which no flag carries. As cli.mjs's targetFlags. */
export const targetFlags = (values) => ["base-url", "data"].flatMap((name) => (typeof values[name] === "string" ? [` --${name} ${shellWord(name === "data" ? resolve(values[name]) : values[name])}`] : [])).join("");

/** The command a pane command's exit line gives to attach again, on the server the command named (targetFlags), with the
 *  --effort it was given (never one it read elsewhere, as Codex's own config): by the pane's name when it was given one
 *  (--pane, with `agent`, the agent the start resolved (--agent, the checkout's, or the default), so the command reaches
 *  the same pane from any folder, and the --max-cost-usd given, so a pane started again by it once this one ended has
 *  the same cap and effort), else by its run (whose cap is its own). */
export const againCommand = (say, values, runId, agent = values.agent) => {
  const effort = values.effort !== undefined ? ` --effort ${shellWord(values.effort)}` : "";
  if (values.pane === undefined) return `${say} --run ${runId}${effort}${targetFlags(values)}`;
  const cap = values["max-cost-usd"] !== undefined ? ` --max-cost-usd ${Number(values["max-cost-usd"])}` : "";
  return `${say}${agent !== undefined ? ` --agent ${shellWord(agent)}` : ""} --pane ${shellWord(values.pane)}${cap}${effort}${targetFlags(values)}`;
};

/** Whether a refusal (call's `refused`) is the server having no such route at all, an older server's: 405, 501, or a 404
 *  whose body is not JSON (a proxy's page) or is serve's router's "no route". A JSON 404 otherwise is the server's own
 *  answer about an agent or a pane it does not have. */
export const noRoute = (refused) =>
  refused.status === 405 || refused.status === 501 || (refused.status === 404 && (refused.json !== true || /^no route /.test(String(refused.message))));

/** The panes of `agent` (GET /agents/{agent_id}/panes): `{ panes, max }` (`max` null for no maximum), `{ unsupported }`
 *  when the server has no such route (noRoute), or `{ refused }`. */
export async function panesOf({ cli, target, io, agent }) {
  const read = await call(cli, target, io, "GET", `/agents/${encodeURIComponent(agent)}/panes`);
  if (read.refused) return noRoute(read.refused) ? { unsupported: true } : { refused: read.refused };
  const panes = Array.isArray(read.answer?.panes) ? read.answer.panes.filter((one) => one !== null && typeof one === "object") : [];
  return { panes, max: Number.isInteger(read.answer?.max_panes) ? read.answer.max_panes : null };
}

/** Before a start of the pane named `name` of `agent`: a name other than main is refused when the server has named panes
 *  off, said by `say`. Off: it lists no panes (an older server), or holds an agent to one live pane (`max_panes` 1), where
 *  every pane mounts the agent's one folder; an older server takes no pane name at all, so it is told to start without
 *  one, never with main. Any other refusal of the read is returned (call's `refused`), else undefined: the start, after
 *  it, says its own. */
async function namedPaneCheck({ cli, target, io, say, agent, name }) {
  if (name === undefined || name === PANE_MAIN) return undefined;
  const read = await panesOf({ cli, target, io, agent });
  if (read.unsupported) throw cli.fail(1, `${say}: --pane ${name}: this server lists no panes, so it has no named panes. Start without --pane for the agent's one pane.`);
  if (read.max === 1) throw cli.fail(1, `${say}: --pane ${name}: named panes are off on this server: it holds an agent to one live pane (max_panes 1). Start without --pane (or with --pane main) for the agent's one pane.`);
  return read.refused;
}

/** The failure of a start of the pane `name` whose panes read (namedPaneCheck) was refused other than as a server with
 *  named panes off says: the server's words, printable, exit 4 for a token refused (401, 403), else 1; `missing`, said
 *  after them when the server has no such agent (not_found), as the start would. */
const paneReadFailed = ({ cli, say, name, refused, missing }) => {
  const words = `${printable(refused.code)}: ${printable(refused.message)}`;
  const next = missing && refused.code === "not_found" ? `${/[.!?]$/.test(words) ? "" : "."} ${missing}` : "";
  return cli.fail(refusalExit(refused.status), `${say}: --pane ${name}: the server's panes were not read: ${words}${next}`);
};

/** What a pane CLI `name` adds to a server's not_found for the agent it chose itself (no --agent, no GitHub
 *  checkout): where the agent comes from instead. */
export const noAgentHint = (name, envName) => `Run agentrun ${name} in a checkout whose origin is on GitHub (its agent is made for you), or name an agent with --agent AGENT_ID (or ${envName}).`;

/** The pane of `agent` started with `body` (its `pane` the CLI): `{ runId, existing }`, existing when the server answered
 *  with the agent's live pane (of the name `body.pane_name` asks; none, its newest), which this CLI joins. A name other
 *  than main is checked first against a server with named panes off (namedPaneCheck); a read of its panes refused
 *  otherwise (a 500, a 429) stops the start too, nothing posted (paneReadFailed). A refused start fails the command
 *  with the server's words on a line led by `say` ("agentrun codex"). If the server has no such agent, the line ends
 *  with `missing`. */
export async function startPane({ cli, target, io, say, agent, body, missing }) {
  const unread = await namedPaneCheck({ cli, target, io, say, agent, name: body.pane_name });
  if (unread) throw paneReadFailed({ cli, say, name: body.pane_name, refused: unread, missing });
  const made = await call(cli, target, io, "POST", `/agents/${encodeURIComponent(agent)}/runs`, body);
  if (made.refused) {
    const words = `${spoken(made.refused.code)}: ${spoken(made.refused.message)}`;
    // A workspace out of credits (402 insufficient_credits): where to add funds, from the refusal.
    const funds = fundsLine(made.refused, consoleOf(target.base));
    const extra = missing && made.refused.code === "not_found" ? missing : funds;
    const next = extra ? `${/[.!?]$/.test(words) ? "" : "."} ${extra}` : "";
    throw cli.fail(1, `${say}: the run was not started: ${words}${next}`);
  }
  const runId = made.answer?.run_id;
  if (typeof runId !== "string" || !ID.test(runId)) throw cli.fail(1, `${say}: the server started a run and named no run id.`);
  return { runId, existing: made.answer?.existing === true };
}

/** A new run of pane CLI `name`'s agent on `harness` (`label` names the agent made for it): `{ runId, made, agent }`, `made`
 *  false for a run the server answered with as existing (one joined, not this command's). The agent: --agent; else the one
 *  bound to this checkout's GitHub repo (repoAgent); else `variable`, else the agent named `name`. On AgentRun cloud, which
 *  binds no repo and scopes ids to the workspace: `variable`, else the caller's own (ownAgent). An agent made here is made
 *  on `model`, when given (repoAgent and ownAgent say how). Every agent but the repo's
 *  (which repoAgent checked from the list it read) is read before any run, the caller's own on AgentRun cloud too, and
 *  refused in words unless it suits the TUI (checkPaneAgent). A read that fails refuses: no run starts unchecked. A regular
 *  run, a new one at each start: its input --task, else none (its first turn the TUI's first message, which the run waits
 *  for), and `extra` in its body. The repo's agent's run names the checkout's repository (launch.repo): a GitHub URL in the
 *  task never picks another. */
export async function startPaneRun({ cli, target, io, values, env, name, harness, label, variable, extra = {}, model }) {
  const say = `agentrun ${name}`;
  const repo = values.agent === undefined ? githubRepo(originOf(env)) : undefined;
  const fallback = env[variable] || name;
  const hosted = values.agent === undefined && (repo || !env[variable]) ? await hostedCapabilities({ cli, target, io }) : undefined;
  const agent = values.agent ?? (hosted ? env[variable] || (await ownAgent({ cli, target, io, name, harness, label, capabilities: hosted, flags: targetFlags(values), model })) : repo ? await repoAgent({ cli, target, io, repo, name, harness, fallback, model }) : fallback);
  if (!AGENT_ID.test(agent)) throw cli.fail(REFUSED, `${variable} ${agent}: not an id.`);
  // The default agent, chosen with no checkout to go by: a server without it is told how to name one.
  const missing = values.agent === undefined && !repo && !hosted ? noAgentHint(name, variable) : undefined;
  const repoChecked = values.agent === undefined && !hosted && Boolean(repo);
  if (!repoChecked) await checkPaneAgent({ cli, target, io, say, agent, harness, missing });
  const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
  const body = { input: { content: values.task ?? "" }, ...(repoChecked ? { repo } : {}), ...extra, ...(cap !== undefined ? { max_cost_usd: cap } : {}) };
  const started = await startPane({ cli, target, io, say, agent, body, missing });
  io.stderr.write(`${say}: run ${started.runId}\n`);
  return { runId: started.runId, made: !started.existing, agent };
}

/** What `say` (a pane command) tells a person who gave --max-cost-usd `asked` to a run already started (--run, or the
 *  agent's live pane joined): a run's cap is set at its start, so the flag changes nothing here, and the command says so,
 *  with the run's own cap `kept` (null: none; undefined: its read failed) and how to raise it. Undefined when the run's
 *  cap is the one asked for. Only words: nothing here changes a cap. */
export function capKeptLine(say, runId, asked, kept) {
  const flag = `${say}: --max-cost-usd ${asked} is not applied`;
  if (kept === undefined) return `${flag}: run ${runId} was started already and keeps its own cap (agentrun runs get ${runId} shows it).`;
  if (kept === null) return `${flag}: run ${runId} was started with no cap and keeps none.`;
  if (kept === asked) return undefined;
  const dollars = `$${kept.toFixed(2)}`;
  if (asked > kept) return `${flag}: run ${runId} keeps its cap of ${dollars}. To raise it: agentrun runs raise-cap ${runId} --max-cost-usd ${asked}`;
  return `${flag}: run ${runId} keeps its cap of ${dollars}; a run's cap is raised, never lowered.`;
}

/** Says capKeptLine for `runId`, a run this command attaches to without starting it, when --max-cost-usd `cap` was given:
 *  the run read for its cap (`cost.cap_usd`, absent when it has none), for CAP_READ_MS at most. No cap given: no read,
 *  nothing said. Returns the line to print again once the TUI is gone, else undefined. */
export async function sayCapKept({ cli, target, io, say, runId, cap }) {
  if (cap === undefined) return;
  const read = await call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}`, undefined, { signal: AbortSignal.timeout(CAP_READ_MS) }).catch(() => undefined);
  const capUsd = read?.answer?.cost?.cap_usd;
  const kept = !read?.answer ? undefined : typeof capUsd === "number" ? capUsd : null;
  const line = capKeptLine(say, runId, cap, kept);
  if (line) io.stderr.write(`${line}\n`);
  return line;
}

/** How long a refused attach's cancel (cancelUnattached) has, its read of the run and its cancel together: past it, the
 *  cancel is unconfirmed and the refusal is said. */
export const CANCEL_MS = 5_000;

/** The most timeline pages a refused attach's cancel reads to count a run's messages: past them, the run has work. */
const COUNT_PAGES = 20;

/** A person's message on a run's timeline: a `user_message` with words, never a grade's (an id ending `:feedback`). */
const personMessage = (row) => row?.kind === "user_message" && typeof row.text === "string" && row.text.trim() !== "" && !String(row.id ?? "").endsWith(":feedback");

/** Cancels run `runId`, one this command started and never attached a terminal to (a refused attach), while it has no
 *  work but what this command gave it: read first (GET /runs/{run_id}), then its messages counted on its timeline (GET
 *  /runs/{run_id}/timeline: the run read names no count of turns or messages), it is cancelled only while it holds at
 *  most `ownMessages` (1 for a run started with a task, its own first message; 0 for one started with none). A message
 *  more is another client's work, never cancelled here: the run is left, said in one line. The cancel route answers once
 *  the cancel is queued (202): said as requested, or nothing for a run that had ended (`already_terminal`, or 409 and
 *  410). A read or a cancel that fails, or that `deadlineMs` (CANCEL_MS) passes, is said in one line with how to cancel
 *  it. Never throws, and never takes past `deadlineMs`: the refusal is still what is said after it. */
export async function cancelUnattached({ cli, target, io, say, runId, ownMessages = 0, deadlineMs = CANCEL_MS, why = "its terminal was refused" }) {
  const signal = AbortSignal.timeout(deadlineMs);
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ late: true }), deadlineMs);
    timer.unref?.();
  });
  const within = (method, path) => Promise.race([call(cli, target, io, method, path, undefined, { signal }).then((done) => (Object.keys(done).length ? done : { late: true }), (error) => ({ refused: { message: error instanceof Error ? error.message : String(error) } })), expired]);
  const unconfirmed = (why) => io.stderr.write(`${say}: run ${runId} was not cancelled (${printable(why).slice(0, 200)}): cancel it with agentrun runs cancel ${runId}\n`);
  const late = `no answer within ${Math.round(deadlineMs / 1000)} s`;
  const run = `/runs/${encodeURIComponent(runId)}`;
  try {
    const read = await within("GET", run);
    if (read.late) return unconfirmed(late);
    if (!read.answer) return unconfirmed(read.refused?.message ?? "its state could not be read");
    // Ended already: nothing to cancel, and nothing more to say.
    if (endOf(read.answer)) return;
    // Its person's messages, page by page: more than its own is work another client gave it.
    let messages = 0;
    let after = 0;
    let whole = false;
    for (let page = 0; page < COUNT_PAGES && messages <= ownMessages; page++) {
      const listed = await within("GET", `${run}/timeline?after=${after}&wait_ms=0`);
      if (listed.late) return unconfirmed(late);
      if (!listed.answer) return unconfirmed(listed.refused?.message ?? "its messages could not be read");
      const rows = Array.isArray(listed.answer.rows) ? listed.answer.rows : [];
      messages += rows.filter(personMessage).length;
      if (listed.answer.has_more !== true) {
        whole = true;
        break;
      }
      // More said, and a cursor that cannot read on to it (none, or one that does not move): the timeline is not read
      // whole, so the run is left running.
      if (typeof listed.answer.next_after !== "number" || listed.answer.next_after <= after) break;
      after = listed.answer.next_after;
    }
    if (messages > ownMessages || !whole) return void io.stderr.write(`${say}: run ${runId} was left running: another client has sent it work. Cancel it with agentrun runs cancel ${runId} if it is not wanted.\n`);
    const done = await within("POST", `${run}/cancel`);
    if (done.late) return unconfirmed(late);
    if (done.answer) {
      if (done.answer.already_terminal === true) return;
      return void io.stderr.write(`${say}: run ${runId}: cancellation requested, as ${why}, so nothing more runs or bills.\n`);
    }
    // A run that ended already (409, 410) has nothing to cancel, and nothing more to say.
    if (done.refused?.status === 409 || done.refused?.status === 410) return;
    unconfirmed(done.refused?.message ?? "no answer");
  } finally {
    clearTimeout(timer);
  }
}

/** The server's socket for `base` (http or https). */
export function dial(base, connectors = { tcp, tls }) {
  const secure = base.protocol === "https:";
  const port = Number(base.port || (secure ? 443 : 80));
  const socket = secure ? connectors.tls({ host: base.hostname, port, servername: base.hostname }) : connectors.tcp({ host: base.hostname, port });
  // Nagle off: a keystroke or a frame is a few bytes, and one held for the last one's ACK is a round trip of lag.
  socket.setNoDelay(true);
  return { socket, ready: secure ? "secureConnect" : "connect" };
}

/** The most of a refused handshake's answer read for its words. */
const REFUSAL_MAX = 16 * 1024;
/** How long a refused handshake's answer is read for its words once its status is in. */
const REFUSAL_READ_MS = 2_000;
/** The most of a server's refusal message printed. */
const REFUSAL_CHARS = 300;
/** The marks printable leaves that change how a line reads, unseen (as pi-tui.mjs inert cuts them): the Arabic letter mark,
 *  zero-width spaces and joiners, the left-to-right and right-to-left marks, and the byte-order mark. */
const MARKS = /[\u061c\u200b-\u200f\ufeff]/g;
/** A server's words as these commands print them: on one line with no control character (printable), none of the
 *  invisible marks (MARKS) either, and at most `max` characters, so a word the server sends can't move the cursor,
 *  retitle the terminal, write its clipboard or reorder the line it is on. */
export const spoken = (words, max = REFUSAL_CHARS) => printable(String(words ?? "").replace(MARKS, "")).slice(0, max);

/** A refused handshake's answer `raw` (its bytes as latin1 text: one character a byte) read as HTTP reads it: its body,
 *  de-chunked when it came `Transfer-Encoding: chunked` (as an edge re-frames an origin's answer, keeping the connection
 *  alive), else to its `Content-Length` or as far as it came. `whole`: the body is all in (the last chunk, or its length
 *  reached); `body`: what of it came, undefined for an answer that is no HTTP response or a chunk that is no chunk. */
export function refusalBody(raw) {
  const end = raw.indexOf("\r\n\r\n");
  if (end < 0) return { whole: false };
  const head = raw.slice(0, end);
  let rest = raw.slice(end + 4);
  if (!/^transfer-encoding:[^\r\n]*\bchunked\b/im.test(head)) {
    const length = /^content-length:\s*(\d+)\s*$/im.exec(head);
    if (!length) return { whole: false, body: rest };
    const size = Number(length[1]);
    return { whole: rest.length >= size, body: rest.slice(0, size) };
  }
  let body = "";
  for (;;) {
    const line = rest.indexOf("\r\n");
    if (line < 0) return { whole: false, body };
    const size = rest.slice(0, line).split(";")[0].trim();
    if (!/^[0-9a-fA-F]{1,8}$/.test(size)) return { whole: true };
    const n = Number.parseInt(size, 16);
    if (n === 0) return { whole: true, body };
    if (rest.length < line + 2 + n + 2) return { whole: false, body };
    if (rest.slice(line + 2 + n, line + 4 + n) !== "\r\n") return { whole: true };
    body += rest.slice(line + 2, line + 2 + n);
    rest = rest.slice(line + 4 + n);
  }
}

/** The server's words in a refused handshake's answer `raw` (refusalBody's bytes): the `message` of a JSON
 *  `{"error": {"code", "message"}}` body, alone, made safe for a terminal and bounded; else undefined (no body, a body
 *  that is no JSON, a chunk that is no chunk). */
export function refusalMessage(raw) {
  const { body } = refusalBody(raw);
  if (body === undefined) return undefined;
  let said;
  try {
    said = JSON.parse(Buffer.from(body, "latin1").toString("utf8"))?.error?.message;
  } catch {
    return undefined;
  }
  const shown = typeof said === "string" ? spoken(said) : "";
  return shown || undefined;
}

/** What a refusal of the attach (401, 403) prints: the server's words when it gave some (refusalMessage), else the plain
 *  line. Never that the run ended: a refusal is no timing. */
export function attachRefusal(status, message) {
  if (message) return message;
  return status === 401 ? "The server refused this CLI's token for the run's session." : `Attaching a terminal to this run was refused (${status}).`;
}

/** The status the server's attach route answers a handshake with now: 101 once the run's session is up, 404 before; 0
 *  for none (unreachable, or `signal` aborted). A refusal (`refusal(status)`: 401 and 403) is read on for its words
 *  (`message`, refusalMessage): its body, until it ends, REFUSAL_MAX or REFUSAL_READ_MS. `keep`: a 101's socket is kept
 *  open and handed back once its head is whole, `{ status, socket, rest }`, `rest` the bytes that came after the head. */
export function probe(base, path, token, signal, { refusal = (status) => status === 401 || status === 403, keep = false } = {}) {
  return new Promise((resolve) => {
    const { socket, ready } = dial(base);
    let settled = false;
    let refusedAt;
    // A session's handshake answered is closed as a WebSocket closes (a masked close, 1000), so the session reads a close
    // and not a reset; anything after it (the session's own close) ends the socket.
    const done = (status, message) => {
      if (settled) return void socket.destroy();
      settled = true;
      clearTimeout(refusedAt);
      signal?.removeEventListener("abort", off);
      if (status === 101 && keep) {
        socket.off("data", onData).off("error", lost).off("close", closed).off("timeout", lost).setTimeout(0);
        return void resolve({ status, socket, rest: Buffer.from(head.slice(head.indexOf("\r\n\r\n") + 4), "latin1") });
      }
      if (status === 101) socket.end(CLOSE_FRAME);
      else socket.destroy();
      resolve({ status, ...(message ? { message } : {}) });
    };
    const off = () => done(0);
    signal?.addEventListener("abort", off, { once: true });
    // A refusal whose body the socket lost (a reset, a stall) is still the refusal: its status kept, no words of its own.
    const lost = () => done(refused);
    socket.setTimeout(15_000, lost);
    socket.once("error", lost);
    // A connection closed before any answer is none (0), at once: never left for the 15 s timeout.
    const closed = () => (refused ? words() : done(0));
    socket.once("close", closed);
    socket.once(ready, () => {
      socket.write([`GET ${path} HTTP/1.1`, `Host: ${base.host}`, `Authorization: Bearer ${token}`, "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64")}`, "Sec-WebSocket-Version: 13", "", ""].join("\r\n"));
    });
    let head = "";
    /** A refusal's status once its head is in (401, 403); 0 before. */
    let refused = 0;
    // The words of a refusal: its body read whole (Content-Length), or to the socket's end, within its bounds.
    const words = () => done(refused, refusalMessage(head));
    const onData = (chunk) => {
      head += chunk.toString("latin1");
      if (refused) {
        // Its body whole (its length reached, or its last chunk in: a chunked answer may keep the connection open), or
        // as much as the bounds read.
        if (head.length >= REFUSAL_MAX || refusalBody(head).whole) words();
        return;
      }
      const line = /^HTTP\/1\.1 (\d{3})/.exec(head);
      if (!line) return;
      const status = Number(line[1]);
      // A socket kept: its head whole first, what follows it the run's first frames.
      if (status === 101 && keep && !head.includes("\r\n\r\n")) return void (head.length > REFUSAL_MAX && done(0));
      if (!refusal(status)) return void done(status);
      refused = status;
      socket.once("end", words).once("close", words);
      refusedAt = setTimeout(words, REFUSAL_READ_MS);
      socket.emit("data", Buffer.alloc(0));
    };
    socket.on("data", onData);
  });
}

/** The attach route's path for `cli` under the server's base path. */
export const attachPath = (target, runId, cli) => `${new URL(target.base).pathname.replace(/\/$/, "")}/runs/${encodeURIComponent(runId)}/attach/${cli}`;

/** Waits until the run's session answers a handshake at `path` (the server's route wakes a parked pane and waits for
 *  it), saying the run's phase as it changes (`say`, else on stderr as `agentrun <name>`). Fails when the run ended
 *  first, the token is refused, or READY_MS passes; a server still starting (503) is waited for, said as "starting".
 *  `label` names the session in what it says ("Codex session"). `patient`: a server it cannot reach (one restarting), or
 *  whose gateway answers 502 or 504 for it (one being redeployed), is waited for too, until READY_MS. `signal`: the wait called off (it returns). `ended`: the run's end handed to it (it
 *  returns), as an attached TUI ends with the run, instead of a failure. */
export async function paneUp({ cli, target, io, runId, path, name, label, say = (phase) => io.stderr.write(`agentrun ${name}: ${spoken(phase)}\n`), patient = false, signal, ended, refused, refusal = (status) => status === 401 || status === 403 }) {
  const base = new URL(target.base);
  const until = Date.now() + READY_MS;
  let said = "";
  let readAt = 0;
  for (;;) {
    if (signal?.aborted) return;
    const { status, message } = await probe(base, path, target.token, signal, { refusal });
    if (signal?.aborted) return;
    if (status === 101) return;
    // Refused (`refusal`: 401 and 403 unless the command says more), the person is told so in the server's words, never
    // left to wait out a run that then ends unattached.
    if (refusal(status)) {
      // What a refusal leaves to undo (`refused`: a run this command started, cancelled), before it is said.
      await refused?.();
      throw cli.fail(1, attachRefusal(status, message));
    }
    if (Date.now() - readAt < READ_MS) {
      await new Promise((resolve) => setTimeout(resolve, PROBE_MS));
      continue;
    }
    readAt = Date.now();
    if (Date.now() > until) throw cli.fail(1, `Run ${runId}'s ${label} did not come up in ${READY_MS / 60_000} minutes (is the pane experiment on for this server?).`);
    let read;
    try {
      read = await call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}`);
    } catch (error) {
      if (!patient) throw error;
      if (said !== "unreachable") say((said = "unreachable"));
      continue;
    }
    // 502 and 504: the gateway in front of the server could not reach it (a redeploy), as a server it cannot reach.
    if (patient && (read.refused?.status === 502 || read.refused?.status === 504)) {
      if (said !== "unreachable") say((said = "unreachable"));
      continue;
    }
    // 404: no run of that id the caller may see; the route's 404 meanwhile is a session not up yet.
    if (read.refused?.status === 404) throw cli.fail(1, `Run ${runId} was not found.`);
    // 503: a server still starting (its store opening), waited for like a session not yet up.
    if (read.refused && read.refused.status !== 503) throw cli.fail(1, `GET /runs/${runId}: ${spoken(read.refused.code)}: ${spoken(read.refused.message)}`);
    const run = read.answer ?? {};
    const over = endOf(run);
    if (over) {
      if (ended) return ended(over);
      // Why it ended, where its read says (a failed run's error), so the person sees the reason, not only the end.
      const why = typeof run.error?.message === "string" && run.error.message ? `: ${spoken(run.error.message)}` : ".";
      throw cli.fail(1, `Run ${runId} ended (${over}) before its ${label} came up${why}`);
    }
    const phase = read.refused ? "starting" : typeof run.phase === "string" ? run.phase : run.status ?? "";
    if (phase && phase !== said) say((said = phase));
    await new Promise((resolve) => setTimeout(resolve, PROBE_MS));
  }
}
