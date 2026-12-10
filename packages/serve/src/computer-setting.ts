// An agent's computers, its settings for where its tools run (Settings → Computers): `computers: [{ kind, provider,
// image?, gpu?, persistent?, surface?, exec?, record?, needs?, volumes? }]` on its revision, at most one of each kind. kind
// is sandbox, desktop, phone or browser; provider names one of the computer providers (the computer package's kind
// registry); image names one the provider offers for the kind, and absent is the kind's default; a sandbox's gpu is
// { type, count }; persistent: true keeps the agent's own computer between its runs, where the configuration declares
// persistence. A desktop's or a phone's surface ("code" or "tools") is how the agent drives it, and exec: false gives the
// agent no shell and no program start on it (run-tools.ts); the owner's own computer calls keep everything. record: true
// makes each run a video of a desktop's, a phone's or a browser's screen (computer-record.ts).
//
// The shell kinds (sandbox, desktop, phone) are where the run's tools run: at most one of them, the run's computer, which
// its claim starts. A browser beside one never sets the place: it is the run's browser tool, which the runner's tool plane
// opens at its first call (the run's default browser, default-tools.ts, its provider the entry's). A browser alone is the
// run's computer, as before. An empty list is no computer. The v2 API's `place` is the run's computer's view, one to one
// where it can say it: {mode: "runner"} is no shell computer, and {mode: "sandbox", box: X} is a sandbox on X. Writing
// either sets both. A desktop, phone or browser computer leaves the run's folder on the runner, so its place reads runner.
import { type CallerImage, checkVolumes, configurationOf, imageSpecIssues, isImageSpec, PROVIDERS, serves, WORK } from "@parcha/agentrun-computer";
import { needsIssues } from "./computer-needs.js";
import { recorderMissing } from "./computer-record.js";
import type { InputIssue } from "./errors.js";
import { MAX_ASKED_NAME } from "./volume-owner.js";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The kinds of computer an agent can be given; none is an empty `computers`. */
export const COMPUTER_KINDS = ["none", "sandbox", "desktop", "phone", "browser"] as const;
export type ComputerKind = (typeof COMPUTER_KINDS)[number];

/** The kinds that hold the run's shell and set its place: a definition names at most one of them. */
export const SHELL_KINDS: readonly ComputerKind[] = ["sandbox", "desktop", "phone"];

/** A sandbox's GPUs: a type its provider declares (GET /v2/computers lists each provider's) and how many. */
export type GpuSetting = { readonly type: string; readonly count: number };

/** How an agent drives a desktop or a phone: "code", by scripts alone (codemode, or its harness's own code mode, whose
 *  nested calls reach computer_observe, computer_act and computer_screenshot, which are not listed); "tools", by those
 *  step tools, listed. The hand-over is listed in both; absent, as "tools" (run-tools.ts scriptsOnly). */
export const COMPUTER_SURFACES = ["code", "tools"] as const;
export type ComputerSurface = (typeof COMPUTER_SURFACES)[number];

/** The setting as a revision keeps it. `image`: one the provider's descriptor offers for the kind (Orgo's `windows`);
 *  absent, the kind's default; a sandbox's may be its own image by name, or a spec built for it, where its provider
 *  takes them (kinds.ts imageChoice). A sandbox may ask for GPUs; whether its provider gives them is the claim's check. A
 *  desktop or a phone may say its surface, and `exec: false`: the agent gets no shell and starts no program on it. */
export type ComputerSetting =
  | { readonly kind: "none" }
  | { readonly kind: "sandbox"; readonly provider: string; readonly image?: CallerImage; readonly gpu?: GpuSetting; readonly cpus?: number; readonly memory_mb?: number; readonly persistent?: boolean; readonly needs?: readonly string[]; readonly volumes?: Readonly<Record<string, string>> }
  | { readonly kind: "desktop"; readonly provider: string; readonly image?: string; readonly cpus?: number; readonly memory_mb?: number; readonly persistent?: boolean; readonly surface?: ComputerSurface; readonly exec?: boolean; readonly record?: boolean }
  | { readonly kind: "phone"; readonly provider: string; readonly image?: string; readonly persistent?: boolean; readonly surface?: ComputerSurface; readonly exec?: boolean; readonly record?: boolean }
  | { readonly kind: "browser"; readonly provider: string; readonly image?: string; readonly persistent?: boolean; readonly record?: boolean };

