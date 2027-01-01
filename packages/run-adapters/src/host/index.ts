// What a harness adapter runs beside its harness on the host: the session's model proxy, provider-neutral, with each
// provider's rules in a `ProviderPolicy`. Written for AgentRun.
export { ANTHROPIC_IMAGE_TOKENS_MAX, ANTHROPIC_TOOL_USE_SYSTEM_PROMPT_TOKENS, ASSUMED_TOOL_PROMPT_TOKENS, anthropicImageTokens, CACHE_WARM_MS, GEMINI_HIGH_RESOLUTION_TOKENS, GEMINI_VISIBLE_MARGIN, geminiImageTokens, imageInputOf, imageProviderOf, imageSizeOf, imageTokens, INPUT_OVERHEAD_APIS, LOCAL_COUNT_MARGIN, messagesCachedAfter, messagesImagesIn, messagesInputAfter, messagesInputAfterMark, messagesInputMark, messagesLocalInputTokens,OPENAI_IMAGE_TOKENS_MAX, openaiImageTokens, openaiPatchMultiplier, providerInputOverhead, geminiAfterParts, geminiConversation, geminiInputAfter, geminiInputAfterMark, geminiInputMark, responsesCachedAfter, responsesCachedAfterRecord, responsesReportedCachedAfter, responsesEscapedBytes, responsesImagesIn, responsesInputAfter, responsesInputAfterMark, responsesInputMark, responsesInputOverhead, responsesLocalInputTokens, responsesSealedIn, type BilledRequest, type InputMark, type PromptChangedBound, type RecordedRequest, type SealedAnswer, type SealedTally, type ImageInput, type InputShape } from "./overhead.js";
export { BROKEN_CALLS, BROKEN_CALLS_CODE, BROKEN_CALLS_MOST, messagesBrokenRow, responsesBrokenRow, unparsed } from "./broken-calls.js";
export { providerRefusalOf, responsesEnd, responsesFiltered } from "./responses-end.js";
export { FILE_LEFT_OUT, FIT_BLOCK, fitResponsesBody, fitResponsesResults, IMAGE_LEFT_OUT, type FitReport } from "./fit.js";
export { O200K_SHA256, O200K_VOCABULARY, o200kLoad, o200kModel, o200kTokens } from "./o200k.js";
export { CONVERSATION_HEADER, CREDENTIAL_UNAVAILABLE, gatewayKeyRefusalOf, providerErrorOf, conversationLabel, COUNT_TIMEOUT_MS, STOP_COUNT_TIMEOUT_MS, COUNT_AHEAD_TIMEOUT_MS, countAheadOf, PROC_UNREADABLE, countedInputOf, CredentialUnavailable, cutBody, gatewayBudgetSpent, gatewayKeepsNoStop, stoppedInputOf, localInputOf, hostHeaderProblems, lastObjectOf, KEEPALIVE_MS, LOCAL_MODEL_STALL_MS, MODEL_REFUSED, MODEL_STALL_MS, OUTPUT_TOKENS_PER_SECOND_MOST, MODEL_STALLED, modelRefusalOf, modelRefusedWords, NATIVE_SEARCH_USD, openRouterGenerationOf, outputBeganIn, ProxyRefusal, ROUTE_ORIGIN, sameKey, servedHostOf, stalledWords, startModelProxy, STRICT_JSON_MAX_DEPTH, statesUsageCost, streamErrorOf, usageCostOf, wordsErrorOf } from "./proxy.js";
export { OPENROUTER_APP, OPENROUTER_ATTRIBUTION_ENV, onOpenRouter, openRouterApp, openRouterAttribution } from "./openrouter-attribution.js";
export type { CapCutSaid, CapRefusalSaid, InputCounter, ModelProxy, ModelProxyHooks, ModelProxyOptions, ModelUsageReport, OptionalSetting, AnsweredErrorRead, ProviderAnsweredError, ProviderError, ProviderHeard, ProviderInputRead, ProviderPolicy, ProxyRequest, ProxyRequestContext, ProxyRoute, ProxyUsage, ReasoningSeen, StoppedInputCounter, StreamError } from "./proxy.js";
export { holderNote, launcherPeers, PEER_CHECK_ENV, peerCheckable, peerModeOf, peerOf, pinOf, socketInodeNow, trustHostPeers } from "./peer.js";
export type { PeerMode, PeerStep, PeerVerdict, ProcessPin, ProxyConnection } from "./peer.js";
export { processAlive } from "./alive.js";
export { serialWriter } from "./serial.js";
export { childRunning, PARENT_CHECK, PARENT_CHECK_SHELL, PARENT_WATCH_SHIM, parentWatched, parentWatchFor, parentWatchHere, SETPRIV, SHIM_KEPT_PREFIX, SHIM_NODE_ENV, shellIsInert, shimChildEnv, watchedEnv, watchedProcessOf } from "./parent-death.js";
export type { LaunchCommand, ParentWatch, ParentWatchOptions } from "./parent-death.js";
export { BoxError } from "./box.js";
export type { BoxErrorCode, BoxRecord } from "./box.js";
export { type BinaryCheck, type BinaryProbe, binaryIdentity, checkedOnce, checkedOnceAsync, keepPassed, sha256OfFile, sha256OfFileAsync } from "./pinned-binary.js";
export { BAKED_ROOT_FILE, bakedRoot, heldWithoutOwnersAt, holdWithoutOwners, mappedAlone, rootNamedIn, type SealedExecOnly, sealedExecOnly, sealPathOf, STAT_FIELDS, statFieldsDiffering, statLine } from "./sealed-exec.js";
export { ANSWER_TOKENS_LEAST, REASONING_TOKENS_ALLOWED, addResponsesNote, limitResponsesOutput, responsesContentBytes, responsesContentTokens, responsesEffort, responsesOutputAsked, responsesOutputLeast, responsesReasoningBytes, responsesReasoningHidden } from "./responses-policy.js";
export { estimatedTokens } from "./text-tokens.js";
export { REQUEST_OUTCOME_HEADER } from "./proxy.js";
export { wellFormed, wellFormedJson } from "./well-formed.js";
