// What an ACP harness is, as its adapter states it, and the codes its refusals carry. Narrower than the kernel's
// AdapterFacts: an ACP agent's wire, policy and install are its recipe's (S1's table makes those optional for plan
// harnesses), so this states only what the adapter itself guarantees. Written for AgentRun.

/** The codes the adapter's refusals start with (`<code>: <words>`), so a host tells them apart without reading words. */
export const ACP_CODES = Object.freeze({
  /** initialize advertised less than the recipe declares (session/load, MCP over HTTP). */
  capabilityMismatch: "ACP_CAPABILITY_MISMATCH",
  /** initialize answered a protocol version the adapter does not speak. */
  protocolMismatch: "ACP_PROTOCOL_MISMATCH",
  /** A plan-billed run reached the owner's limit of session/prompt turns. */
  turnLimit: "ACP_TURN_LIMIT",
  /** A plan-billed run reached the owner's limit of tool calls. */
  toolCallLimit: "ACP_TOOL_CALL_LIMIT",
  /** The agent's process ended, or never answered initialize. */
  agentExited: "ACP_AGENT_EXITED",
  /** The agent stopped the turn at its own limit of requests (stopReason max_turn_requests). */
  agentTurnRequests: "ACP_MAX_TURN_REQUESTS",
  /** The agent refused to go on (stopReason refusal). */
  refusal: "ACP_REFUSAL",
  /** The agent's binary is not the pinned one: its sha256 differs from the pin's. */
  binaryMismatch: "ACP_BINARY_MISMATCH",
  /** The agent's binary cannot be read to be checked. */
  binaryUnreadable: "ACP_BINARY_UNREADABLE",
  /** No digest is pinned for the agent's binary on this platform, and none was given. */
  binaryUnpinned: "ACP_BINARY_UNPINNED",
  /** A key the recipe runs on (recipe.keys) is not in the host's environment: the agent was not started. */
  keyMissing: "ACP_KEY_MISSING",
  /** The run's model (recipe.model) is not one the agent lists for its key: no prompt was sent. */
  modelUnlisted: "ACP_MODEL_UNLISTED",
  /** The agent asked for another call of its own tools REASK_LIMIT times in a turn instead of one the person allowed. */
  reaskLimit: "ACP_REASK_LIMIT",
  /** The recipe's sign-in method (recipe.authMethod) is not one the agent's initialize lists: no session was opened. */
  authUnlisted: "ACP_AUTH_UNLISTED",
  /** The agent refused the recipe's sign-in method (ACP authenticate failed): no session was opened. */
  authFailed: "ACP_AUTH_FAILED",
  /** Under ownTools "refused", the agent ran something of its own: a call with effects it reported completed, or a
   *  process that is not our MCP bridge. The run ends, and so does the agent's process group. */
  ownToolRan: "ACP_OWN_TOOL_RAN",
  /** Under work "fresh", the session's directory is not this user's own, or others can write it: the agent was not
   *  started. */
  workNotPrivate: "ACP_WORK_NOT_PRIVATE",
  /** Under quirks.workMarker, the sealed work directory held more than its empty marker, or was no longer read-only or
   *  this user's, just before a session was opened or a prompt sent: the agent was not given it, and the run ends. */
  workChanged: "ACP_WORK_CHANGED",
} as const);

export interface AcpFacts {
  readonly id: string;
  readonly label: string;
  /** A message mid-turn waits for the turn's end: ACP has no steer. */
  readonly steer: false;
  /** An answer cut at the output limit (stopReason max_tokens) ends the turn. */
  readonly recoversCutAnswers: 0;
}

/** The facts of the ACP harness `id`. A call the agent started and the log ended is answered from it on a resume; one
 *  cut off before its end runs again only when it is replay-safe (resumeUnstartedCalls), so rerunsStarted is not false. */
export function acpFacts(id: string, label = id): AcpFacts {
  return Object.freeze({ id, label, steer: false, recoversCutAnswers: 0 } as const);
}
