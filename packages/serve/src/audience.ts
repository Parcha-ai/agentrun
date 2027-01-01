// Who each operation of the served document is for: its x-agentrun-audience, stamped by openapiDocument on every
// operation (openapi.test.mjs checks that each has one, and scripts/generate-clients.mjs refuses a document with an
// operation it cannot place).
//   customer  an API user's key or the owner's token, from code: runs, agents, files, triggers and the rest of the API
//   owner     the owner running this server: its settings, keys, connections and the console's own reads
//   machine   another program's protocol: the source connector, the SDK's and CLI learning's run reports, computers'
//             drivers, webhooks a sender signs, OAuth and GitHub returns, the health and liveness probes
//   operator  whoever runs a hosted deployment: its backend's own calls with the server's token (a fal job's price)
// The clients and the CLI are generated for customer and owner operations, and for the machine operations they had
// before the audiences were stamped (scripts/clients/resources.json machineKept), until a breaking release drops them.

export const AUDIENCES = ["customer", "owner", "machine", "operator"] as const;
export type Audience = (typeof AUDIENCES)[number];

const CUSTOMER = [
  "applyTemplate", "archiveAgent", "archiveRun", "bindSourceTool", "callMcp", "callRunComputer", "cancelRun",
  "connectNative", "createAgent", "createFile", "createInlineRun", "createQuote", "createRun",
  "createRunComputerViewer", "createSuggestedAgent", "createTrigger", "deleteAgent", "deleteAgentArchil",
  "deleteAgentLearning", "deleteFile", "deleteHomeFile", "deleteRun", "deleteTemplate", "deleteTrigger", "deleteWorkspaceDisk", "deleteWorkspaceDiskFile",
  "discardSuggestion", "disconnectNative", "discoverNative", "ensureWorkspaceDisk", "fireTrigger", "forgetSignIn", "getAgent",
  "getAgentArchil", "getAgentLearning", "getCaller", "getCapabilities", "getCapacity", "getFile",
  "getLearnedWorkflowReplay", "getLearningCorrections", "getLearningCost", "getLearningLoop", "getNative",
  "getObservations", "getOpenapi", "getRevisionSkills", "listKeptComputers", "endKeptComputer", "getRun", "getRunExport", "getRunGraph", "getRunLearning",
  "getRunLearningDiff", "getRunChanges", "getRunTrace", "getRunUsage", "listRollouts", "listRunRollouts", "getSdkRun", "getSourceSync", "getStats", "getSuggestion",
  "getTemplate", "getTemplateSample", "getTimeline", "getTrigger", "getTriggerConversation", "getTriggerFiring", "getUsage", "getWorkspaceDisk", "getWrapped",
  "gradeRun", "handBackRunComputer",
  "importTemplate", "listAgents", "listAllRuns", "listFiles", "listHomeFiles", "listLearnedWorkflowRevisions",
  "listAgentPanes", "listLearningAudits", "listLearningLog", "listLearningPromotions", "listMarketplaceTemplates", "listRevisions",
  "listRunFiles", "listRunRecordings", "listRuns", "listSuggestions", "listTemplates", "listTriggerFirings", "listTriggers", "listWorkspaceDiskFiles",
  "moveSourceAgent", "pauseRun", "putLearningCorrections", "raiseRunCap", "readHomeFile", "readLearningFile",
  "readRunFile", "readWorkspaceDiskFile", "registerPushDevice", "unregisterPushDevice", "releaseRunComputer", "releaseTriggerFiring", "resolveSourceSync", "restoreSuggestion", "resumeRun",
  "retireLearningFile", "reviewSourceProject", "revokeCaller", "rotateTriggerSecret", "scanForSuggestions", "sendMessage",
  "setCurrent", "setSourceSync", "setTriggerSecret", "startRun", "startSdkRun", "stopRun", "takeOverRunComputer",
  "unarchiveAgent", "unarchiveRun", "updateDefinition", "updateTrigger", "uploadFile", "validateWorkflow",
  "verifyNative", "writeHomeFile", "writeWorkspaceDiskFile",
  // The held computers (computers-held.ts): a computer for an API user's code or coding agent.
  "callHeldComputer", "deleteComputerVolume", "execHeldComputer", "getHeldComputer", "getHeldComputerExec",
  "listComputerProviders", "listComputerVolumes", "listHeldComputers", "openHeldComputerPort", "pushHeldComputer",
  "releaseHeldComputer", "startHeldComputer",
  // Named projects and Missions over native teams + wakes.
  "listProjects", "createProject", "getProject", "listProjectFiles", "readProjectFile",
  "listMissions", "createMission", "getMission", "stopMission",
];

