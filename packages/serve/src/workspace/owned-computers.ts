// The computers that belong to a person (store.ownedComputers): each one's owner is one person in one workspace, as the
// backend in front of the server names them, and nobody but that person's own run may have it. The rule is here once
// (ownedBy); the claim holds a run to it before the computer hears a word, and the save, the start and the list ask the
// same.
//
// A person is known only by the name the backend sends beside its server token (AgentRun-Caller, run-caller.ts). A run a
// trigger, a key or another run started, or the backend for nobody, is no person's, and has no person's computer.
import { createHash } from "node:crypto";
import type { DeviceOwner, OwnedComputerRow, OwnedComputers } from "../store/index.js";

/** The person a run's or a request's caller names (`token:<id>/user:<name>`), as the backend names them; undefined for a
 *  caller that is no person. */
export const personOf = (caller: string | undefined): string | undefined => /^token:[^/]+\/(user:[^/]+)$/.exec(caller ?? "")?.[1];

/** Whether one person is behind both callers: the same caller, or the same person named under two server tokens. Only
 *  callers that reach one run are compared, so both are in its workspace, or their token names none and stands for it. Two
 *  that name no person are not the same for that. */
export const samePerson = (a: string | undefined, b: string | undefined): boolean => a !== undefined && (a === b || (personOf(a) !== undefined && personOf(a) === personOf(b)));

/** Whom a run or a request is for: the workspace it is in, the workspace of the agent, and the person. */
export interface OwnedAsk {
  readonly workspace: string | null | undefined;
  readonly agentWorkspace: string | null | undefined;
  readonly person: string | undefined;
}

/** Whether `row` is there and its owner's own ask is this one: the same workspace on the run and its agent, and the same
 *  person. */
export function ownedBy(row: OwnedComputerRow | undefined, ask: OwnedAsk): row is OwnedComputerRow {
  return row !== undefined && row.revokedAt === null && ask.person !== undefined && row.owner.person === ask.person &&
    row.owner.workspace === ask.workspace && row.owner.workspace === ask.agentWorkspace;
}

/** Computer `id` where `ask` may have it, its row read now; else undefined, whatever the reason. */
export async function ownedFor(owned: Pick<OwnedComputers, "get">, id: string, ask: OwnedAsk): Promise<OwnedComputerRow | undefined> {
  const row = ask.person === undefined ? undefined : await owned.get(id);
  return ownedBy(row, ask) ? row : undefined;
}

/** The same words for a computer that is another person's, another workspace's, removed or unknown, so none of them tells
 *  that it is there. */
export const notOwnedWords = (provider: string): string => `${provider} is not a computer of the person this is for in this workspace: a person's computer runs only what they start themselves, on an agent of the same workspace; pair it there, or name another computer`;

/** Why no trigger opens a turn on a person's computer. */
export const OWNED_TRIGGER_WORDS = "This agent's computer belongs to a person, and runs only what they start themselves: a trigger starts and messages nothing on it.";

/** The computers a person has in a workspace at once. */
export const OWNED_COMPUTERS_MAX = 16;
/** The longest text a backend gives to be shown at the computer (OwnedPairingCode account, place), in characters. */
export const OWNED_TEXT_MAX = 128;

/** `owner` as a computer is told it and gives it back at its pairing: a mark of the two names, never the names. */
export const ownerMark = (owner: DeviceOwner): string => createHash("sha256").update(JSON.stringify(["owner", owner.workspace, owner.person])).digest("hex");

/** The routes that make a run go on or drive its computer: on a run that has a person's computer, that person's alone. What
 *  ends or holds a run (stop, cancel, pause, its computer's release, its delete) is not one, nor is any read. */
export const OWNED_RUN_DRIVES: ReadonlySet<string> = new Set([
  "sendMessage", "answerApproval", "raiseRunCap", "resumeRun", "startRun", "callRunComputer", "takeOverRunComputer", "handBackRunComputer",
  "createRunComputerViewer", "handBackRunBrowser",
]);

/** The header a backend names the computer's owner in on its own request, which names no caller: that what it sends into the
 *  run is that person's. It answers the one question of mayDrive and nothing else: the request stays the backend's, with
 *  what a backend may say beside it, and nothing is written of it. */
export const OWNER_NAME = "AgentRun-Owner";
export const OWNER_HEADER = "agentrun-owner";
/** The routes that take it: what a backend sends on for a person by itself. */
export const OWNER_ROUTES: ReadonlySet<string> = new Set(["sendMessage", "raiseRunCap", "resumeRun"]);

/** Why such a run stays on the version of its agent it started on. */
export const OWNED_MOVE_WORDS = "This run works on a computer that belongs to a person, so it stays on the version of its agent it is on: start a new run for another.";

/** Why such a run takes nothing from anybody else. */
export const OWNED_RUN_WORDS = "This run works on a computer that belongs to a person, and only that person can send it on, answer it or drive its computer. It can still be stopped.";

/** Whether `ask` may drive a run whose computer is `provider`'s: anybody the route lets, where that is no person's; else its
 *  owner alone, in its workspace. A removed computer is still its owner's. */
export async function mayDrive(owned: Pick<OwnedComputers, "get">, provider: string, ask: Omit<OwnedAsk, "agentWorkspace">): Promise<boolean> {
  const row = await owned.get(provider);
  return row === undefined || (row.owner.person === ask.person && row.owner.workspace === ask.workspace);
}
