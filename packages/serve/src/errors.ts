// The /v2 error envelope: `{error: {code, message, retryable, ...}}`, with a code from the contract's closed list and
// that code's one HTTP status.

/** Each code of the closed list, with its one HTTP status. */
export const ERROR_STATUS = {
  bad_request: 400,
  invalid_file_path: 400,
  unauthenticated: 401,
  insufficient_credits: 402,
  spend_cap_reached: 402,
  forbidden: 403,
  system_file_forbidden: 403,
  not_found: 404,
  method_not_allowed: 405,
  agent_exists: 409,
  name_taken: 409,
  // A trigger made on, turned on, or aimed while on, for an archived agent (triggers.ts).
  agent_archived: 409,
  agent_not_runnable: 409,
  home_busy: 409,
  idempotency_mismatch: 409,
  idempotency_in_progress: 409,
  not_continuable: 409,
  quote_invalid: 409,
  // A raise of a run whose cap a message lowered, which does not name the message that opened its newest turn.
  raise_superseded: 409,
  precondition_failed: 412,
  payload_too_large: 413,
  request_timeout: 408,
  unsupported_media_type: 415,
  range_not_satisfiable: 416,
  input_invalid: 422,
  home_check_failed: 422,
  rate_limited: 429,
  internal: 500,
  unsupported_here: 501,
  unavailable: 503,
  // This server's own, beside the contract's list (openapi.ts marks them): a tool key or the Archil settings its launcher
  // sets, a send to a webhook a 410 turned off, a write to a learning note that names no version it read, a remote MCP
  // server that asks for a credential, does not speak MCP, or fails, a message to a run paused at its cap, which takes
  // one once its cap is raised, a saved sign-in forgotten while a run holds its save lease (sign-ins-store.ts), and an
  // answer to a browser hand-over that already has a different one (browser-person.ts).
  key_set_by_server: 409,
  budget_reached: 409,
  webhook_off: 409,
  slack_off: 409,
  // A hook request signed by its trigger's own secret while that trigger is off (push-handler.ts).
  trigger_off: 409,
  precondition_required: 428,
  auth_required: 422,
  not_mcp: 422,
  upstream_failed: 424,
  wrong_origin: 409,
  sign_in_held: 409,
  handoff_answered: 409,
  computer_not_live: 409,
  scope_taken: 409,
  // Connect GitHub (github-connection.ts): a github trigger on a server with no GitHub App, a second App, a Connect that
  // GitHub could not call back (no public address), and GitHub that
  // did not answer (a 429, a 5xx, or nothing) while a github_app MCP server's listing token was minted: tried again.
  github_not_connected: 409,
  github_already_connected: 409,
  github_no_public_url: 409,
  github_wrong_origin: 409,
  github_failed: 502,
  // Suggested agents (suggestions.ts): a repository the GitHub App is not installed on, an installation that lacks the
  // permissions a pull request needs (contents and pull requests, write), a file the pull request would add that the
  // repository already has, and a suggestion already decided (created, or discarded and not restored).
  github_not_installed: 409,
  github_permission_missing: 409,
  github_file_exists: 409,
  suggestion_decided: 409,
  // Composio triggers (composio-triggers.ts): one made with no public address Composio could send to, one whose project's
  // webhook subscription is at another address (moved here only when asked), one whose server's Composio user has no
  // connected account (answered with the link to connect it) or several (naming them: never one picked), and a Composio
// server or subscription a trigger still uses.
  composio_no_public_url: 409,
  composio_subscription_elsewhere: 409,
  composio_not_connected: 409,
  composio_account_ambiguous: 409,
  composio_in_use: 409,
  // A run of an agent given inline (POST /runs) under a version of its source already run here with another definition: a
  // version's definition never changes here, so the source publishes a new version.
  external_body_conflict: 409,
  // A replay its owner asked of a learned workflow's revision that cannot start now (runner/promotion.ts askReplay): one
  // replays already, another revision of it replays, it is promoted, or no graded input fits it.
  replay_conflict: 409,
  // DELETE /agents/{id} (agent-delete.ts): another system's agent whose runs did not end by the delete's wait (or one only
  // its application ends, an SDK run's); an agent whose learning refused its delete while learning work was in flight.
  // Both leave the agent refusing runs, and a DELETE sent again finishes it. An agent made here that is not archived:
  // archive it first, then purge it.
  runs_in_flight: 409,
  learning_busy: 409,
  agent_not_archived: 409,
  // The same DELETE, or a run's, without `copies=delete`, where an import copied a run's folder to another disk
  // (workspace/run-copies.ts): that copy would go with the run. Nothing is deleted.
  run_has_copies: 409,
  // DELETE /runs/{id} and /agents/{id} (agent-delete.ts purgeRun): a run, or a run made from it, that is live (not final,
  // or held by a runner). Nothing is purged.
  kept_computer_changed: 409,
  run_not_final: 409,
  // PUT /runs/{id}/grade on a run that reads ended while it still learns from that end (its look-back: a fresh run's
  // end-of-run step, or a grade's round): graded once that ends. The same grade sent then is taken.
  run_learning: 409,
  // GET /agents/{id}/package (agent-package.ts) of an agent whose source is elsewhere (a native, CLI learning, SDK or
  // another system's agent), a workflow, or one with no revision: there is no package of it to write.
  not_exportable: 409,
  // GET /runs/{id}/export (run-export.ts) of a run whose bundle is over its 8 MiB cap: it is never cut short.
  export_too_large: 413,
  // A run or an agent that was purged (DELETE /runs/{id}, /agents/{id}): every route of it reads its tombstone in the
  // error's details, and its DELETE answers 204 again.
  purged: 410,
  // A run start, or a message that would start a turn, with no model_key where the server holds no key for the run's
  // model (run-model-key.ts): nothing to spend, so refused before any model call.
  model_key_required: 422,
  // POST /agents/{agent_id}/runs with `learning: { settings? }` but no model_key or no max_cost_usd of its own: all of a
  // run's learning work spends its own key, bounded by its own cap and learning's runaway bound past it
  // (learning-work.ts learningCeilingOf), so nothing starts and nothing is stored.
  learning_needs_cap: 400,
  // POST /agents/{agent_id}/runs with `learning: { settings? }` on a server whose learning is off (`--learning off`): the
  // run could learn nothing here, so it is refused in words, never started given nothing; nothing is stored.
  learning_off: 400,
  // A run start while every runner here refused to claim any run (runner/presence.ts): its run isolation refused
  // (run-child-host.ts runIsolationOf), in the runner's words and their fix. Not retryable: it stays so until the runner
  // is started again as the words say.
  runner_refused: 503,
  // POST /settings/api-keys (api-keys.ts) while the server keeps as many API keys as it takes: one is revoked first.
  api_keys_full: 409,
  /** PUT /push/devices/{device_id}: the server keeps as many push devices as it takes. */
  push_devices_full: 409,
  // POST /settings/local-model/pull while a pull is under way here (local-model.ts): one at a time.
  local_model_pulling: 409,
  // A run create whose `run_id` names a run already made (runs-over-store.ts runExists), under another Idempotency-Key or
  // none: the twin of agent_exists for a caller's run id. Nothing is made.
  run_exists: 409,
  // A harness this server does not offer (harness-allow.ts: AGENTRUN_SERVE_HARNESSES, else the ones off on a server that
  // serves others), named by a create, a save, a template's apply or plan, a revision made current, or a start, a message
  // or a firing of a run on it: nothing is made or queued. Not retryable. A run whose runner refused its claim for it fails
  // with the same code.
  harness_not_allowed: 409,
  // A held computer (computers-held.ts): no provider here gives what a start asks, or none it tried came up
  // (details.skipped, details.tried); a start's attempt whose end was not seen, so no other provider was tried
  // (details.id, details.tried); a release whose hold never read released. 409, not 503: a client's retry of the same
  // start would walk the same providers again.
  computer_unavailable: 409,
  computer_cleanup_unconfirmed: 409,
  computer_not_released: 409,
  // A named volume's delete (computers-held.ts) while a computer not ended mounts it (details.ids).
  volume_in_use: 409,
  // A named volume being deleted, named by a start; or a delete of one while a start naming it is on its way or another
  // delete of it is (computers-held.ts): nothing made or deleted; retryable.
  volume_busy: 409,
  // A push (computers-push.ts) the held computer refused to unpack, in its words (details.code, the protocol's): what was
  // unpacked before it stays.
  push_refused: 409,
  // A push into a folder of a computer while another push into it is in flight (computers-push.ts): nothing sent; retryable.
  push_busy: 409,
  // A backend's script (remote-script.ts): refused where scripts are not jailed (AGENTRUN_SCRIPT_JAIL is not required),
  // nothing run; refused past the scripts this server or a workspace runs at once (retryable); an answer to a call its
  // script has not made or that was answered, nothing changed.
  script_jail_off: 503,
  too_many_scripts: 429,
  script_call_unasked: 409,
  // EXPERIMENTAL: a pane start (POST /agents/{agent_id}/runs with `pane`) while the agent has as many live panes as the
  // server allows (pane-names.ts AGENTRUN_PANES_PER_AGENT), none of the name it asked: nothing is made. details.panes names
  // each live pane, which a start with its pane_name joins.
  pane_limit: 409,
  // A person's message the launch hook's host refused (message-check.ts, AGENTRUN_MESSAGE_CHECK=1): nothing was written,
  // in the host's words (details.category, its name for why, when it gave one).
  message_refused: 403,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

const RETRYABLE = new Set<ErrorCode>(["home_busy", "idempotency_in_progress", "rate_limited", "internal", "unavailable", "github_failed", "runs_in_flight", "learning_busy", "run_learning", "push_busy", "volume_busy", "too_many_scripts"]);

/** A field that is missing or wrong. `example`: a value the field accepts, read from the request body's schema (explain.ts). */
export type InputIssue = { field: string; reason: string; message: string; expected?: string; fix?: string; code?: string; example?: unknown };

/** What a refusal carries beside its code and message. */
export type ErrorExtra = {
  capability?: string;
  fields?: InputIssue[];
  next_action?: Record<string, unknown>;
  details?: Record<string, unknown>;
  retry_after_ms?: number;
  /** This refusal's own `retryable`, where it differs from its code's (one `agent_not_runnable` that passes once a pane
   *  has ended, while the code's others stay). */
  retryable?: boolean;
  /** A learning note the structural checks refuse: each problem, printable. */
  problems?: readonly unknown[];
};

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly extra: ErrorExtra;
  readonly headers: Record<string, string>;
  constructor(code: ErrorCode, message: string, extra: ErrorExtra = {}, headers: Record<string, string> = {}) {
    super(message);
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.extra = extra;
    this.headers = headers;
  }

  body(requestId: string): { error: Record<string, unknown> } {
    return { error: { code: this.code, message: this.message, retryable: RETRYABLE.has(this.code), request_id: requestId, ...this.extra } };
  }
}

/** A feature this server does not offer: 501 naming its dotted path under `features`. */
export const unsupported = (capability: string, message: string) => new ApiError("unsupported_here", message, { capability });

/** `text` as one sentence: it ends in one full stop, whatever it ended in (a box's reason ends in none). */
export const sentence = (text: string): string => `${text.trimEnd().replace(/[.?!;:,]+$/, "")}.`;

/** `422 input_invalid` with each field that is missing or wrong. */
export const invalid = (fields: InputIssue[], message = fields[0]?.message ?? "the request is not valid") => new ApiError("input_invalid", message, { fields });
