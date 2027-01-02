// The slice of agentrun.v2/0 the console reads, by the names the console uses: each an alias over api.generated.ts,
// which scripts/generate-clients.mjs writes from the server's OpenAPI document, so a type here is what the server says it
// sends. Edit the server's document, then run node scripts/generate-clients.mjs; never a wire type here.

import type { components, operations } from "./api.generated";
import type { Definition } from "./agentForm";

type Answer<Id extends keyof operations> = operations[Id]["answer"];
type Body<Id extends keyof operations> = operations[Id]["body"];

/** `paused`: a workflow run paused by POST /v2/runs/{id}/pause; its calls in flight finish and no node starts. */
export type RunStatus = components["RunStatus"];
export type RunState = components["RunState"];

/** An error's body (`{error: ApiError}`), and a failed run's `error`. Its `code` is any string: the console also says
 *  its own failures (a request that never reached the server, `network`) in this shape. */
export type ApiError = Omit<components["ErrorBody"], "code"> & { code: components["ErrorBody"]["code"] | components["RunErrorCode"] | (string & {}) };

/** What the server's tool gate does with a tool's calls: allow runs it, ask waits for the owner's approval, deny refuses
 *  it (approvals/1). */
export type Permission = AgentTool["permission"];
/** One tool's setting, read by any settings key: a provider where the tool has a choice (web_search, web_fetch, browser),
 *  and a permission; on an MCP server's wildcard in the server's settings, `allow_reads` (its read-only tools run with no
 *  one asked); on web_search or web_fetch in an agent's own, `jev: "off"` (Jev off for both its web tools). */
export type ToolSetting = { provider?: NonNullable<Body<"putToolSettings">["web_search" | "web_fetch" | "browser"]>["provider"]; permission?: Permission; pin?: ToolPin; pin_broken?: true; allow_reads?: true; jev?: "off" };
/** A tool setting that can carry a pin (an MCP tool's): the server's read gives `pin_broken` for one that doesn't read. */
type PinnedSetting = Extract<NonNullable<Body<"putToolSettings">[string]>, { pin?: unknown }>;
/** A tool's pin: each argument fixed to one value, or one of a list (null: left out). A call outside it is refused. */
export type ToolPin = NonNullable<PinnedSetting["pin"]>;
/** Tool settings by settings key: the server's (PUT /v2/settings/tools, which replaces the whole map) and an agent's own
 *  (`definition.tool_settings`), over the server's. */
export type ToolSettings = Record<string, ToolSetting>;
/** The fal models to pick from (GET /v2/settings/fal/models), priced models alone: on the gateway the operator's list,
 *  each with its price of one job; on a server's own fal key, a page of fal's catalog (featured first). */
export type FalModelsPage = Answer<"listFalModels">;
export type FalModel = FalModelsPage["models"][number];
/** A listing's query: search text, one category, a later page. */
export type FalModelsQuery = { q?: string; category?: string; cursor?: string };
/** The private-network hosts an MCP server's authorization server may be on (none by default): GET and PUT
 *  /v2/settings/mcp-servers/oauth/private-hosts. Only the owner's password session writes it. */
export type McpPrivateHosts = Answer<"getMcpPrivateHosts">;
export type SecretGrants = Answer<"getSecretGrants">;
export type SecretGrant = SecretGrants["grants"][number];
/** A year of the work under the machine the server runs on (GET /v2/wrapped): numbers and names only. */
export type Wrapped = Answer<"getWrapped">;
/** GET /v2/agents/{id}'s `tools`: each tool the agent grants, with its permission and provider in force. */
export type AgentTool = NonNullable<components["Agent"]["tools"]>[number];
/** The computer an agent's runs are given (definition.computer): its kind and the provider that serves it, absent for
 *  none. The server keeps `place` as its v2 view and writes both from either; the console writes this one. */
export type Computer = NonNullable<components["DefinitionInput"]["computer"]>;

