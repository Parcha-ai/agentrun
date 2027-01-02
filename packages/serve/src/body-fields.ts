// The top-level fields each route's JSON body takes, by its operationId: the list its handler refuses every other field
// by (validate.ts unknownFields), so the handler and openapi.test.mjs read the same one. The test holds each to its
// request body's properties in the served document. A route with a closed JSON body whose handler checks it some other
// way is in UNTIED, with how.

/** The launch secrets a run's start and a message take beside their own fields (routes/run-launch-secrets.ts handedLaunchSecrets), taken
 *  off the body before its fields are checked. */
export const HANDED_SECRET_FIELDS = ["model_key", "keys", "mcp_auth", "onepassword_token"] as const;

/** A run's start (server.ts runBodyIssues). An inline run takes neither a pinned revision nor pane MCP grants. */
export const RUN_FIELDS = ["input", "host_scope", "turn_rates", "operator_system", "revision", "file_ids", "effort", "max_cost_usd", "host_cap", "limits", "quote_id", "learning", "archil_disk", "computer", "command_seconds", "files_from_run", "repo", "project_id", "workflow_first", "hold", "hold_minutes", "pane", "pane_name", "mcp_grants", "labels", "run_id", "tool_quotas", "tool_settings", "raises", "on_model_key_spent", "cap_pricing", "ceiling_usd", "media_program", "github", "egress", "subagents", "model_access", "one_file_system"] as const;

/** What an earlier version took on a start and a message: read over and never refused, for a host that still sends it or
 *  repeats a request that had it. */
export const PASSED_OVER = ["goal"] as const;

export function commandConflict(body: Record<string, unknown>) {
  if (body.command_seconds === undefined) return;
  const conflict = (message: string) => ({ field: "command_seconds", reason: "not_allowed", message });
  if (body.pane !== undefined) return conflict("command_seconds can't be used with pane.");
  if ((body.computer as { existing?: unknown } | null)?.existing !== undefined) return conflict("command_seconds can't be used with computer.existing.");
  if (body.model_access !== undefined) return conflict("command_seconds can't be used on a run whose model sign-in comes from its host.");
}

/** An agent's definition body (validate.ts definitionBodyIssues): POST /agents, and an inline run's agent. */
export const DEFINITION_BODY_FIELDS = ["definition", "skills", "note"] as const;

/** A message to a run, beside the launch secrets. */
export const MESSAGE_FIELDS = ["content", "answers", "file_ids", "said", "learn", "question_asked_at", "expect_mode", "follow_up_after", "resolve_only", "max_cost_usd", "after_message_id", "model_access", "revision", "effort", "max_turn_cost_usd"] as const;

/** The zone of the person who starts a run or writes to it: taken off the body before its fields are checked
 *  (person-day.ts takeZone). */
export const ZONE_FIELDS = ["time_zone"] as const;

/** An email account, saved or tested (email/account.ts accountOf). */
const EMAIL_FIELDS = ["preset", "address", "user", "password", "imap", "smtp"] as const;
/** A calendar's address, saved or tested (calendar/address.ts bodyAddress). */
const CALENDAR_FIELDS = ["url"] as const;
/** A trigger, created or updated (triggers.ts). */
const TRIGGER_FIELDS = ["name", "enabled", "source", "target", "catchup_window_s", "max_active_runs"] as const;
export const BOARD_EVENT_FIELDS = ["type", "id", "gap_ms", "peak"] as const;
const NONE = [] as const;

/** For closed request bodies with every field required. The handler checks the values separately. */
export const hasExactFields = (body: object, fields: readonly string[]): boolean =>
  Object.keys(body).length === fields.length && fields.every((key) => Object.hasOwn(body, key));
/** An SDK or CLI learning run's event batch (sdk/runs.ts events). */
const SDK_EVENTS_FIELDS = ["sequence", "events"] as const;

/** A media launch carries only the program, its input and the backend's ordinary run and spending fields. */
export const MEDIA_REQUIRED = ["run_id", "input", "media_program", "model_key", "max_cost_usd"] as const;

