export * from "./protocol.js";
export * from "./result.js";
export * from "./provider.js";
export * from "./ui-engine.js";
export * from "./attach.js";
export * from "./mount.js";
export { SDK_MISSING } from "./vendor-sdk.js";
export { type CallOptions, DaemonClient, type DaemonStream, findNodes, refusedStep, type UiActOptions, type UiQuery, UiSession, UNASKED_BYTES, UNASKED_LINES, UnaskedRecord } from "./client.js";
export { type ActionFailure, actStepsMs, batchMs, type CheckActionsOptions, checkActions, DEFAULT_ACTION_MS, DEFAULT_DRAG_MS, isKey, KEY_SETTLE_MS, TAP_GAP_MS, UI_CLICK_GAP_MS, UI_RIGHT_CLICK_MS, UI_SCROLL_GAP_MS, UI_SIGN_MS, UI_TYPE_FOCUS_MS } from "./actions.js";
export { pullTar, pullTarStream, pushTar, readFile, writeFile, type PulledTar } from "./files.js";
export { type FolderMeta, FolderSync, folderPathProblem, SYNC_MAX_BYTES, SYNC_MAX_ENTRIES, type SyncCounts, type SyncKnown, type SyncSink } from "./sync-folder.js";
export { ByteBudget, type Release, SYNC_BUDGET_BYTES, SYNC_WINDOW_BYTES, syncBudget } from "./sync-budget.js";
export { type TarEntry, TarReader, tarEntry, type WholeTarEntry, tarOf, tarStream, untar, untarPieces, untarStream } from "./tar.js";
export { listProcesses, readAll, type ReadAllResult } from "./processes.js";
export { END_LEFT } from "./end-left.js";
export {
	type ActionMapper,
	createActionMapper,
	daemonWatch,
	redactWords,
	type ScreenFrame,
	type ScreenFrames,
	type ScreenWatch,
	ScreenWatchError,
	type ScreenWatchHandlers,
	toAction,
	type ViewerEvent,
	type WatchEndCode,
	watchEndCode,
	type WatchOptions,
	watchScreen,
} from "./screen-watch.js";
// The shared machine-host adapter: a vendor writes a MachineHost (src/host.ts), and HostedProvider makes it a provider.
export type { HostCall, HostFacts, Machine, MachineHost, MachineProcess, MachineRequest } from "./host.js";
export { type ForkRequest, isMine, type LastingMachine, type LastingMachines, type LastingState, type Mine, UnclearAnswer } from "./lasting.js";
export { readFromCopy } from "./hosted/copied-read.js";
export { HostedProvider, type HostedDial, type HostedOptions, type HostedTimeouts, hostedDaemonPath } from "./hosted/provider.js";
// The one rule for a URL a key is sent to, which serve applies to the URLs it reads from its environment too: httpsBase,
// and keyBase for one whose protocol allows another scheme (a socket's wss, a collector's or loopback's http).
export { httpsBase, keyBase } from "./hosted/rest.js";
// The provider classes and their option types are not here: each provider loads by its id through the registry
// (providerFor), or from its own subpath (@parcha/agentrun-computer/docker, /daytona, /modal, /e2b, /agent37, /morph, /orgo,
// /phone-harness, /browserbase, /kernel, /local, /smolcloud, /groundbox: each the provider file's name).
export { type DockerVolume, VOLUME_SUBPATH_ENGINE } from "./docker/volume.js";
export {
	DEFAULT_DOCKER_IMAGE,
	DOCKER_BASE,
	DOCKER_NODE_SHA256,
	DOCKER_NODE_VERSION,
	DOCKER_RECIPE,
	DOCKER_RECIPE_HAS,
	ensureImage,
	type EnsureImageOptions,
	IMAGE_REPOSITORY,
	IMAGE_TIMEOUT_MS,
	type ImageSource,
	imageSourceProblem,
	type Making,
	RECIPE_LABEL,
	recipeHash,
	recipeTag,
} from "./docker/image.js";
export { ADB_ENV_NAMES, adbEnv, BASE_ENV_NAMES, CHROME_ENV_NAMES, childEnv, chromeEnv, DOCKER_ENV_NAMES, dockerEnv, type HostEnv } from "./child-env.js";
export { containerSigns, EGRESS_IMAGE, EGRESS_LABEL, EGRESS_MOUNT, EGRESS_SOCKET } from "./docker/egress.js";
export { DEFAULT_MAX_TUNNELS, MAX_TUNNELS_CEILING, maxTunnelsOf } from "./docker/egress-proxy.js";
export {
	ARCHIL_HELPER,
	ARCHIL_SYNC_SOCKET,
	ARCHIL_TOOL_UID,
	ARCHIL_TOOL_USER,
	ARCHIL_VERSION,
	type ArchilMount,
	type ArchilEgress,
	type ArchilMountOptions,
	type ArchilRoot,
	type ProviderNote,
	archilEgressOf,
	archilLabels,
	archilMount,
	archilReadBack,
	archilRefusals,
	archilRelease,
	archilSync,
	type ArchilForce,
	type MountDistance,
	type ArchilTakeOver,
	type ForcedMount,
	type FolderHolder,
	claimEpoch,
	helperSha256,
	VIEW as ARCHIL_VIEW,
	WORKSPACE_VIEW,
	MOUNT_LABEL,
	mountDrift,
	mountWords,
	type RecordedFolder,
	type RecordedSource,
	readMount,
	recordedFolder,
	recordedMount,
	SYNC_LABELS,
	type SyncAsked,
	syncingClient,
} from "./mount-archil.js";
export {
	type BrowserComputerProvider,
	type BrowserDownloads,
	type BrowserFile,
	type BrowserProfiles,
	type BrowserSessionUsage,
	browserSpecRefusals,
	type BrowserStream,
	isBrowserProvider,
	BrowserVendorError,
	CREATE_LABEL,
	ATTEMPT_LABEL,
	causeOf,
	memoryUrls,
	RECOVER_MS,
	recoverCreate,
	recoveriesInFlight,
	type RecoveryInFlight,
	type ReleaseConfirm,
	type RestReply,
	type UrlStore,
} from "./browser.js";
// Local Chrome's provider class is on its provider id's subpath (@parcha/agentrun-computer/local-chrome), as every
// provider's is; the Chrome helpers it runs on are not a provider and stay here.
export { CHROME_ENV, CHROME_FLAGS, checkChrome, chromeFence, findChrome, killTree, NO_CHROME } from "./chrome.js";
export { DAEMON_IN_COMPUTER, DEADLINE_LABEL, helloDrift, type HelloExpected, WORK } from "./drift.js";
export { drift, hostOf, inspectDrift, mountOf, networkOf, type DockerHost, type DockerInfo, type DockerInspect, type DriftExpected } from "./docker/inspect.js";
export { type ReleasedOlder, type ReleasedUnheld, releaseOlder, type ReleaseOlderOptions, releaseUnheld, runServerMatches, sweep, type SweepOptions, type Swept, type UnheldHooks } from "./janitor.js";
export { EPOCH_LABEL, epochOf, epochProblem, IDLE_TTL_LABEL, OWNER_LABEL, OWNER_SERVER_LABEL, ownerFilter, ownerLabels, ownerOf, RUN_HASH_LABEL, RUN_LABEL, RUN_ROLE_LABEL, RUN_START_LABEL, runHash, runHashOf, runLabels, runProblem, RUN_SERVER_LABEL } from "./labels.js";
export { requestEnded } from "./create-requests.js";
export { waitUntil, type WaitOptions } from "./wait.js";
export {
	type BuiltinProviderId,
	type ConformanceModule,
	descriptorOf,
	isProviderId,
	type ProviderEnv,
	providerFor,
	type ProviderId,
	providerIds,
	type ProviderModule,
	providerModule,
	type ProviderOptions,
	providers,
} from "./providers.js";
export { DAEMON_VERSION } from "./daemon-version.js";
export { CALL_OPERATIONS, type CallOperationName, connectOf, type DescriptorKey, type DescriptorSetting, defineProvider, descriptorProblems, dialImages, dialVolumes, dialVolumesRefusal,type HostCommand, ISOLATIONS, mountsOf, type ParkedConfiguration, type ProviderCalls, type ProviderDescriptor, type ProviderSecrets } from "./descriptor.js";
export { BOX_DEV_IMAGE, boxDevImageRef, boxImageRef, withConfiguredImage } from "./box-image.js";
export {
	AGENT37,
	AGENT37_BASE_TEMPLATE,
	BOXD,
	BOXD_DEFAULT_IMAGE,
	BROWSER_IMAGE,
	BROWSERBASE,
	DAYTONA,
	DAYTONA_DEFAULT_SNAPSHOT,
	DAYTONA_GPU_SNAPSHOT,
	type DaytonaGpuSnapshot,
	DESCRIPTORS,
	daytonaGpu,
	daytonaGpuSnapshot,
	DOCKER,
	E2B,
	GROUNDBOX,
	GROUNDBOX_OWN_IMAGE,
	KERNEL,
	LOCAL,
	MODAL,
	MORPH,
	ORGO,
	ORGO_BASE_IMAGE,
	PHONE_GROUPS,
	PHONE_HARNESS,
	PHONE_IMAGE,
	SMOLCLOUD,
} from "./descriptors/index.js";
// Types only: the phone ledger serve backs with its store. The provider itself loads through the registry.
export type { PhoneLedger, PhoneLedgerEntry } from "./phone-harness.js";
export {
	configurationOf,
	entryOf,
	gpuStartingImage,
	imageChoicesOf,
	imagesOf,
	type KindCapabilities,
	kindOf,
	kindServed,
	type ProviderEntry,
	PROVIDERS,
	imageChoice,
	selectingImage,
	serves,
	servingRefusals,
	startingImage,
	type TestConnection,
	type TestConnectionOptions,
} from "./kinds.js";
export { type ComputerSettingKind, SETTING_KIND_NAMES, SETTING_KINDS, type SettingKindSpec } from "./setting-kinds.js";
export { BUILT_IMAGE_PREFIX, builtImageName, type CallerImage, callerImageKey, IMAGE_ENV_FILE, IMAGE_SPEC_FIELDS, imageEnvStep, type ImageSpec, imageSpecDigest, imageSpecDockerfile, imageSpecIssues, imageSpecLayers, isImageSpec, keptImageSpec } from "./image-spec.js";
export { ISOLATION_NEEDS, ISOLATION_RANK, offerOf, offerRefusal, providerSizes, type RouteCandidates, routeComputer, type RouteOptions, type RoutePick, type RouteRequest, type RouteRow, type RouteSetting, type RouteSkip } from "./route.js";
export { asksSize, type ComputerSizes, type ProviderSizes, SIZED_KINDS, type SizedKind, type SizeAsk, type SizeBounds, type SizeCatalog, type SizeFit, type SizeGpu, type SizeType, sizeCatalog, sizeFit, sizeWords } from "./sizes.js";
export { ROUTE_TABLE } from "./route-table.js";
export * from "./conformance/index.js";