/** An agent's approvals (definition.approvals): "ask", the default, parks a call its tool gate says ask for the owner's
 *  answer; "never" runs it unattended (every tool it has granted; deny and pins still apply). */
export type Approvals = NonNullable<components["DefinitionInput"]["approvals"]>;
/** What Never ask grants, in the words every place that offers it says. */
export const NEVER_ASK_LINE = "Never ask: every tool this agent has runs without waiting for you. A tool set to deny, and a template's pins, still hold.";

/** One issue in a refusal or a warning, at its field (`parameters.repo`, `secrets.KEY`), with the server's `fix` when it
 *  names one. */
export type InputIssue = components["InputIssue"];

/** A template the server offers (GET /v2/templates): what it makes, and what it needs to make it. */
export type TemplateView = Answer<"listTemplates">["templates"][number];
/** Applying a template (POST /v2/templates/{name}/apply): its parameters, and the gate names of the tools the owner grants. */
export type TemplateApply = Body<"applyTemplate">;
/** What an apply made: the agent, its triggers, and its warnings. The console sends no dry_run, so never the plan answer. */
export type TemplateApplied = Exclude<Answer<"applyTemplate">, { plan: unknown }>;
/** A package read from GitHub or uploaded (POST /v2/templates/import): checked, and shown whole (its instructions, every skill file). */
export type TemplateImported = Answer<"importTemplate">;
/** The marketplace's list as the server read it (GET /v2/marketplace/templates, serve's marketplace/1): its state, and
 *  each template with the package here that it is. */
export type MarketplaceList = Answer<"listMarketplaceTemplates">;
export type MarketplaceTemplate = MarketplaceList["templates"][number];

/** `so_far_usd` and `unpriced` (serve's costsofar/1), present while `usd` is null, and beside `upper_bound` (its exact
 *  part and held count); `usd` is said first whenever it is known (format.ts chargeWords, soFar). */
export type Cost = components["Cost"];

export type Run = components["Run"];
/** Active and ended-needs-review projections over the same run identities. */
export type FactoryRunPage = components["RunList"];
export type FactoryRun = FactoryRunPage["runs"][number];
export type FactoryScope = NonNullable<FactoryRunPage["scope"]>;

/** A trigger of any kind (GET /v2/triggers/{id}): a schedule or a webhook. */
export type Trigger = Answer<"getTrigger">;
/** What fires a trigger (serve's trigger/1): a schedule's times, or a webhook's signed requests. */
export type TriggerSource = Trigger["source"];
/** What a firing does: start a run of `agent_id` with `input`, capped at `max_cost_usd`. */
export type TriggerTarget = Extract<Trigger["target"], { kind: "start_run" }>;
/** One firing: by the schedule or by hand (Run now), for `nominal_at`, and what came of it. */
export type Firing = NonNullable<Trigger["last_firing"]>;
/** An edit's body. */
export type TriggerInput = Body<"updateTrigger">;
/** A create's body (POST /v2/triggers). */
export type TriggerCreate = Body<"createTrigger">;
/** A create's answer: the trigger, and a webhook's `secret` that once, or `note` in its place on a retry under the same key. */
export type TriggerMade = Answer<"createTrigger">;
/** A webhook trigger's new signing secret (POST /v2/triggers/{id}/secret), shown that once. */
export type TriggerSecret = Answer<"rotateTriggerSecret">;
/** A stream trigger's given secret's metadata (PUT /v2/triggers/{id}/secret): the secret itself is never answered. */
export type TriggerSecretSet = Answer<"setTriggerSecret">;
/** An edit's answer: the trigger, and for a trigger from an app whose pause or resume Composio could not follow, what to
 *  do there by hand (`composio`). */
export type TriggerUpdated = Answer<"updateTrigger">;
/** A delete's answer: none (204), or, when Composio could not follow it, what to remove there by hand. */
export type TriggerDeleted = Answer<"deleteTrigger"> | undefined;
/** A saved Composio server's events (GET /v2/settings/mcp-servers/{name}/composio/events): each one's slug, name,
 *  description, config schema, and whether Composio polls for it. */