/** A GPU type's name as a setting keeps it: the vendor's own ("T4", "A100-80GB", "RTX-PRO-6000"); store/agent-body.ts
 *  keeps the same. */
const GPU_TYPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The GPUs a setting asks for, or undefined. */
export const gpuOf = (computer: { readonly kind: string; readonly gpu?: GpuSetting }): GpuSetting | undefined => (computer.kind === "sandbox" ? computer.gpu : undefined);

/**
 * What a computer of a kind other than none may say beside its kind and provider: the kinds that take it (absent: any),
 * and its own rule, the issues of a value that is wrong at `field`. The providers' offers are the server's, so only the
 * shape is checked here. A sandbox's gpu is { type, count } in the words the computer package's checkGpu uses; whether
 * its provider offers that type and count is the readiness check's and the claim's (resolve-computer.ts).
 */
const OPTIONAL: Readonly<Record<string, { readonly kinds?: readonly ComputerKind[]; check(value: unknown, field: string): InputIssue[] }>> = {
  // A name (one the provider offers for the kind, or a sandbox's own image where its provider takes one: GET
  // /computers/providers says which), or for a sandbox a spec its provider builds (image-spec.ts). The kind is checked
  // in computerIssues, as the spec is a sandbox's alone.
  image: {
    check: (value, field) => {
      if (isImageSpec(value)) return imageSpecIssues(value, field).map(({ field: at, message }) => ({ field: at, reason: "invalid", message }));
      return typeof value === "string" && value.trim() !== "" && value === value.trim() ? [] : [{ field, reason: "invalid", message: `${field} is the name of an image the provider offers for the kind (GET /computers lists them), with no spaces around it, or for a sandbox a spec to build: {from, build?, env?}` }];
    },
  },
  // An agent's own computer, kept between its runs (workspace/agent-computer.ts): true asks for it, where the provider's
  // configuration keeps one (persistenceIssues); false or absent is a fresh computer for each run.
  persistent: {
    check: (value, field) => (typeof value === "boolean" ? [] : [{ field, reason: "wrong_type", message: `${field} is true (this agent keeps its own computer between runs) or false (a fresh one for each run)` }]),
  },
  // How the agent drives its desktop or phone (run-tools.ts scriptsOnly): by scripts alone, or by the step tools.
  surface: {
    kinds: ["desktop", "phone"],
    check: (value, field) => ((COMPUTER_SURFACES as readonly unknown[]).includes(value) ? [] : [{ field, reason: "not_an_option", message: `${field} is "code" (the agent drives the computer by codemode scripts alone) or "tools" (by its step tools, listed); absent, as "tools"` }]),
  },
  // false: the agent's computer runs no program of its own (run-tools.ts runHands): no shell, no processes, no bash.
  exec: {
    kinds: ["desktop", "phone"],
    check: (value, field) => (typeof value === "boolean" ? [] : [{ field, reason: "wrong_type", message: `${field} is false (the agent gets no shell and starts no program on its computer) or true (as absent)` }]),
  },
  // true: each run's video of the screen (computer-record.ts), made with this server's ffmpeg, so a server without one
  // refuses it here.
  record: {
    kinds: ["desktop", "phone", "browser"],
    check: (value, field) => {
      if (typeof value !== "boolean") return [{ field, reason: "wrong_type", message: `${field} is true (each run records a video of the computer's screen) or false (as absent)` }];
      const missing = value ? recorderMissing() : undefined;
      return missing ? [{ field, reason: "not_allowed", message: `${field} needs ffmpeg, which records the video: ${missing}`, fix: `Install ffmpeg on this server's PATH (Debian: apt install ffmpeg), or remove ${field}.` }] : [];
    },
  },
  gpu: {
    kinds: ["sandbox"],
    check: (gpu, field) => {
      if (!isObject(gpu) || Object.keys(gpu).some((key) => key !== "type" && key !== "count")) return [{ field, reason: "wrong_type", message: "gpu is { type, count }: a GPU type this provider declares, and how many" }];
      if (typeof gpu.type !== "string" || gpu.type === "") return [{ field: `${field}.type`, reason: "missing", message: "gpu.type is a GPU type the provider declares (GET /v2/computers lists each provider's)" }];
      if (!GPU_TYPE.test(gpu.type)) return [{ field: `${field}.type`, reason: "wrong_type", message: `gpu.type ${JSON.stringify(gpu.type)} is not a GPU type name: letters, digits, dots, underscores and dashes, as GET /v2/computers lists each provider's` }];
      if (!Number.isSafeInteger(gpu.count) || (gpu.count as number) < 1) return [{ field: `${field}.count`, reason: "wrong_type", message: `gpu.count ${JSON.stringify(gpu.count)} is not a whole number from 1` }];
      return [];
    },
  },
  // A sandbox's or a desktop's size, as its provider's create takes it (its catalog: the computer package's
  // providerSizes): its CPUs and its memory in MiB. Whether its provider gives that size is the claim's check
  // (resolve-computer.ts) and the provider's own (its check()).
  cpus: {
    kinds: ["sandbox", "desktop"],
    check: (value, field) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? [] : [{ field, reason: "wrong_type", message: `${field} is a number of CPUs above 0, one the provider's sizes give (GET /v2/computers/providers lists them)` }]),
  },
  memory_mb: {
    kinds: ["sandbox", "desktop"],
    check: (value, field) => (Number.isSafeInteger(value) && (value as number) > 0 ? [] : [{ field, reason: "wrong_type", message: `${field} is a whole number of MiB above 0, one the provider's sizes give (GET /v2/computers/providers lists them)` }]),
  },
  // The programs the sandbox must have on its PATH (computer-needs.ts): checked in the box at each claim, before the
  // run's first model request; a box that lacks one ends the run in words. It says what the box holds, never its image.
  needs: {
    kinds: ["sandbox"],
    check: needsIssues,
  },
  // Named volumes of the provider's account, by the absolute path each is mounted at: made where missing, kept after
  // the computer (the computer package's checkVolumes: the paths and names it takes, each name MAX_ASKED_NAME characters
  // at most, volume-owner.ts). Whether the provider mounts them is the claim's check (resolve-computer.ts).
  volumes: {
    kinds: ["sandbox"],
    check: (value, field) => checkVolumes(value, { volumes: { via: "" } }, WORK, MAX_ASKED_NAME).map(({ message }) => ({ field, reason: "invalid", message })),
  },
};

