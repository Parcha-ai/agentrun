/** A route: `name` is its operationId in the OpenAPI document (openapi.ts); `capability`, when this server turns it off;
 *  `raw`, a route whose body is bytes and not JSON, which the page's session may send with any content type, still only
 *  with the page's own Origin (page.ts). Only a PUT or a POST carries it. The Origin is the lock: a browser sends it with
 *  every cross-origin request and every POST and PUT, and a page cannot set it, so a page of another origin, even on this
 *  host's other ports (which the cookie's SameSite does not tell apart), never gets the session for a raw write. A PUT
 *  from another origin needs a preflight besides, which this server never answers; a raw POST does not, so a raw POST
 *  route only stores bytes (`POST /files`): nothing runs until a JSON request names them. */
export type Route =
  | { method: string; pattern: RegExp; name: string; capability?: string; raw?: never }
  | { method: "PUT" | "POST"; pattern: RegExp; name: string; capability?: string; raw: true };
export const ROUTES: readonly Route[] = [
  {method:"GET",pattern:/^\/observations$/,name:"getObservations"},
  {method:"GET",pattern:/^\/connectors$/,name:"listRemoteConnectors"},
  {method:"POST",pattern:/^\/connectors\/enrollment$/,name:"enrollRemoteConnector"},
  {method:"POST",pattern:/^\/connectors$/,name:"registerRemoteConnector"},
  {method:"DELETE",pattern:/^\/connectors\/([^/]+)$/,name:"revokeRemoteConnector"},
  {method:"POST",pattern:/^\/connectors\/([^/]+)\/import$/,name:"importRemoteTarget"},
  {method:"POST",pattern:/^\/connectors\/([^/]+)\/targets\/([^/]+)\/history$/,name:"importRemoteHistory"},
  {method:"POST",pattern:/^\/connectors\/([^/]+)\/targets\/([^/]+)\/sync\/grant$/,name:"grantSourceSync"},
  {method:"POST",pattern:/^\/connectors\/([^/]+)\/targets\/([^/]+)\/sync$/,name:"publishSourceSync"},
  {method:"POST",pattern:/^\/connectors\/([^/]+)\/targets\/([^/]+)\/sync\/status$/,name:"sourceSyncFailure"},
  {method:"GET",pattern:/^\/agents\/([^/]+)\/source$/,name:"getSourceSync"},
  {method:"PATCH",pattern:/^\/agents\/([^/]+)\/source$/,name:"setSourceSync"},
  {method:"POST",pattern:/^\/agents\/([^/]+)\/source\/move$/,name:"moveSourceAgent"},
  {method:"POST",pattern:/^\/agents\/([^/]+)\/source\/tools$/,name:"bindSourceTool"},
  {method:"POST",pattern:/^\/agents\/([^/]+)\/source\/resolve$/,name:"resolveSourceSync"},
  {method:"POST",pattern:/^\/agents\/([^/]+)\/source\/project-review$/,name:"reviewSourceProject"},
  {method:"POST",pattern:/^\/connectors\/([^/]+)\/poll$/,name:"pollRemoteConnector"},
  {method:"POST",pattern:/^\/connectors\/([^/]+)\/commands\/([^/]+)\/events$/,name:"remoteCommandEvents"},
  {method:"POST",pattern:/^\/connectors\/([^/]+)\/commands\/([^/]+)\/complete$/,name:"completeRemoteCommand"},
  {method:"POST",pattern:/^\/cli-learning\/connections$/,name:"enrollCliLearning"},
  {method:"GET",pattern:/^\/cli-learning\/connections$/,name:"listCliLearning"},
  {method:"DELETE",pattern:/^\/cli-learning\/connections\/([^/]+)$/,name:"revokeCliLearning"},
  {method:"POST",pattern:/^\/cli-learning\/connections\/([^/]+)\/runs$/,name:"startCliLearningRun"},
  {method:"GET",pattern:/^\/cli-learning\/runs\/([^/]+)$/,name:"getCliLearningRun"},
  {method:"POST",pattern:/^\/cli-learning\/runs\/([^/]+)\/events$/,name:"cliLearningEvents"},
  {method:"POST",pattern:/^\/cli-learning\/runs\/([^/]+)\/complete$/,name:"completeCliLearningRun"},
  {method:"POST",pattern:/^\/agents\/([^/]+)\/sdk-runs$/,name:"startSdkRun"},
  {method:"GET",pattern:/^\/sdk-runs\/([^/]+)$/,name:"getSdkRun"},
  {method:"POST",pattern:/^\/sdk-runs\/([^/]+)\/events$/,name:"sdkRunEvents"},
  {method:"POST",pattern:/^\/sdk-runs\/([^/]+)\/complete$/,name:"completeSdkRun"},
  {method:"POST",pattern:/^\/native\/discover$/,name:"discoverNative"},
  {method:"POST",pattern:/^\/native\/connect$/,name:"connectNative"},
  {method:"GET",pattern:/^\/agents\/([^/]+)\/native$/,name:"getNative"},
  {method:"POST",pattern:/^\/agents\/([^/]+)\/native\/verify$/,name:"verifyNative"},
  {method:"POST",pattern:/^\/agents\/([^/]+)\/native\/disconnect$/,name:"disconnectNative"},
  { method: "GET", pattern: /^\/capabilities$/, name: "getCapabilities" },
  { method: "GET", pattern: /^\/openapi\.json$/, name: "getOpenapi" },
  // Answered here only with accounts off: with accounts on, the owner's routes answer it before any route (ownerRoute).
  { method: "GET", pattern: /^\/auth\/session$/, name: "getAuthSession" },
  { method: "GET", pattern: /^\/health$/, name: "getHealth" },
  { method: "GET", pattern: /^\/live$/, name: "getLive" },
  { method: "POST", pattern: /^\/agents$/, name: "createAgent" },
  { method: "GET", pattern: /^\/agents$/, name: "listAgents" },
  { method: "GET", pattern: /^\/agents\/([^/]+)$/, name: "getAgent" },
  { method: "DELETE", pattern: /^\/agents\/([^/]+)$/, name: "deleteAgent" },
  { method: "PUT", pattern: /^\/agents\/([^/]+)\/definition$/, name: "updateDefinition" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/revisions$/, name: "listRevisions" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/panes$/, name: "listAgentPanes" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/package$/, name: "getAgentPackage" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/revisions\/([^/]+)\/skills$/, name: "getRevisionSkills" },
  { method: "POST", pattern: /^\/agents\/([^/]+)\/current$/, name: "setCurrent" },
  { method: "POST", pattern: /^\/agents\/([^/]+)\/archive$/, name: "archiveAgent" },
  { method: "POST", pattern: /^\/agents\/([^/]+)\/unarchive$/, name: "unarchiveAgent" },
  { method: "DELETE", pattern: /^\/agents\/([^/]+)\/sign-ins\/([^/]+)$/, name: "forgetSignIn" },
  // The agent's Archil disk (archil-routes.ts): read, and removed for an archived agent.
  { method: "GET", pattern: /^\/agents\/([^/]+)\/archil$/, name: "getAgentArchil" },
  { method: "DELETE", pattern: /^\/agents\/([^/]+)\/archil$/, name: "deleteAgentArchil" },
  { method: "POST", pattern: /^\/agents\/([^/]+)\/runs$/, name: "createRun" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/runs$/, name: "listRuns" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/home\/files$/, name: "listHomeFiles" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/home\/files\/(.+)$/, name: "readHomeFile" },
  { method: "PUT", pattern: /^\/agents\/([^/]+)\/home\/files\/(.+)$/, name: "writeHomeFile" },
  { method: "DELETE", pattern: /^\/agents\/([^/]+)\/home\/files\/(.+)$/, name: "deleteHomeFile" },
  // The contract's packed home and a run's kill: never served here (openapi.ts NOT_SERVED), so each answers 501 naming its
  // capability (UNSUPPORTED), as quotes do, before any lookup.
  { method: "GET", pattern: /^\/agents\/([^/]+)\/home$/, name: "exportHome", capability: "home.export" },
  { method: "PUT", pattern: /^\/agents\/([^/]+)\/home$/, name: "importHome", capability: "home.import" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/kill$/, name: "killRun", capability: "runs.kill" },
  { method: "GET", pattern: /^\/runs$/, name: "listAllRuns" },
  { method: "POST", pattern: /^\/runs$/, name: "createInlineRun" },
  { method: "POST", pattern: /^\/runs\/media$/, name: "createMediaRun" },
  // Before the run's own: `rest` is never taken for a run's id.
  { method: "GET", pattern: /^\/runs\/rest$/, name: "getRunsRest" },
  { method: "GET", pattern: /^\/runs\/([^/]+)$/, name: "getRun" },
  { method: "GET", pattern: /^\/kept-computers$/, name: "listKeptComputers" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/kept-computer\/end$/, name: "endKeptComputer" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/kept-computer\/until$/, name: "extendKeptComputer" },
  { method: "PATCH", pattern: /^\/runs\/([^/]+)$/, name: "raiseRunCap" },
  // A run purged, its cost kept, with the runs made from it (agent-delete.ts purgeRun).
  { method: "DELETE", pattern: /^\/runs\/([^/]+)$/, name: "deleteRun" },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/timeline$/, name: "getTimeline" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/messages$/, name: "sendMessage" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/pull-request-events$/, name: "handPullRequestEvent" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/wake-events$/, name: "handWakeEvent" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/stop$/, name: "stopRun" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/cancel$/, name: "cancelRun" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/approvals\/([^/]+)$/, name: "answerApproval" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/archive$/, name: "archiveRun" },
  // A person's or an eval's grade of an ended run (learn/promote.ts): what promotion by replay reads.
  { method: "PUT", pattern: /^\/runs\/([^/]+)\/grade$/, name: "gradeRun" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/unarchive$/, name: "unarchiveRun" },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/graph$/, name: "getRunGraph" },
  // A run's trace (run-trace.ts): each model request and tool call as a span, with its time, tokens and cost.
  { method: "GET", pattern: /^\/runs\/([^/]+)\/trace$/, name: "getRunTrace" },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/changes$/, name: "getRunChanges" },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/rollouts$/, name: "listRunRollouts" },
  { method: "GET", pattern: /^\/rollouts$/, name: "listRollouts" },
  // A run's usage lines (run-usage.ts): by meter, model, charger and provider, each with its quantity and its cost.
  { method: "GET", pattern: /^\/runs\/([^/]+)\/usage$/, name: "getRunUsage" },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/usage\/live$/, name: "getLiveRunUsage" },
  // A run's share bundle (run-export.ts): an ended run as one agentrun.share/1 document, every string cut by the scrubber.
  { method: "GET", pattern: /^\/runs\/([^/]+)\/export$/, name: "getRunExport" },
  { method: "POST", pattern: /^\/workflows\/validate$/, name: "validateWorkflow" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/pause$/, name: "pauseRun" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/resume$/, name: "resumeRun" },
  // A run's computer by its kind, and the videos recorded of it (run-recordings-read.ts): the run read's, without the rest.
  { method: "GET", pattern: /^\/runs\/([^/]+)\/recordings$/, name: "listRunRecordings" },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/files$/, name: "listRunFiles" },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/browser$/, name: "getRunBrowser" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/browser\/hand-back$/, name: "handBackRunBrowser" },
  // The run's live computer view (GET: getRunComputer), and its owner's take-over and hand-back (the named 501 until the
  // store-backed take-over lands). The run routes stay together.
  { method: "GET", pattern: /^\/runs\/([^/]+)\/computer$/, name: "getRunComputer" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/computer\/take-over$/, name: "takeOverRunComputer" },
  // An API-only server's viewer credential for a run's live view (viewer-credential.ts), minted for its backend.
  { method: "POST", pattern: /^\/runs\/([^/]+)\/computer\/viewer$/, name: "createRunComputerViewer" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/computer\/hand-back$/, name: "handBackRunComputer" },
  // A held computer's (computer-held-routes.ts): a run started with hold: true waits for its start, takes its owner's
  // protocol calls, and keeps its computer after its agent's end until released.
  { method: "POST", pattern: /^\/runs\/([^/]+)\/start$/, name: "startRun" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/computer\/call$/, name: "callRunComputer" },
  { method: "POST", pattern: /^\/runs\/([^/]+)\/computer\/release$/, name: "releaseRunComputer" },
  // The held computers (computers-held.ts): a computer from the best provider here, held for its caller. Before
  // Settings' /computers/{provider}/... routes, so a held computer's id is never taken for a provider's.
  { method: "GET", pattern: /^\/computers\/providers$/, name: "listComputerProviders" },
  { method: "POST", pattern: /^\/computers\/held$/, name: "startHeldComputer" },
  { method: "GET", pattern: /^\/computers\/held$/, name: "listHeldComputers" },
  { method: "GET", pattern: /^\/computers\/held\/([^/]+)$/, name: "getHeldComputer" },
  { method: "DELETE", pattern: /^\/computers\/held\/([^/]+)$/, name: "releaseHeldComputer" },
  { method: "POST", pattern: /^\/computers\/held\/([^/]+)\/call$/, name: "callHeldComputer" },
  { method: "POST", pattern: /^\/computers\/held\/([^/]+)\/exec$/, name: "execHeldComputer" },
  { method: "GET", pattern: /^\/computers\/held\/([^/]+)\/exec\/([^/]+)$/, name: "getHeldComputerExec" },
  { method: "POST", pattern: /^\/computers\/held\/([^/]+)\/push$/, name: "pushHeldComputer" },
  { method: "POST", pattern: /^\/computers\/held\/([^/]+)\/ports$/, name: "openHeldComputerPort" },
  { method: "GET", pattern: /^\/computers\/volumes$/, name: "listComputerVolumes" },
  { method: "DELETE", pattern: /^\/computers\/volumes\/([^/]+)$/, name: "deleteComputerVolume" },
  // The computers of the person the backend names. Only the computer asks whose a code is and trades it.
  { method: "GET", pattern: /^\/owned-computers$/, name: "listOwnedComputers" },
  { method: "DELETE", pattern: /^\/owned-computers$/, name: "withdrawOwnedComputers" },
  { method: "POST", pattern: /^\/owned-computers\/pairings$/, name: "createOwnedPairing" },
  { method: "POST", pattern: /^\/owned-computers\/pairings\/owner$/, name: "readOwnedPairing" },
  { method: "POST", pattern: /^\/owned-computers\/pair$/, name: "pairOwnedComputer" },
  { method: "GET", pattern: /^\/owned-computers\/([^/]+)$/, name: "getOwnedComputer" },
  { method: "DELETE", pattern: /^\/owned-computers\/([^/]+)$/, name: "deleteOwnedComputer" },
  // The scoped backend manages one reservation. Only the board exchanges its code and opens the socket.
  { method: "POST", pattern: /^\/embedded-device\/events$/, name: "receiveEmbeddedEvent" },
  { method: "POST", pattern: /^\/embedded-device\/pairings$/, name: "createEmbeddedPairing" },
  { method: "POST", pattern: /^\/embedded-device\/pair$/, name: "pairEmbeddedDevice" },
  { method: "GET", pattern: /^\/embedded-device\/attach$/, name: "attachEmbeddedDevice" },
  { method: "DELETE", pattern: /^\/embedded-device\/([^/]+)$/, name: "deleteEmbeddedDevice" },
  { method: "GET", pattern: /^\/embedded-device$/, name: "getEmbeddedDevice" },
  { method: "GET", pattern: /^\/embedded-device\/reservations$/, name: "listEmbeddedReservations" },
  // Settings → Computers (computers.ts settingsComputerRoute) and the owner's Archil settings (archil-routes.ts
  // archilRoute): the server switch dispatches them, once the server opens its store.
  { method: "GET", pattern: /^\/computers$/, name: "listComputers" },
  { method: "GET", pattern: /^\/computers\/running$/, name: "listRunningComputers" },
  { method: "PUT", pattern: /^\/computers\/([^/]+)\/keys$/, name: "saveComputerKeys" },
  { method: "POST", pattern: /^\/computers\/([^/]+)\/test$/, name: "testComputer" },
  { method: "GET", pattern: /^\/computers\/([^/]+)\/choices$/, name: "listComputerChoices" },
  // A person's own computer paired with this server (computer-attach.ts): the owner's code, the driver's trade of it for
  // its token (no token of the server's: the code is the credential), the attach socket (a WebSocket: the server's
  // upgrade takes it; a plain GET is told so), and a computer's removal.
  { method: "POST", pattern: /^\/computers\/pairings$/, name: "createPairing" },
  { method: "POST", pattern: /^\/computers\/pair$/, name: "pairComputer" },
  { method: "POST", pattern: /^\/computers\/events$/, name: "receiveBoardEvent" },
  { method: "GET", pattern: /^\/computers\/attach$/, name: "attachComputer" },
  // A hosted machine's computerd build, fetched at its boot with the token its create minted (computer-attach.ts daemon).
  { method: "GET", pattern: /^\/computers\/daemon$/, name: "getComputerDaemon" },
  { method: "DELETE", pattern: /^\/computers\/([^/]+)$/, name: "deleteComputer" },
  { method: "GET", pattern: /^\/workspace\/archil$/, name: "getWorkspaceArchil" },
  { method: "PUT", pattern: /^\/workspace\/archil$/, name: "putWorkspaceArchil" },
  { method: "DELETE", pattern: /^\/workspace\/archil$/, name: "deleteWorkspaceArchil" },
  { method: "POST", pattern: /^\/workspace\/archil\/test$/, name: "testWorkspaceArchil" },
  { method: "GET", pattern: /^\/workspace\/disk$/, name: "getWorkspaceDisk" },
  { method: "POST", pattern: /^\/workspace\/disk$/, name: "ensureWorkspaceDisk" },
  { method: "DELETE", pattern: /^\/workspace\/disk$/, name: "deleteWorkspaceDisk" },
  { method: "GET", pattern: /^\/workspace\/disk\/files$/, name: "listWorkspaceDiskFiles" },
  { method: "GET", pattern: /^\/workspace\/disk\/files\/(.+)$/, name: "readWorkspaceDiskFile" },
  { method: "PUT", pattern: /^\/workspace\/disk\/files\/(.+)$/, name: "writeWorkspaceDiskFile" },
  { method: "DELETE", pattern: /^\/workspace\/disk\/files\/(.+)$/, name: "deleteWorkspaceDiskFile" },
  { method: "POST", pattern: /^\/workspace\/disk\/import$/, name: "importWorkspaceDiskFolder" },
  { method: "GET", pattern: /^\/workspace\/disk\/model-logins\/([^/]+)$/, name: "readSealedModelLogin" },
  { method: "PUT", pattern: /^\/workspace\/disk\/model-logins\/([^/]+)$/, name: "writeSealedModelLogin" },
  { method: "DELETE", pattern: /^\/workspace\/disk\/model-logins\/([^/]+)$/, name: "deleteSealedModelLogin" },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/files\/(.+)$/, name: "readRunFile" },
  { method: "POST", pattern: /^\/files$/, name: "createFile", raw: true },
  { method: "GET", pattern: /^\/files$/, name: "listFiles" },
  { method: "GET", pattern: /^\/files\/([^/]+)$/, name: "getFile" },
  { method: "PUT", pattern: /^\/files\/([^/]+)$/, name: "uploadFile", raw: true },
  { method: "DELETE", pattern: /^\/files\/([^/]+)$/, name: "deleteFile" },
  { method: "POST", pattern: /^\/quotes$/, name: "createQuote", capability: "quotes" },
  { method: "GET", pattern: /^\/usage$/, name: "getUsage" },
  { method: "GET", pattern: /^\/stats$/, name: "getStats" },
  // Who opened this request (caller/1): read from its credential each time, never kept.
  { method: "GET", pattern: /^\/caller$/, name: "getCaller" },
  // The credential that carries this request revoked (caller/1): a key made in the console opens nothing from then on.
  { method: "DELETE", pattern: /^\/caller$/, name: "revokeCaller" },
  // The runs waiting and held, the live runners and their free slots, and the recent hand-backs (capacity.ts).
  { method: "GET", pattern: /^\/capacity$/, name: "getCapacity" },
  // A year of the work under this machine's home (wrapped.ts), on a server on the person's own machine alone.
  { method: "GET", pattern: /^\/wrapped$/, name: "getWrapped" },
  // The prices this server meters computer and browser time at, as its meters read them (prices.ts).
  { method: "GET", pattern: /^\/settings\/prices$/, name: "getPrices" },
  { method: "GET", pattern: /^\/settings\/tool-keys$/, name: "listToolKeys" },
  // The fal models an agent can pick, priced models alone (fal-catalog.ts): the operator's list, or fal's catalog on a server's own key.
  { method: "GET", pattern: /^\/settings\/fal\/models$/, name: "listFalModels" },
  // The price of one fal job at a fal unit price its caller read, by serve's pricer (fal-quote.ts): the operator's alone.
  { method: "POST", pattern: /^\/fal\/quote$/, name: "quoteFalJob" },
  // A backend's script, run here jailed, each call it makes answered by the backend (remote-script.ts): its start, whose
  // answer is its stream, a call's answer, and its stop.
  { method: "POST", pattern: /^\/scripts$/, name: "startScript" },
  { method: "POST", pattern: /^\/scripts\/([^/]+)\/answers$/, name: "answerScript" },
  { method: "DELETE", pattern: /^\/scripts\/([^/]+)$/, name: "stopScript" },
  { method: "PUT", pattern: /^\/settings\/tool-keys\/([^/]+)$/, name: "saveToolKey" },
  { method: "DELETE", pattern: /^\/settings\/tool-keys\/([^/]+)$/, name: "deleteToolKey" },
  // The keys a plan-billed harness recipe runs on, saved for that harness alone (harness-keys.ts): the owner's session's.
  { method: "GET", pattern: /^\/settings\/harness-keys$/, name: "listHarnessKeys" },
  { method: "PUT", pattern: /^\/settings\/harness-keys\/([^/]+)\/([^/]+)$/, name: "saveHarnessKey" },
  { method: "DELETE", pattern: /^\/settings\/harness-keys\/([^/]+)\/([^/]+)$/, name: "deleteHarnessKey" },
  // The server's email account (email/routes.ts): the owner's session's alone, its password in no answer.
  { method: "GET", pattern: /^\/settings\/email$/, name: "getEmailAccount" },
  { method: "PUT", pattern: /^\/settings\/email$/, name: "saveEmailAccount" },
  { method: "DELETE", pattern: /^\/settings\/email$/, name: "deleteEmailAccount" },
  { method: "POST", pattern: /^\/settings\/email\/test$/, name: "testEmailAccount" },
  // The server's calendar (calendar/routes.ts): the owner's session's alone, its address in no answer.
  { method: "GET", pattern: /^\/settings\/calendar$/, name: "getCalendar" },
  { method: "PUT", pattern: /^\/settings\/calendar$/, name: "saveCalendar" },
  { method: "DELETE", pattern: /^\/settings\/calendar$/, name: "deleteCalendar" },
  { method: "POST", pattern: /^\/settings\/calendar\/test$/, name: "testCalendar" },
  { method: "GET", pattern: /^\/settings\/chatgpt$/, name: "getChatGPTSignIn" },
  { method: "DELETE", pattern: /^\/settings\/chatgpt$/, name: "signOutChatGPT" },
  { method: "POST", pattern: /^\/settings\/chatgpt\/sign-in$/, name: "startChatGPTSignIn" },
  { method: "POST", pattern: /^\/settings\/chatgpt\/sign-in\/finish$/, name: "finishChatGPTSignIn" },
  // Claude Code's login on this machine (claude-login.ts): the owner's session's alone; 404 by name while switched off.
  { method: "GET", pattern: /^\/settings\/claude-login$/, name: "getClaudeLogin" },
  { method: "PUT", pattern: /^\/settings\/claude-login$/, name: "turnOnClaudeLogin" },
  { method: "DELETE", pattern: /^\/settings\/claude-login$/, name: "turnOffClaudeLogin" },
  { method: "POST", pattern: /^\/settings\/claude-login\/login$/, name: "startClaudeLogin" },
  { method: "POST", pattern: /^\/settings\/claude-login\/sign-out$/, name: "signOutClaudeLogin" },
  // The model gateway saved in the console (model-gateway.ts): its save, removal and test the owner's session's alone.
  { method: "GET", pattern: /^\/settings\/model-gateway$/, name: "getModelGateway" },
  { method: "PUT", pattern: /^\/settings\/model-gateway$/, name: "saveModelGateway" },
  { method: "DELETE", pattern: /^\/settings\/model-gateway$/, name: "deleteModelGateway" },
  { method: "POST", pattern: /^\/settings\/model-gateway\/test$/, name: "testModelGateway" },
  // A free local model (local-model.ts): this machine and its recommended model, and one pull of it, the owner's alone.
  { method: "GET", pattern: /^\/settings\/local-model$/, name: "getLocalModel" },
  { method: "POST", pattern: /^\/settings\/local-model\/pull$/, name: "pullLocalModel" },
  { method: "GET", pattern: /^\/settings\/mcp-servers$/, name: "listMcpServers" },
  { method: "GET", pattern: /^\/settings\/mcp-server-names$/, name: "listMcpServerNames" },
  { method: "GET", pattern: /^\/settings\/mcp-servers\/([^/]+)\/composio-id$/, name: "getMcpServerComposioId" },
  { method: "POST", pattern: /^\/settings\/mcp-servers\/preview$/, name: "previewMcpServer" },
  { method: "POST", pattern: /^\/settings\/mcp-servers\/composio\/tools$/, name: "listComposioTools" },
  { method: "POST", pattern: /^\/settings\/mcp-servers\/composio\/toolkits$/, name: "listComposioToolkits" },
  { method: "GET", pattern: /^\/settings\/mcp-servers\/([^/]+)$/, name: "getMcpServer" },
  { method: "PUT", pattern: /^\/settings\/mcp-servers\/([^/]+)$/, name: "saveMcpServer" },
  { method: "PUT", pattern: /^\/settings\/mcp-servers\/([^/]+)\/composio$/, name: "saveComposioServer" },
  // A saved Composio server's triggers (composio-triggers.ts): its toolkit's events, its triggers and their state on
  // Composio, and the project's webhook subscription (its secret rotated, or the subscription deleted: secret writes).
  { method: "GET", pattern: /^\/settings\/mcp-servers\/([^/]+)\/composio\/events$/, name: "listComposioEvents" },
  { method: "GET", pattern: /^\/settings\/mcp-servers\/([^/]+)\/composio\/triggers$/, name: "listComposioTriggers" },
  { method: "POST", pattern: /^\/settings\/mcp-servers\/([^/]+)\/composio\/rotate-secret$/, name: "rotateComposioSecret" },
  { method: "DELETE", pattern: /^\/settings\/mcp-servers\/([^/]+)\/composio\/subscription$/, name: "deleteComposioSubscription" },
  { method: "DELETE", pattern: /^\/settings\/mcp-servers\/([^/]+)$/, name: "deleteMcpServer" },
  { method: "POST", pattern: /^\/settings\/mcp-servers\/([^/]+)\/refresh$/, name: "refreshMcpServer" },
  { method: "POST", pattern: /^\/settings\/mcp-servers\/([^/]+)\/oauth\/start$/, name: "startMcpOAuth" },
  { method: "GET", pattern: /^\/settings\/mcp-servers\/oauth\/callback$/, name: "mcpOAuthCallback" },
  { method: "GET", pattern: /^\/settings\/mcp-servers\/oauth\/client\.json$/, name: "mcpOAuthClient" },
  // Over the store-backed registry (mcp-private-hosts.ts privateHostsRoute); the PUT is a secret write as a whole, so the
  // one secret-write check takes it from the owner's session alone.
  { method: "GET", pattern: /^\/settings\/mcp-servers\/oauth\/private-hosts$/, name: "getMcpPrivateHosts" },
  { method: "PUT", pattern: /^\/settings\/mcp-servers\/oauth\/private-hosts$/, name: "putMcpPrivateHosts" },
  // The owner's grants of 1Password keys to agents' panes (onepassword/grants.ts); the PUT is a secret write as a whole.
  { method: "GET", pattern: /^\/settings\/secret-grants$/, name: "getSecretGrants" },
  { method: "PUT", pattern: /^\/settings\/secret-grants$/, name: "putSecretGrants" },
  { method: "GET", pattern: /^\/settings\/tools$/, name: "getToolSettings" },
  { method: "PUT", pattern: /^\/settings\/tools$/, name: "putToolSettings" },
  // The API keys a person makes for their apps (api-keys.ts): a read with any token; making and revoking one are secret
  // writes, so the one secret-write check takes them from the owner's session alone.
  { method: "GET", pattern: /^\/settings\/api-keys$/, name: "listApiKeys" },
  { method: "POST", pattern: /^\/settings\/api-keys$/, name: "createApiKey" },
  { method: "DELETE", pattern: /^\/settings\/api-keys\/([^/]+)$/, name: "revokeApiKey" },
  // A person's phone, to push a waiting question to (push.ts): with any token or key, which then alone may change it.
  { method: "PUT", pattern: /^\/push\/devices\/([^/]+)$/, name: "registerPushDevice" },
  { method: "DELETE", pattern: /^\/push\/devices\/([^/]+)$/, name: "unregisterPushDevice" },
  { method: "GET", pattern: /^\/settings\/webhook$/, name: "getWebhook" },
  { method: "PUT", pattern: /^\/settings\/webhook$/, name: "saveWebhook" },
  { method: "DELETE", pattern: /^\/settings\/webhook$/, name: "deleteWebhook" },
  { method: "POST", pattern: /^\/settings\/webhook\/secret$/, name: "rotateWebhookSecret" },
  { method: "POST", pattern: /^\/settings\/webhook\/test$/, name: "testWebhook" },
  { method: "GET", pattern: /^\/settings\/webhook\/deliveries$/, name: "listWebhookDeliveries" },
  { method: "POST", pattern: /^\/settings\/webhook\/deliveries\/([^/]+)\/redeliver$/, name: "redeliverWebhook" },
  { method: "GET", pattern: /^\/settings\/slack$/, name: "getSlack" },
  { method: "PUT", pattern: /^\/settings\/slack$/, name: "saveSlack" },
  { method: "DELETE", pattern: /^\/settings\/slack$/, name: "deleteSlack" },
  { method: "POST", pattern: /^\/settings\/slack\/test$/, name: "testSlack" },
  { method: "GET", pattern: /^\/settings\/slack\/deliveries$/, name: "listSlackDeliveries" },
  { method: "POST", pattern: /^\/settings\/slack\/deliveries\/([^/]+)\/redeliver$/, name: "redeliverSlack" },
  { method: "GET", pattern: /^\/triggers$/, name: "listTriggers" },
  { method: "POST", pattern: /^\/triggers$/, name: "createTrigger" },
  { method: "GET", pattern: /^\/triggers\/([^/]+)$/, name: "getTrigger" },
  { method: "PATCH", pattern: /^\/triggers\/([^/]+)$/, name: "updateTrigger" },
  { method: "DELETE", pattern: /^\/triggers\/([^/]+)$/, name: "deleteTrigger" },
  { method: "POST", pattern: /^\/triggers\/([^/]+)\/fire$/, name: "fireTrigger" },
  { method: "GET", pattern: /^\/triggers\/([^/]+)\/firings$/, name: "listTriggerFirings" },
  { method: "GET", pattern: /^\/triggers\/([^/]+)\/firings\/([^/]+)$/, name: "getTriggerFiring" },
  { method: "GET", pattern: /^\/triggers\/([^/]+)\/conversations\/([^/]+)$/, name: "getTriggerConversation" },
  { method: "POST", pattern: /^\/triggers\/([^/]+)\/firings\/([^/]+)\/release$/, name: "releaseTriggerFiring" },
  { method: "POST", pattern: /^\/triggers\/([^/]+)\/secret$/, name: "rotateTriggerSecret" },
  { method: "PUT", pattern: /^\/triggers\/([^/]+)\/secret$/, name: "setTriggerSecret" },
  { method: "GET", pattern: /^\/templates$/, name: "listTemplates" },
  { method: "POST", pattern: /^\/templates\/import$/, name: "importTemplate" },
  { method: "GET", pattern: /^\/marketplace\/templates$/, name: "listMarketplaceTemplates" },
  { method: "GET", pattern: /^\/templates\/([^/]+)$/, name: "getTemplate" },
  { method: "GET", pattern: /^\/templates\/([^/]+)\/samples\/([^/]+)$/, name: "getTemplateSample" },
  { method: "DELETE", pattern: /^\/templates\/([^/]+)$/, name: "deleteTemplate" },
  { method: "POST", pattern: /^\/templates\/([^/]+)\/apply$/, name: "applyTemplate" },
  // Answered before the bearer check: the request's signature is its credential.
  // A source that keeps its key per scope (Composio's projects) is served at /hooks/{source}/{scope}.
  { method: "POST", pattern: /^\/hooks\/([^/]+)(?:\/([^/]+))?$/, name: "receiveHook" },
  { method: "GET", pattern: /^\/integrations\/github$/, name: "getGitHubConnection" },
  { method: "DELETE", pattern: /^\/integrations\/github$/, name: "disconnectGitHub" },
  { method: "POST", pattern: /^\/integrations\/github\/connect$/, name: "connectGitHub" },
  { method: "GET", pattern: /^\/integrations\/github\/callback$/, name: "gitHubCallback" },
  { method: "GET", pattern: /^\/integrations\/github\/installed$/, name: "gitHubInstalled" },
  { method: "GET", pattern: /^\/integrations\/github\/repositories$/, name: "listGitHubRepositories" },
  // Suggested agents (suggestions.ts): what the agent-scout template finds in a repository, and what a person decides.
  { method: "GET", pattern: /^\/suggestions$/, name: "listSuggestions" },
  { method: "POST", pattern: /^\/suggestions\/scans$/, name: "scanForSuggestions" },
  { method: "GET", pattern: /^\/suggestions\/([^/]+)$/, name: "getSuggestion" },
  { method: "POST", pattern: /^\/suggestions\/([^/]+)\/discard$/, name: "discardSuggestion" },
  { method: "POST", pattern: /^\/suggestions\/([^/]+)\/restore$/, name: "restoreSuggestion" },
  { method: "POST", pattern: /^\/suggestions\/([^/]+)\/create$/, name: "createSuggestedAgent" },
  // Answered before routing (mcp.ts), with the token only: listed here for the document.
  { method: "POST", pattern: /^\/mcp$/, name: "callMcp" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/learning$/, name: "getAgentLearning" },
  // The agent's learning reset, the agent and its runs kept (learning-reset.ts).
  { method: "DELETE", pattern: /^\/agents\/([^/]+)\/learning$/, name: "deleteAgentLearning" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/learning\/cost$/, name: "getLearningCost" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/learning\/promotions$/, name: "listLearningPromotions" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/learning\/audits$/, name: "listLearningAudits" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/learning\/loop$/, name: "getLearningLoop" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/learning\/log$/, name: "listLearningLog" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/learning\/corrections$/, name: "getLearningCorrections" },
  { method: "PUT", pattern: /^\/agents\/([^/]+)\/learning\/corrections$/, name: "putLearningCorrections" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/learning\/files\/([^/]+)$/, name: "readLearningFile" },
  { method: "POST", pattern: /^\/agents\/([^/]+)\/learning\/files\/([^/]+)\/retire$/, name: "retireLearningFile" },
  { method: "POST", pattern: /^\/agents\/([^/]+)\/learning\/files\/([^/]+)\/approve$/, name: "approveLearningFile" },
  { method: "POST", pattern: /^\/agents\/([^/]+)\/learning\/files\/([^/]+)\/restore$/, name: "restoreLearningFile" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/learning\/workflows\/([^/]+)\/revisions$/, name: "listLearnedWorkflowRevisions" },
  { method: "POST", pattern: /^\/agents\/([^/]+)\/learning\/workflows\/([^/]+)\/revisions\/([^/]+)\/replays$/, name: "startLearnedWorkflowReplay" },
  { method: "GET", pattern: /^\/agents\/([^/]+)\/learning\/workflows\/([^/]+)\/revisions\/([^/]+)\/replays\/([^/]+)$/, name: "getLearnedWorkflowReplay" },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/learning$/, name: "getRunLearning" },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/learning\/diff$/, name: "getRunLearningDiff" },
];

/** Whether the request to `path` (under /v2) is a PUT of a route marked `raw`. */
export const takesBytes = (method: string | undefined, path: string): boolean => (method === "PUT" || method === "POST") && ROUTES.some((r) => r.raw === true && r.method === method && r.pattern.test(path));

/** The routes of a place shared while an agent works (live-place.ts), only on a server that has it on: served to every
 *  caller a message to a run is, the API-only server's and a workspace's too (api-only.ts). */
export const LIVE_ROUTES: readonly Route[] = [
  { method: "PUT", pattern: /^\/runs\/([^/]+)\/location$/, name: "putRunLocation" },
  { method: "DELETE", pattern: /^\/runs\/([^/]+)\/location$/, name: "deleteRunLocation" },
];
export const isLiveRoute = (name: string): boolean => LIVE_ROUTES.some((route) => route.name === name);