export type ComposioEvents = Answer<"listComposioEvents">;
export type ComposioEvent = ComposioEvents["events"][number];
/** A saved Composio server's triggers, each with its state at Composio, and where the project's subscription sends events. */
export type ComposioTriggers = Answer<"listComposioTriggers">;
/** A tool call set to ask, waiting for the owner's approval (approvals/1): POST /v2/runs/{id}/approvals/{id} answers it. */
export type PendingApproval = Extract<NonNullable<Run["pending"]>, { kind: "approval" }>;
/** A run paused at its spend cap: what is left of its cap cannot buy its next request's least, which was not sent. */
export type BudgetPending = Extract<NonNullable<Run["pending"]>, { kind: "budget" }>;

export type TimelineKind = components["TimelineKind"];
export type TimelineRow = components["TimelineRow"];
/** One node of a learned workflow's run, on its learned_workflow call's result row (learnednodes/1): its label, its kind,
 *  how it ended (`ok`, `failed`, `escalated`) and how long it took. Never why it failed. */
export type LearnedNode = NonNullable<TimelineRow["learned_nodes"]>[number];
/** GET /v2/runs/{id}/learning: a run's learning, null for a run that does not learn. */
export type RunLearningRead = Answer<"getRunLearning">;
/** GET /v2/agents/{id}/learning/cost's answer: the agent's runs in the order they started, what each cost and what
 *  learning added for it, the path it took, and what the series shows (the takeover, the levels before and after it). */
export type LearningCost = Answer<"getLearningCost">;
/** The owner's bill over the series (its `bill`): booked $ only, run after run, against the agent for all of it, with
 *  where it breaks even and each learned revision's check spend as its served runs carry it. */
export type Bill = LearningCost["bill"];
export type BillPoint = Bill["points"][number];
/** GET /v2/agents/{id}/learning/audits: the audit ledger's rows, oldest first. */
export type LearningAudits = Answer<"listLearningAudits">;
export type AuditRow = LearningAudits["audits"][number];
/** One run of that series. `path`: `workflow` a learned workflow finished it alone, `handed_back` one ran and the agent
 *  went on, `agent` none ran, `replay` a replay run deciding whether a learned workflow's new revision serves. */
export type CostRun = LearningCost["runs"][number];
export type RunPath = CostRun["path"];
/** GET /v2/agents/{id}/learning/workflows/{name}/revisions' answer: the commits on main that changed a learned workflow's
 *  workflow.json, oldest first, each with the text it had then. */
export type WorkflowRevisions = Answer<"listLearnedWorkflowRevisions">;
export type WorkflowRevision = WorkflowRevisions["revisions"][number];
/** POST .../revisions/{digest}/replays' answer (a replay started), and GET .../replays/{replay_id}'s (it as it stands). */
export type ReplayStarted = Answer<"startLearnedWorkflowReplay">;
export type ReplayRead = Answer<"getLearnedWorkflowReplay">;
/** GET /v2/agents/{id}/learning/promotions: each learned workflow revision's promotion records, oldest first. */
export type Promotions = Answer<"listLearningPromotions">;
export type Promotion = Promotions["promotions"][number];
/** What a learned workflow serves: its champion's digest (null: none, the agent takes its runs) and a newer revision replaying. */
export type Serving = Promotions["serving"][number];
/** GET /v2/agents/{id}/learning/loop: the agent's compile turns (newest first). */
export type LearningLoop = Answer<"getLearningLoop">;
export type LoopCompile = LearningLoop["compiles"][number];
/** What the run's job did with the learned workflows it was offered (`used`): each one it called, how many times and how
 *  many of those failed. */
export type LearnedUse = NonNullable<RunLearningRead>["used"];
export type TimelinePage = components["TimelinePage"];
/** GET /v2/runs/{id}/trace's answer: each model request and tool call of a run as a span (the Dev tools tab). */
export type RunTrace = Answer<"getRunTrace">;
export type TraceSpan = RunTrace["spans"][number];
/** GET /v2/runs/{id}/usage's answer: the run's cost line by line, from the server's booking (a line for each model, each
 *  vendor that charged for a tool, each browser provider), or none and why (`reason`). */