/** The fields a computer of `kind` may set beside its kind and provider, in OPTIONAL's order: none for kind none. */
export const kindSettings = (kind: ComputerKind): string[] =>
  kind === "none" ? [] : Object.entries(OPTIONAL).filter(([, { kinds }]) => kinds === undefined || kinds.includes(kind)).map(([key]) => key);

/** Whether a run of a kind can record its screen on this server (GET /v2/computers' `record`), and why not, in words. */
export type RecordView = { available: true } | { available: false; why: string };

/** Whether a run of `kind` can record its screen here: the kind takes record (OPTIONAL's record.kinds) and ffmpeg is on
 *  `path` (recorderMissing, the server's PATH now when absent), as a save of record: true is checked. */
export function recordOf(kind: ComputerKind, path: string | undefined = process.env.PATH): RecordView {
  const kinds = OPTIONAL.record!.kinds!;
  if (!kinds.includes(kind)) {
    const recorders = kinds.map((one) => `a ${one}`);
    return { available: false, why: kind === "none" ? "with no computer, there is no screen to record" : `a ${kind} has no screen to record (${recorders.slice(0, -1).join(", ")} or ${recorders.at(-1)} does)` };
  }
  const missing = recorderMissing(path);
  return missing ? { available: false, why: missing } : { available: true };
}

/** A place as the v2 API names it. */
export type PlaceView = { mode: "runner" } | { mode: "sandbox"; box: string };

