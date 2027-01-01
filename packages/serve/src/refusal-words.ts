// The words a model reads when a call it asked for is refused: one copy, shared by serve's tool gate (tool-gate.ts,
// which re-exports them) and the runner's loops (a denied ask's refusal), so a change of words lands in one place.

/** What every deny tells the model, plainly: the call never left, so nothing was charged for it. */
export const NOT_RUN = "It was not run: nothing was sent and nothing was charged.";
/** What a refusal says instead when an earlier attempt of the call may have been sent: an approved call cut mid-flight,
 *  or a replay-safe call the kernel runs again after a crash. Never a claim that nothing was charged. */
export const RAN_UNKNOWN = "It had started before the deny, and whether it took effect is not known.";
/** What a sub-agent of a CLI harness's own is answered when it asks the person. */
export const CHILD_ASKS_NOBODY = "Not asked: a sub-agent cannot ask the person. Put the question in your answer: the agent that started you can ask it.";
/** What one is answered when it calls a tool that speaks for the whole run, by the tool: refused whatever the call asks. */
export const CHILD_NEVER: Readonly<Record<string, string>> = {
  wake: "Not done: only the run's main agent can set a wake; tell it what to wait for.",
  team: "Not done: only the run's main agent can lead a team; tell it what another agent should do.",
  person_location: "Not read: only the run's main agent can read where the person is; work without it, or tell it what you need.",
};
/** What the model reads of a call that only reads, cut by its runner's stop (a deploy): the next runner never runs it again. */
export const CUT_BY_STOP = "This call was interrupted because the server stopped. It has no result. Call it again if you still need it.";
/** The same of a tool that calls others (a script, tools_call, a learned workflow): one of those may have taken effect. */
export const CALLS_CUT_BY_STOP = "This was interrupted because the server stopped. It has no result. A call it had started may have taken effect: check before you run it again.";
/** A call that a person's stop or cancel cut while it ran (runner/loop.ts plainStop). */
export const STOPPED_BEFORE_FINISHED = "Stopped before it finished.";
/** A call whose agent stopped before it was answered, with its runner staying (runner/loop.ts plainCut). */
export const AGENT_STOPPED_BEFORE_ANSWER = "The agent stopped before this call was answered. It may have taken effect: check before you run it again.";
/** A call that waited for approval when its run was stopped: withdrawn, never sent (its row's words, and its end's). */
export const STOPPED_WHILE_WAITING = "Not run: the run was stopped while it waited";
/** A call that waited when its run ended (completed or failed) without anyone stopping it: never sent. */
export const ENDED_WHILE_WAITING = "Not run: the run ended while it waited";
/** How a refusal of a setting's deny, or of an ask no one can approve, opens (deniedText, noApproverText). */
export const DENIED_OPENING = "Permission denied: ";
/** How a person's deny opens (refusedText). */
export const USER_DENIED_OPENING = "The user denied this ";
/** What a read-only bash policy's refusal says after the tool's name (bash-read-only.ts readOnlyText). */
export const READ_ONLY_REFUSED = " is read-only for this agent, so this call was refused: ";
/** What a refusal of a tool no call of which can pass says after its name (a bash policy or a pin that does not read). */
export const CANT_BE_CALLED = " can't be called: ";
/** The words a refused call's answer opens with (or, past the tool's name, says first): what a script that reads its
 *  calls' answers as text (Codex's code mode) checks for, as the desktop and phone kind skills name them. */
export const REFUSAL_OPENINGS: readonly string[] = [DENIED_OPENING, USER_DENIED_OPENING, READ_ONLY_REFUSED, CANT_BE_CALLED];
/** Where a permission was set (permissionFrom's `from`): the agent's own tool settings, the server's, or the default; or
 *  "unattended": an ask the agent's approvals "never" allowed. */