export type RunUsage = Answer<"getRunUsage">;
export type UsageLine = NonNullable<RunUsage["lines"]>[number];

export type RunFile = components["RunFile"];
export type RunFiles = components["RunFileList"];
/** GET /v2/runs/{id}/computer, every kind with a screen (owner session only, no-store): `off`, the run has no screen here
 *  (`why`); `none`, it has one (`kind`) with no session up (yet, or any more); `live`, a session is open, watched through
 *  `viewer`, a same-origin path whose token is in its fragment (never sent to a server). `hold`: who drives now. */
export type RunComputer = Answer<"getRunComputer">;
/** Who drives the run's computer: the agent; `pending`, the owner's take waits for the agent's step in flight; the person. */
export type ComputerHold = RunComputer["hold"];
/** POST /v2/runs/{id}/computer/take-over's and …/hand-back's answer: who drives now, and an ask's outcome. */
export type ComputerHoldAnswer = Answer<"handBackRunComputer">;
/** A hand-back's answer to the agent's ask: done or cancelled. */
export type HandBackOutcome = NonNullable<Body<"handBackRunComputer">["outcome"]>;
/** The agent's ask for the person at its computer: kind "browser" (its browser) or "computer" (a desktop or phone).
 *  POST …/computer/hand-back answers either. */
export type ComputerAsk = Extract<NonNullable<Run["pending"]>, { kind: "browser" | "computer" }>;
/** The run read's computer: its agent's computer setting (any kind, a sandbox too), its provider and where it stands. */
export type RunMachine = NonNullable<Run["computer"]>;

/** Tool keys (GET /v2/settings/tool-keys, a serve extension). The server never sends a value. */
/** A secret as every read says it (SecretMeta): its "<plane>:<id>" name, set or not, where from, and its own last change. */
export type SecretMeta = components["SecretMeta"];
/** GET /v2/auth/session's answer, on a server with accounts or without (`accounts`): whether this session may write a
 *  secret, and why not. */
export type SessionSecrets = Answer<"getAuthSession">;
type ServedToolKeys = Answer<"listToolKeys">;
/** A key with its secrets (`secrets`, "tool:<KEY>"/"model:<KEY>"); `fields` as served, for the paste form. */
export type ToolKey = ServedToolKeys["keys"][number];
export type ToolKeys = ServedToolKeys;
/** Settings → Harness keys: each plan-billed recipe's harness, its keys as SecretMeta ("harness:<id>:<KEY>"), never a value. */
export type HarnessKeys = Answer<"listHarnessKeys">;
export type HarnessKeysEntry = HarnessKeys["harnesses"][number];
export type ToolKeyField = ToolKey["fields"][number];

/** A saved key's check with its provider. Null, or absent from a server that does not check, says nothing. */
export type ToolKeyCheck = NonNullable<ToolKey["check"]>;
/** Saved values that do not open on this server, and why. `fields` is empty when the whole file does not read. */
export type ToolKeysReenter = NonNullable<ToolKeys["reenter"]>;
/** `capabilities.features.tool_keys`. */
export type ToolKeysFeature = NonNullable<components["Features"]["tool_keys"]>;

/** Claude Code's login on this machine (GET /v2/settings/claude-login, a serve extension): on or off, and what the CLI
 *  says of its login, never a token. */
export type ClaudeLoginView = Answer<"getClaudeLogin">;
/** A free local model (GET /v2/settings/local-model, a serve extension): this machine, its Ollama, the model recommended
 *  for them and the pull here with its progress. */
export type LocalModel = Answer<"getLocalModel">;
/** POST /v2/settings/claude-login/sign-out's answer: `confirmed`, whether all of the login is gone (false where the CLI
 *  didn't confirm its own sign-out, a removal failed, or, with the CLI confirmed, an older Keychain item of the login
 *  under the account "unknown" may remain on macOS), its words saying what may remain when it isn't, and the login's
 *  view after it (off). */