/** The place the setting reads as: sandbox on its provider, else the runner (no computer holds the run's folder). */
export const placeOfComputer = (computer: ComputerSetting): PlaceView => (computer.kind === "sandbox" ? { mode: "sandbox", box: computer.provider } : { mode: "runner" });

/** The setting a place says: runner is no computer, a sandbox place a sandbox on its box. */
export const computerOfPlace = (place: PlaceView): ComputerSetting => (place.mode === "sandbox" ? { kind: "sandbox", provider: place.box } : { kind: "none" });

/** Whether two settings are the one setting: the same kind and provider, and the same of each optional field. */
export const sameComputer = (a: ComputerSetting, b: ComputerSetting): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === "none" || b.kind === "none") return true;
  const one = a as Readonly<Record<string, unknown>>;
  const other = b as Readonly<Record<string, unknown>>;
  return a.provider === b.provider && Object.keys(OPTIONAL).every((key) => JSON.stringify(one[key]) === JSON.stringify(other[key]));
};

/** What is wrong with `value` as a computer setting, at `field`: its shape only (the providers are the server's). */
export function computerIssues(value: unknown, field: string): InputIssue[] {
  const bad = (reason: string, message: string, fix?: string): InputIssue[] => [{ field, reason, message, ...(fix ? { fix } : {}) }];
  const keeps = ["kind", "provider", ...Object.keys(OPTIONAL)];
  if (!isObject(value)) return bad("wrong_type", `${field} is an object: {kind}, or {kind, provider}, with ${Object.keys(OPTIONAL).join(" and ")} where its kind takes them`);
  const extra = Object.keys(value).filter((key) => !keeps.includes(key));
  if (extra.length) return bad("not_allowed", `${field} keeps only ${keeps.join(", ")}, not ${extra.join(" or ")}`, `Remove ${extra.map((key) => `${field}.${key}`).join(" and ")}.`);
  if (typeof value.kind !== "string" || !(COMPUTER_KINDS as readonly string[]).includes(value.kind)) return bad(value.kind === undefined ? "missing" : "not_an_option", `${field}.kind is one of ${COMPUTER_KINDS.join(", ")}`);
  const kind = value.kind as ComputerKind;
  for (const [key, { kinds }] of Object.entries(OPTIONAL)) {
    if (value[key] !== undefined && kinds !== undefined && !kinds.includes(kind)) return bad("not_allowed", `only a ${kinds.join(" or ")} computer takes a ${key}, not a ${kind} one`, `Remove ${field}.${key}.`);
  }
  if (kind === "none") {
    const named = keeps.filter((key) => key !== "kind" && value[key] !== undefined);
    return named.length === 0 ? [] : bad("not_allowed", `no computer names no ${named.join(" or ")}`, `Remove ${named.map((key) => `${field}.${key}`).join(" and ")}.`);
  }
  if (typeof value.provider !== "string" || value.provider === "") return bad("missing", `a ${kind} computer names its provider (Settings → Computers lists them)`);
  if (isImageSpec(value.image) && kind !== "sandbox") return bad("not_allowed", `only a sandbox computer starts from an image built from a spec, not a ${kind} one`, `Give ${field}.image an image's name.`);
  const issues = Object.entries(OPTIONAL).flatMap(([key, { check }]) => (value[key] === undefined ? [] : check(value[key], `${field}.${key}`)));
  if (issues.length > 0 || value.persistent !== true) return issues;
  if (isImageSpec(value.image)) return [{ field: `${field}.persistent`, reason: "not_allowed", message: "an agent's own computer, kept between its runs, starts from its provider's images, not one built from a spec", fix: `Remove ${field}.persistent, or give ${field}.image an image the provider offers.` }];
  return persistenceIssues(kind, value.provider, typeof value.image === "string" ? value.image : undefined, `${field}.persistent`);
}

/**
 * Why `persistent: true` is refused, at `field`: the configuration the setting selects keeps no computer for an agent.
 * Read from the computer package's registry, each configuration's declared persistence (kinds.test holds it equal to the
 * built provider's), so a save needs no vendor call. A provider the registry does not list (a --faux one, or one the
 * readiness check names as unknown) is left to the claim's refusal.
 */