export type SettingFrom = "agent" | "server" | "default" | "unattended";
/** Where a deny can come from: a setting in a layer, or the default. Never "unattended", which only ever allows. */
export type DenyFrom = Exclude<SettingFrom, "unattended">;
/** Where a deny was set, in words: the place a person changes it. */
export const denyPlace = (from: SettingFrom = "server"): string => (from === "agent" ? "for this agent" : from === "default" ? "by default" : "on this server");
/** The refusal of a call whose tool is set to deny; of one held to another tool's setting (`heldTo`, a shell tool's
 *  bash), naming the setting to change and where it was set (`from`: this agent's settings or this server's). */
export const deniedText = (tool: string, heldTo?: string, from: SettingFrom = "server", ran: "no" | "unknown" = "no"): string => {
  // `ran`: "unknown" for a call an earlier attempt of which may have been sent (an approved call cut mid-flight, or a
  // replay-safe call run again after a crash): the words never claim it wasn't.
  const what = ran === "no" ? NOT_RUN : RAN_UNKNOWN;
  return heldTo && heldTo !== tool ? `${DENIED_OPENING}${tool} follows ${heldTo}'s setting, which is deny ${denyPlace(from)}. ${what} Don't retry it.` : `${DENIED_OPENING}${tool} is set to deny ${denyPlace(from)}. ${what} Don't retry it.`;
};
/** What the first deny of a call of the run's computer's own tools (a desktop's or a phone's, a browser's) says after
 *  its refusal, once: the computer is off for the rest of the run (tool-gate.ts RunGate.decide). */
export const computerOffWords = (kind: string): string => `The ${kind} is off for the rest of this run, so every later call of its tools is refused too.`;
/** The refusal of a later call of an off computer's tools, short: decided on the runner alone, no setting read. */
export const computerOffText = (kind: string, ran: "no" | "unknown" = "no"): string => `${DENIED_OPENING}the ${kind} is off for this run. ${ran === "no" ? NOT_RUN : RAN_UNKNOWN}`;
/** Why a later claim of a run starts no computer: an earlier claim's deny turned it off for the run (runner/
 *  computer-journal.ts computerTurnedOff). Said on the run's timeline. */
export const computerStillOffWords = (kind: string): string => `The ${kind} is off for this run: an earlier call of its tools was refused for a deny, so it is not started again.`;
/** Why a run never starts the agent's computer: every tool it serves is set to deny (tool-gate.ts computerDenied). A
 *  save's warning says it, and the run's timeline. */
export const computerDeniedWords = (kind: string): string => `Every tool for this agent's ${kind} is set to deny, so a run never starts it: allow one, or set the computer to none.`;
/** Why an agent saved asking to learn learns nothing here: this server's learning switch is off (learning.ts learningOf).
 *  A save's warning at definition.learning says it (server.ts saveable), and every read of the agent's view after
 *  (its `learning.message`, server.ts learningOfAgent). */
export const learningOffWords = "This server's learning is off (--learning, AGENTRUN_SERVE_LEARNING): the agent is saved with its learning setting, and its runs learn nothing until the server's learning is on.";
/** A workflow model node's tool set to ask: a model node cannot wait for a person's approval (the gate parks no workflow
 *  call), so the call is refused unrun and the model reads why (tool-gate.ts RunGate, on main and on the runner). */
export const modelNodeAskText = (tool: string, ran: "no" | "unknown" = "no"): string =>
  `This ${tool} call needs a person's approval, which a workflow's model node cannot wait for; ${ran === "no" ? "it was not run." : `it was not run again. ${RAN_UNKNOWN}`}`;
/** A workflow call node's tool set to ask: a call node cannot wait for a person's approval, so it is refused unrun
 *  (main's per-run process and the runner's workflow spec, the same words). */
export const callNodeAskText = (tool: string): string => `This ${tool} call needs a person's approval, which a workflow's call node cannot wait for; it was not run.`;
/** A call a person denied, with their reason when they gave one. */
export const refusedText = (tool: string, note?: string, ran: "no" | "unknown" = "no"): string => `${USER_DENIED_OPENING}${tool} call. ${ran === "no" ? NOT_RUN : RAN_UNKNOWN}${note ? ` Reason: ${note}` : ""}`;