export const BODY_FIELDS = {
  createMediaRun: [...MEDIA_REQUIRED, "host_scope", "turn_rates", "labels", "limits", "ceiling_usd", "cap_pricing", "raises"],
  createAgent: DEFINITION_BODY_FIELDS,
  writeWorkspaceDiskFile: ["content"],
  importWorkspaceDiskFolder: ["from_disk", "from_region", "from_agent_id", "runs", "external", "to_agent_id", "part", "run_id", "move_id", "dry", "close", "cursor"],
  // A firing's run (trigger_firing) and the launch secrets are taken off the body before RUN_FIELDS check the rest.
  createRun: [...RUN_FIELDS, ...HANDED_SECRET_FIELDS, ...ZONE_FIELDS, "trigger_firing"],
  // An inline run refuses `revision` in words of its own: it runs its external version's revision.
  createInlineRun: ["external", ...DEFINITION_BODY_FIELDS, ...RUN_FIELDS.filter((field) => field !== "revision" && field !== "mcp_grants"), ...HANDED_SECRET_FIELDS, ...ZONE_FIELDS],
  // A host's message for a firing (trigger_firing), as createRun's run for one.
  sendMessage: [...MESSAGE_FIELDS, ...HANDED_SECRET_FIELDS, ...ZONE_FIELDS, "trigger_firing"],
  raiseRunCap: ["max_cost_usd", "host_cap", "limits", "ceiling_usd", "after_message_id", "max_turn_cost_usd"],
  createFile: ["path", "size_bytes", "content_type", "sha256"],
  setCurrent: ["revision"],
  gradeRun: ["correct", "expected", "source", "label"],
  answerApproval: ["decision", "note", "confirm_destructive"],
  validateWorkflow: ["workflow", "tools", "tool_settings", "approvals"],
  startLearnedWorkflowReplay: ["inputs"],
  handBackRunBrowser: ["outcome"],
  createOwnedPairing: ["account", "place"],
  readOwnedPairing: ["code"],
  pairOwnedComputer: ["code", "name", "hello", "owner"],
  createEmbeddedPairing: ["provider"],
  pairEmbeddedDevice: ["code", "name", "hello"],
  receiveEmbeddedEvent: [...BOARD_EVENT_FIELDS, "metric", "unit", "value", "observed_at"],
  receiveBoardEvent: BOARD_EVENT_FIELDS,
  takeOverRunComputer: NONE,
  handBackRunComputer: ["outcome"],
  createRunComputerViewer: NONE,
  startRun: NONE,
  callRunComputer: ["method", "params", "sealed_as"],
  releaseRunComputer: NONE,
  endKeptComputer: ["id"],
  extendKeptComputer: ["id", "until"],
  // A held computer's start (computers-held.ts startAsk) and its call (POST /runs/{run_id}/computer/call's handler).
  startHeldComputer: ["kind", "provider", "needs", "prefer", "region", "hold_minutes", "wait", "name", "limits"],
  callHeldComputer: ["method", "params", "sealed_as"],
  // A command in the background on a held computer (computer-exec.ts execParams).
  execHeldComputer: ["argv", "cwd", "env"],
  // A port of a held computer through its provider's tunnel (computer-ports.ts portOf).
  openHeldComputerPort: ["port"],
  putWorkspaceArchil: ["region", "s3Url", "image", "keys"],
  saveToolKey: ["values"],
  saveHarnessKey: ["value"],
  saveEmailAccount: EMAIL_FIELDS,
  testEmailAccount: EMAIL_FIELDS,
  saveCalendar: CALENDAR_FIELDS,
  testCalendar: CALENDAR_FIELDS,
  saveModelGateway: ["base_url", "api_key", "ids", "models"],
  testModelGateway: ["base_url", "api_key"],
  pullLocalModel: ["tag"],
  listComposioToolkits: ["api_key", "api_key_env"],
  saveComposioServer: ["api_key", "api_key_env", "toolkit", "tools", "user_id", "auth_config_id", "price_usd"],
  startMcpOAuth: ["url", "scopes", "client_id", "client_secret", "toolkit"],
  putMcpPrivateHosts: ["hosts"],
  putSecretGrants: ["grants"],
  connectGitHub: ["org", "contents"],
  scanForSuggestions: ["repo", "start", "run_id", "scan"],
  createSuggestedAgent: ["name"],
  createApiKey: ["name"],
  registerPushDevice: ["platform", "token"],
  saveWebhook: ["url"],
  saveSlack: ["url", "events"],
  createTrigger: TRIGGER_FIELDS,
  updateTrigger: TRIGGER_FIELDS,
  handPullRequestEvent: ["key", "pull_request", "event", "body"],
  handWakeEvent: ["key", "wake", "event", "at", "about"],
  releaseTriggerFiring: ["error", "reason"],
  // Stream's secret, given to a trigger whose sender makes it (server.ts setTriggerSecret).
  setTriggerSecret: ["secret"],
  importTemplate: ["source", "files", "dry_run", "trust_publisher"],
  // Refused whole, one input_invalid naming both fields, not unknownFields' issue per field.
  resolveSourceSync: ["revision", "snapshot"],
  // The JSON form of the file's text (learning-routes.ts textBody); a text body is the file itself.
  putLearningCorrections: ["text"],
  // An SDK run's start (sdk/runs.ts start): a CLI learning run's start takes its own fields, under its own route.
  startSdkRun: ["runtime", "platform", "input", "instructions", "model", "workflow_tools", "workflow_adapters", "started_at", "title", "labels"],
  // sdk/runs.ts events, both feeds.
  sdkRunEvents: SDK_EVENTS_FIELDS,
  cliLearningEvents: SDK_EVENTS_FIELDS,
  applyTemplate: ["parameters", "grants", "servers", "overrides", "agent_id", "revision", "sha", "default_sandbox", "dry_run"],
  // A fal job's price (fal-quote.ts falQuoteBody).
  quoteFalJob: ["endpoint", "input", "price"],
  // A backend's script and a call's answer (remote-script.ts).
  startScript: ["code", "language", "ms", "binding", "calls"],
  answerScript: ["n", "ok", "value", "message", "images"],
  createProject: ["name", "slug", "description"],
  createMission: ["goal", "title", "project_id", "agent_id", "effort", "max_cost_usd", "file_ids", "labels"],
} as const satisfies Record<string, readonly string[]>;