const OWNER = [
  "answerApproval", "approveLearningFile", "connectGitHub", "createApiKey", "createPairing", "deleteCalendar",
  "deleteComposioSubscription", "deleteComputer", "deleteEmailAccount", "deleteHarnessKey", "deleteMcpServer",
  "deleteModelGateway", "deleteSlack", "deleteToolKey", "deleteWebhook", "deleteWorkspaceArchil", "disconnectGitHub",
  "enrollCliLearning", "enrollRemoteConnector", "finishChatGPTSignIn", "getAgentPackage", "getAuthSession",
  "getCalendar", "getChatGPTSignIn", "getClaudeLogin", "getEmailAccount", "getGitHubConnection", "getLocalModel",
  "getMcpPrivateHosts", "getMcpServer", "getMcpServerComposioId", "getSecretGrants", "putSecretGrants", "getModelGateway", "getPrices", "getRunBrowser", "getRunComputer", "getSlack",
  "getToolSettings", "getWebhook", "getWorkspaceArchil", "handBackRunBrowser", "listApiKeys", "listCliLearning",
  "listComposioEvents", "listComposioToolkits", "listComposioTools", "listComposioTriggers", "listComputerChoices",
  "listComputers", "listFalModels", "listGitHubRepositories", "listHarnessKeys", "listMcpServerNames", "listMcpServers",
  "listRemoteConnectors", "listRunningComputers", "listSlackDeliveries", "listToolKeys", "listWebhookDeliveries",
  "mcpOAuthClient", "previewMcpServer", "pullLocalModel", "putMcpPrivateHosts", "putToolSettings",
  "putWorkspaceArchil", "redeliverSlack", "redeliverWebhook", "refreshMcpServer", "restoreLearningFile",
  "revokeApiKey", "revokeCliLearning", "revokeRemoteConnector", "rotateComposioSecret", "rotateWebhookSecret",
  "saveCalendar", "saveComposioServer", "saveComputerKeys", "saveEmailAccount", "saveHarnessKey", "saveMcpServer",
  "saveModelGateway", "saveSlack", "saveToolKey", "saveWebhook", "signOutChatGPT", "signOutClaudeLogin",
  "startChatGPTSignIn", "startClaudeLogin", "startLearnedWorkflowReplay", "startMcpOAuth", "testCalendar",
  "testComputer", "testEmailAccount", "testModelGateway", "testSlack", "testWebhook", "testWorkspaceArchil",
  "turnOffClaudeLogin", "turnOnClaudeLogin",
];

const MACHINE = [
  "attachComputer", "attachEmbeddedDevice", "cliLearningEvents", "completeCliLearningRun", "completeRemoteCommand", "completeSdkRun",
  "getCliLearningRun", "getComputerDaemon", "getHealth", "getLive", "gitHubCallback", "gitHubInstalled", "grantSourceSync",
  "handPullRequestEvent", "handWakeEvent", "importRemoteHistory", "importRemoteTarget", "mcpOAuthCallback", "pairComputer", "pairEmbeddedDevice", "pairOwnedComputer", "readOwnedPairing", "pollRemoteConnector", "receiveEmbeddedEvent", "receiveBoardEvent",
  "publishSourceSync", "receiveHook", "receiveHook_composio", "receiveHook_github", "registerRemoteConnector",
  "remoteCommandEvents", "sdkRunEvents", "sourceSyncFailure", "startCliLearningRun",
];