function persistenceIssues(kind: Exclude<ComputerKind, "none">, provider: string, image: string | undefined, field: string): InputIssue[] {
  const entry = PROVIDERS.find((one) => one.id === provider);
  if (!entry) return [];
  const configuration = configurationOf(entry.capabilities.filter((one) => serves(one, kind)), image, entry.defaultImage?.[kind]);
  if (!configuration || configuration.persistence !== undefined) return [];
  return [{
    field,
    reason: "not_allowed",
    message: `${entry.label}'s ${image === undefined ? "default" : JSON.stringify(image)} ${kind} keeps no computer for an agent between runs: it declares no persistence`,
    fix: `Remove ${field}, or pick a computer that keeps one (GET /v2/computers shows which do).`,
  }];
}

/** The run's computer of a definition's list: its shell kind's entry, else a browser alone, else none. A browser beside
 *  a shell is the run's browser tool (browserBeside), never its computer. */
export const computerOfList = (computers: readonly ComputerSetting[]): ComputerSetting =>
  computers.find((one) => SHELL_KINDS.includes(one.kind)) ?? (computers.length === 1 && computers[0]!.kind === "browser" ? computers[0]! : { kind: "none" });

/** The browser a definition names beside its shell computer, or undefined: the run's browser tool, opened by the tool
 *  plane on its provider (`auto`: the plane's own order), granted at the run's start as the default browser is. */
export function browserBeside(definition: Definition): { readonly provider: string } | undefined {
  const list = Array.isArray(definition.computers) ? (definition.computers as readonly ComputerSetting[]) : [];
  const browser = list.find((one) => one.kind === "browser");
  return browser && list.some((one) => SHELL_KINDS.includes(one.kind)) ? { provider: (browser as { provider: string }).provider } : undefined;
}

/** A body's tool settings with the provider of the browser it names beside its shell (browserBeside) as the browser's
 *  pick, the one place a definition says it (validate.ts refuses tool_settings.browser.provider beside it): what the tool
 *  plane resolves the run's browser from (tools.ts toolingOf, default-tools.ts, runnable.ts). `auto` picks nothing. */
export function withBrowserPick<T>(toolSettings: T, definition: Definition): T {
  const beside = browserBeside(definition);
  if (!beside || beside.provider === "auto") return toolSettings;
  const own = (isObject(toolSettings) ? toolSettings : {}) as Record<string, unknown>;
  return { ...own, browser: { ...(isObject(own.browser) ? own.browser : {}), provider: beside.provider } } as T;
}

/** The run's computer a definition's `computers` says (computerOfList), or undefined where it names none (a place
 *  alone, or neither). */
export const computerOfDefinition = (definition: Definition): ComputerSetting | undefined => (Array.isArray(definition.computers) ? computerOfList(definition.computers as ComputerSetting[]) : undefined);

/** The list a place says: a sandbox on its box, or none. */
export const computersOfPlace = (place: PlaceView): ComputerSetting[] => (place.mode === "sandbox" ? [{ kind: "sandbox", provider: place.box }] : []);

/** Why a stored revision body does not run here, or undefined for any other. One that keeps `computer`, the single
 *  computer before `computers`: this server reads no `computer`, so a run of it would start without its computer's
 *  image, GPUs, size or exec setting. One whose `computers` names a computer of kind none (no save writes one:
 *  computersIssues): its run would have no computer and drop what that entry says, its needs say. Saving the agent
 *  again with `computers` runs it. */
export function computerKeptBefore(body: unknown): string | undefined {
  if (!isObject(body)) return undefined;
  if (Array.isArray(body.computers)) {
    const none = body.computers.find((one) => isObject(one) && one.kind === "none") as Record<string, unknown> | undefined;
    if (!none) return undefined;
    const said = Object.keys(none).filter((key) => key !== "kind");
    return `This agent's revision names a computer of kind none in \`computers\`${said.length ? `, with ${said.join(" and ")}` : ""}, which no run keeps: save the agent again with \`computers: []\` for no computer, or a sandbox for what it needs, to run it.`;
  }
  if (body.computer === undefined) return undefined;
  return "This agent's revision was saved with `computer`, which this server no longer reads: save the agent again with `computers` (a list: [{kind, provider, ...}], or [] for none) to run it.";
}