export type ClaudeLoginSignOut = Answer<"signOutClaudeLogin">;
/** The model gateway in force (GET /v2/settings/model-gateway, a serve extension): the environment's, the one saved in the
 *  console, or none; its address, id style and models, and its key as a SecretMeta, never a value. */
export type ModelGateway = Answer<"getModelGateway">;
/** PUT /v2/settings/model-gateway's body: the address, the key (null removes it; left out, kept), the id style, the models. */
export type ModelGatewayBody = Body<"saveModelGateway">;
/** POST /v2/settings/model-gateway/test's answer: the model ids the gateway lists, or why not. */
export type ModelGatewayTest = Answer<"testModelGateway">;
/** This server's ChatGPT sign-in (GET /v2/settings/chatgpt, a serve extension): its state, who and which plan, never a
 *  token. */
export type ChatGPTView = Answer<"getChatGPTSignIn">;
/** POST /v2/settings/chatgpt/sign-in's answer: OpenAI's page to open, and until when the sign-in waits. */
export type ChatGPTStart = Answer<"startChatGPTSignIn">;
/** DELETE /v2/settings/chatgpt's answer: whether OpenAI confirmed the revocation, and with `revoked` false, what to do. */
export type ChatGPTSignOut = Answer<"signOutChatGPT">;

/** The API keys made for this server's apps (GET /v2/settings/api-keys, a serve extension). Never a key. */
export type ApiKeys = Answer<"listApiKeys">;
export type ApiKey = ApiKeys["keys"][number];
/** A create's answer (POST /v2/settings/api-keys): the key, with its value as `api_key`, shown this once. */
export type ApiKeyMade = Answer<"createApiKey">;

/** The webhook (GET /v2/settings/webhook, a serve extension). Never the secret. */
export type Webhook = Answer<"getWebhook">;
/** A PUT's answer: the webhook, and its secret the first time (201), shown this once. */
export type WebhookSaved = Answer<"saveWebhook"> & { signing_secret?: string };
/** A rotation's answer (POST /v2/settings/webhook/secret): the webhook, and its new secret, shown this once. */
export type WebhookRotated = Answer<"rotateWebhookSecret">;
/** One try of a message (GET .../deliveries, newest first). */
export type WebhookAttempt = Answer<"listWebhookDeliveries">["attempts"][number];
/** `capabilities.features.webhooks`. */
export type WebhooksFeature = NonNullable<components["Features"]["webhooks"]>;

/** Slack (GET /v2/settings/slack, a serve extension): its URL's last four characters, never the URL, and its events. */
export type Slack = Answer<"getSlack">;
/** A PUT's body: the URL (a secret write, the owner's session alone), the events, or both. */
export type SlackBody = Body<"saveSlack">;
/** One try of a Slack message (GET .../deliveries, newest first). */
export type SlackAttempt = Answer<"listSlackDeliveries">["attempts"][number];
/** `capabilities.features.slack`. */
export type SlackFeature = NonNullable<components["Features"]["slack"]>;

/** The server's email account (GET /v2/settings/email): its address, servers and who signs in, never its password. */
export type EmailAccount = Answer<"getEmailAccount">;
/** A PUT's body: a preset (gmail, fastmail, icloud) or other with its own servers, the address and the password. */
export type EmailAccountBody = Body<"saveEmailAccount">;
/** A test's body: an account as typed, or none for the saved one; a password left out is the saved one. */
export type EmailTestBody = Body<"testEmailAccount">;
/** A test's answer: what IMAP and SMTP each said. Nothing is sent or saved. */
export type EmailTest = Answer<"testEmailAccount">;