const OPERATOR = [
  "extendKeptComputer", "getLiveRunUsage",
  // The scoped backend can manage the embedded devices reserved for its workspace.
  "createOwnedPairing", "deleteOwnedComputer", "getOwnedComputer", "listOwnedComputers", "withdrawOwnedComputers",
  "createEmbeddedPairing", "deleteEmbeddedDevice", "getEmbeddedDevice", "listEmbeddedReservations",
  // The price of a fal job at a fal unit price (fal-quote.ts): for a backend that charges for fal jobs on its own key.
  "quoteFalJob", "createMediaRun",
  // A script run here whose calls the backend answers (remote-script.ts): its users' code mode over the backend's own API.
  "answerScript", "startScript", "stopScript",
  // An agent's folder copied from another disk onto the workspace's own (workspace/disk-import.ts): the server's token.
  "importWorkspaceDiskFolder",
  // A host's sealed model login at its reserved place on the workspace's disk (model-login-store.ts): the server's token.
  "readSealedModelLogin", "writeSealedModelLogin", "deleteSealedModelLogin",
];

/** Each operation's audience, by operationId. */
export const AUDIENCE: Readonly<Record<string, Audience>> = Object.freeze(Object.fromEntries([
  ...CUSTOMER.map((id) => [id, "customer"] as const),
  ...OWNER.map((id) => [id, "owner"] as const),
  ...MACHINE.map((id) => [id, "machine"] as const),
  ...OPERATOR.map((id) => [id, "operator"] as const),
]));

/** An operation's audience: the table's, and machine for each pushed source's hook (receiveHook_<source>), which its
 *  sender signs and no token calls, whichever sources this server is built with. */
export function audienceOf(operationId: string): Audience | undefined {
  return AUDIENCE[operationId] ?? (operationId.startsWith("receiveHook_") ? "machine" : undefined);
}

/** The owner's operations that only the console's password session may make, each with why: a server with an owner
 *  refuses every token on them, so no client method or command is made for one (x-agentrun-browser-only), and each stays
 *  in the clients' tables, so a raw call to one is still sent as the document says. One an API-only server serves
 *  (api-only.ts API_ONLY_ROUTES) says so in its reason: that server has no owner, and its backend's token makes the call. */
export const BROWSER_ONLY: Readonly<Record<string, string>> = {
  getAuthSession: "The console reads it for its own browser: whether it is signed in and may save a secret. With the token, the CLI's only credential, it says only that the token can't.",
  putSecretGrants: "Granting 1Password keys to agents takes the owner's password session in the console; the server refuses every token on it.",
  putMcpPrivateHosts: "Allowing private-network hosts for MCP servers' sign-ins takes the owner's password session in the console; the server refuses every token on it.",
  answerApproval: "Only the owner's password session answers a tool call's approval, on the console's own origin; the server refuses every token on it.",
  approveLearningFile: "It takes the owner's password session in the console; the server refuses every token on it.",
  restoreLearningFile: "Restoring a retired learning file takes the owner's password session in the console, as an approval does; the server refuses every token on it.",
  startLearnedWorkflowReplay: "Replaying a learned workflow's revision takes the owner's password session, as an approval does; the server refuses every token on it.",
  getRunBrowser: "A run's live browser view is a full-control credential for its session; only the owner's password session reads it, in the console. The server refuses every token on it.",
  getRunComputer: "A run's live computer view is a full-control credential for its session; only the owner's password session reads it, in the console, and a server with an owner refuses every token on it. An API-only server has no owner: there its backend's own token reads it, for the backend's user.",
  handBackRunBrowser: "Handing a run's browser back answers its agent's ask; only the owner's password session does it, in the console. The server refuses every token on it.",
};