/** What settingOfDefinition reads of a definition or a stored revision body. */
export type Definition = { computers?: unknown; place?: unknown };

/** The run's computer, its place and the list a definition says, from `computers` or `place` (both: they must agree),
 *  or undefined when it says neither. Each is checked already (computersIssues, placeIssues). */
export function settingOfDefinition(definition: Definition): { computer: ComputerSetting; place: PlaceView; computers: readonly ComputerSetting[] } | undefined {
  if (Array.isArray(definition.computers)) {
    const computers = definition.computers as readonly ComputerSetting[];
    const computer = computerOfList(computers);
    return { computer, place: placeOfComputer(computer), computers };
  }
  if (isObject(definition.place)) {
    const place = definition.place as PlaceView;
    return { computer: computerOfPlace(place), place, computers: computersOfPlace(place) };
  }
  return undefined;
}

/** What is wrong with `value` as a definition's computers, at `field`: a list of computers (computerIssues), none of kind
 *  none (an empty list is no computer), at most one of each kind and one shell kind; beside a shell, a browser names
 *  its provider alone (the run's browser tool, which keeps no image, persistence or recording of its own). */
export function computersIssues(value: unknown, field: string): InputIssue[] {
  if (!Array.isArray(value)) return [{ field, reason: "wrong_type", message: `${field} is a list of computers, at most one of each kind: [] for none, [{kind: "sandbox", provider}], or a sandbox, desktop or phone and a browser beside it` }];
  const each = value.flatMap((one, index) => (isObject(one) && one.kind === "none" ? [{ field: `${field}[${index}].kind`, reason: "not_an_option", message: `${field} names no computer of kind none: an empty list is no computer`, fix: `Remove ${field}[${index}].` }] : computerIssues(one, `${field}[${index}]`)));
  if (each.length) return each;
  const kinds = (value as ComputerSetting[]).map((one) => one.kind);
  const twice = kinds.find((kind, index) => kinds.indexOf(kind) !== index);
  if (twice) return [{ field, reason: "not_allowed", message: `${field} names a ${twice} twice: at most one of each kind`, fix: `Keep one ${twice} in ${field}.` }];
  const shells = kinds.filter((kind) => SHELL_KINDS.includes(kind));
  if (shells.length > 1) return [{ field, reason: "not_allowed", message: `${field} names a ${shells.join(" and a ")}: a run has one computer for its shell (a sandbox, a desktop or a phone), with a browser beside it`, fix: `Keep one of ${shells.join(", ")} in ${field}.` }];
  const index = kinds.indexOf("browser");
  if (index < 0 || shells.length === 0) return [];
  const extra = Object.keys(value[index] as object).filter((key) => key !== "kind" && key !== "provider");
  return extra.length ? [{ field: `${field}[${index}]`, reason: "not_allowed", message: `a browser beside a ${shells[0]} is the run's browser tool, which takes its provider alone, not ${extra.join(" or ")}`, fix: `Remove ${extra.map((key) => `${field}[${index}].${key}`).join(" and ")}.` }] : [];
}

/** Why `computers` and `place`, both given, are not one setting, at `field`; none when they agree. */
export function settingConflict(computers: unknown, place: unknown, field: string): InputIssue[] {
  if (!Array.isArray(computers) || !isObject(place) || computersIssues(computers, `${field}.computers`).length) return [];
  // A place says a kind and a provider only: a computer's image or GPUs are not ones it can contradict.
  const said = computerOfPlace(place as PlaceView);
  const computer = computerOfList(computers as ComputerSetting[]);
  const { kind, provider } = computer as { kind: ComputerSetting["kind"]; provider?: string };
  if (sameComputer((kind === "none" ? { kind } : { kind, provider }) as ComputerSetting, said)) return [];
  return [{ field: `${field}.place`, reason: "invalid", message: "computers and place say two settings: give one (place is the run's computer's v2 view)", fix: `Remove ${field}.place, or make it ${JSON.stringify(placeOfComputer(computer))}.` }];
}