/** GET /v2/integrations/github's answer, always a 200: `{connected: false}` with no App, else the App. */
export type GitHubStatus = Answer<"getGitHubConnection">;
/** This server's GitHub App, connected (`connected: true`): never a secret. */
export type GitHubConnection = Extract<GitHubStatus, { connected: true }>;
/** POST /v2/integrations/github/connect's answer: where the browser posts the App's manifest (`action` carries ?state=). */
export type GitHubConnectStart = Answer<"connectGitHub">;
/** DELETE /v2/integrations/github's answer: how many GitHub triggers went off, and what to delete on GitHub. */
export type GitHubDisconnected = Answer<"disconnectGitHub">;

/** GET /v2/integrations/github/repositories: the repositories the App's installations cover. */
export type GitHubRepositories = Answer<"listGitHubRepositories">;
export type GitHubRepository = GitHubRepositories["repositories"][number];
/** GET /v2/suggestions: GitHub's state, each scanned repository (its newest scan) and the suggested agents. */
export type SuggestionsList = Answer<"listSuggestions">;
export type ScannedRepository = SuggestionsList["repositories"][number];
/** One suggested agent, as the list shows it (no instructions). */
export type Suggestion = SuggestionsList["suggestions"][number];
/** GET /v2/suggestions/{id}: the suggestion whole, the files a create adds, and whether GitHub lets it now. */
export type SuggestionDetail = Answer<"getSuggestion">;
/** Whether this server's GitHub App can open the pull request, and what to fix where it can't. */
export type SuggestionReadiness = SuggestionDetail["github"];
/** POST /v2/suggestions/{id}/create's answer: the suggestion with its agent, branch and pull request. */
export type SuggestionCreated = Answer<"createSuggestedAgent">;
/** POST /v2/suggestions/scans's answer to a scan sent with `repo` alone, as the console sends it: the scan's run. A host's
 *  reservation and its release answer without one. */
export type ScanStarted = Extract<Answer<"scanForSuggestions">, { run_id: string }>;

/** PATCH /v2/runs/{id} {max_cost_usd}'s answer: the cap now. */
export type RaiseAnswer = Answer<"raiseRunCap">;
/** PUT /v2/runs/{id}/grade: right or wrong, the reviewer's words (`label`), and the fields a right answer holds
 *  (`expected`). Its answer says the feedback round the run opened again on (`feedback`), if any. */
export type GradeBody = Body<"gradeRun">;
export type GradeAnswer = Answer<"gradeRun">;
/** A run's grade as GET /v2/runs/{id}/learning reads it back (`graded`): the newest, as the PUT answered it without
 *  `expected`, with the round it opened (`feedback`) and how that round stands (`feedback_status`: running, ended, or
 *  not run when its run ended before it took the grade's words). */
export type RunGraded = NonNullable<NonNullable<RunLearningRead>["graded"]>;

/** A recorded response (src/fixtures): what the server answered, exactly. The console's own, not a wire type. */
export type Recorded<T> = { request: { method: string; path: string }; status: number; headers?: Record<string, string>; body: T };

// Computers (Settings → Computers) and Archil (Settings → Workspace).
/** GET /v2/computers: each kind, whether this server offers it, and its providers. */
export type Computers = Answer<"listComputers">;
/** GET /v2/computers/running: each run still going whose agent has a computer, as GET /v2/runs/{run_id} answers it, so
 *  each carries its `computer`. */
export type RunningRun = Run & { computer: RunMachine };
export type RunningComputers = Answer<"listRunningComputers"> & { runs: RunningRun[] };
export type ComputerKindView = Computers["kinds"][number];
/** A person's own computer paired with this server: its name, what it paired as, its driver's build, whether it is
 *  attached now, and the run that holds it. */
export type PairedComputer = Computers["paired"][number];
/** POST /v2/computers/pairings' answer: a code good once, until it expires. */
export type Pairing = Answer<"createPairing">;
/** A provider of computers: its secrets ("computer:<provider>:<KEY>", set or not, where from and when, never a value),
 *  the full names of those it requires, whether it is metered, and whether a run could have it now. */