/** The routes with a closed JSON body whose handler takes its fields by no one list here, each with the reader its
 *  handler hands the body to. */
export const UNTIED: Readonly<Record<string, string>> = {
  createQuote: "Not served here: POST /quotes answers 501 unsupported_here (quotes) before it reads a body.",
  pairComputer: "Read by computer-attach.ts's pair (attach.pair).",
  finishChatGPTSignIn: "Reads redirect_url alone (plan.finishSignIn).",
  turnOnClaudeLogin: "Read by turnOnClaudeLogin (the Claude login's own check).",
  saveMcpServer: "Its fields depend on this server's settings: prices and toolkit where it prices MCP servers, source only with stand-ins (mcp-servers-store.ts save).",
  listComposioTools: "Read by composio-preset.ts's composioTools (head).",
  approveLearningFile: "Reads no body: the file and its agent are the path, and a body sent is not read.",
  restoreLearningFile: "Reads no body: the file and its agent are the path, and a body sent is not read.",
  discoverNative: "Read by discoverNative (native/schema.ts's binding).",
  connectNative: "Read by connectNative (native/schema.ts's binding).",
  enrollRemoteConnector: "The connector protocol: read by RemoteConnectors.enroll.",
  registerRemoteConnector: "The connector protocol: read by the remote connector broker.",
  importRemoteTarget: "The connector protocol: read by the remote connector broker (importTarget).",
  importRemoteHistory: "The connector protocol: read by the remote connector broker.",
  pollRemoteConnector: "The connector protocol: read by the remote connector broker (poll).",
  remoteCommandEvents: "The connector protocol: read by the remote connector broker.",
  completeRemoteCommand: "The connector protocol: read by the remote connector broker.",
  grantSourceSync: "The connector protocol's source sync: read by the remote connector broker.",
  publishSourceSync: "The connector protocol's source sync: read by the remote connector broker.",
  sourceSyncFailure: "The connector protocol's source sync: read by the remote connector broker.",
  setSourceSync: "A source agent's sync: read by sources.sync.setEnabled.",
  moveSourceAgent: "A source agent's sync: read by its move in the agent's write turn.",
  bindSourceTool: "A source agent's sync: read by bindSourceTool.",
  reviewSourceProject: "A source agent's sync: read by acknowledgeProjects.",
  completeSdkRun: "Its fields depend on the run: the seed and source-policy fields only on a CLI learning run's end (sdk/runs.ts complete).",
  previewMcpServer: "Two bodies: a saved server by `name` alone, or an address with `url` and `auth` (mcp-servers-store.ts preview).",
  updateDefinition: "Two bodies, told apart by `definition`: this server's `{definition, note}`, or the contract's definition itself (server.ts updateDefinition).",
  enrollCliLearning: "A CLI learning connection: read by its grant (localSources.grant).",
  startCliLearningRun: "A CLI learning run's start: read by the CLI learning run's own start.",
  completeCliLearningRun: "Its fields depend on the run's runtime (sdk/runs.ts complete).",
};