export type ComputerProvider = Answer<"saveComputerKeys">;
export type ComputerSecret = ComputerProvider["secrets"][number];
/** PUT /v2/computers/{provider}/keys's body: declared names only; null removes one. */
export type ComputerKeysBody = Body<"saveComputerKeys">;
/** POST /v2/computers/{provider}/test's answer. */
export type ComputerTest = Answer<"testComputer">;
/** GET /v2/computers/{provider}/choices: each picked key (the provider's `picked`), its choices read from the vendor, or
 *  why there are none. */
export type ComputerChoices = Answer<"listComputerChoices">;
export type ComputerKeyChoices = ComputerChoices["choices"][number];
/** GET /v2/workspace/archil: Archil (Mode 2) on or off, its disk settings, and its secret ("workspace:archil"), never a
 *  value. */
export type Archil = Answer<"getWorkspaceArchil">;
/** PUT /v2/workspace/archil's body. */
export type ArchilBody = Body<"putWorkspaceArchil">;
/** EXPERIMENTAL: the workspace's own disk (GET /v2/workspace/disk), and the answer of making or laying it out (POST). */
export type WorkspaceDisk = Answer<"getWorkspaceDisk">;
export type WorkspaceDiskMade = Answer<"ensureWorkspaceDisk">;
/** GET /v2/workspace/disk/files: the disk's files under a folder. */
export type WorkspaceDiskFiles = Answer<"listWorkspaceDiskFiles">;
/** A file written on it, as its list shows it. */
export type WorkspaceDiskFile = Answer<"writeWorkspaceDiskFile">;
/** POST /v2/workspace/archil/test's answer. */
export type ArchilTest = Answer<"testWorkspaceArchil">;
/** One of an agent's saved browser sign-ins, as GET /v2/agents/{id} shows it: never its pointer. `held` while a run holds
 *  its save lease (`held_by`); `unreadable`, its pointer doesn't open under this server's seal key, so runs start signed
 *  out until it is forgotten. */
export type SignIn = components["SignIn"];
/** DELETE /v2/agents/{id}/sign-ins/{key}'s answer: what each vendor did with its object. */
export type SignInForgotten = Answer<"forgetSignIn">;
/** GET /v2/agents/{id}'s answer as served. */
export type ServedAgent = Answer<"getAgent">;
/** An agent as the server sends it: GET /v2/agents/{id} (which alone carries `tools` and `run_blockers`), a list's, and
 *  a create's or an edit's answer (which alone carry `warnings`). Narrowed where the console reads it narrower:
 *  `kind` and `revision` are non-null, since every agent a route returns has its first revision (POST /agents and a first
 *  run of POST /runs make it in one transaction; null is the document's for a row before that); `definition` is the
 *  console's Definition, which an edit sends back whole, since the generated one (`unknown & DefinitionInput`) loses the
 *  document's required version, skills and tools. */
export type Agent = components["Agent"] & { kind: NonNullable<components["Agent"]["kind"]>; revision: string; definition: Definition };

/** GET /v2/capabilities' answer: what this server runs (its harnesses, tools, places and models), what it offers
 *  (features) and its limits. `models.ready`: whether an agent that names no model runs here; when not, `needs` says
 *  what would make it: a model provider's key, or another default model. */
export type Capabilities = components["Capabilities"];
/** One harness as capabilities list it: its id (a built-in one, or one the server's harness modules add), its label and
 *  what it promises, whether it runs here and why not. */
export type HarnessOfferView = Capabilities["harnesses"][number];

/** Persistent local named projects under `<data>/projects/<slug>/` (projects/1). */
export type Project = components["Project"];
export type ProjectCreate = components["ProjectCreate"];
export type ProjectList = components["ProjectList"];
export type ProjectFileList = components["ProjectFileList"];

/** Missions over native team + wake lead runs (missions/1). */
export type MissionMeta = components["MissionMeta"];
export type MissionCreate = components["MissionCreate"];
export type MissionSummary = components["MissionSummary"];
export type MissionDetail = components["MissionDetail"];
export type MissionList = components["MissionList"];
export type MissionStopResult = components["MissionStopResult"];
