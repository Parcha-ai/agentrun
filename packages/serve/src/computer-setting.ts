// An agent's computer, its one setting for where its tools run (Settings → Computers): `computer: { kind, provider?,
// image?, gpu?, persistent?, surface?, exec?, record?, needs?, volumes?, keep_minutes? }` on its revision. kind is none, sandbox, desktop, phone, browser or embedded;
// provider names one of the computer providers (the computer package's kind registry), and is absent for none; image
// names one the provider offers for the kind, and absent is the kind's default; a sandbox's gpu is { type, count };
// persistent: true keeps the agent's own computer between its runs, where the configuration declares persistence. A
// desktop's or a phone's surface ("code" or "tools") is how the agent drives it, and exec: false gives the agent no
// shell and no program start on it (run-tools.ts); the owner's own computer calls keep everything. record: true makes
// each run a video of a desktop's, a phone's or a browser's screen (computer-record.ts). The v2 API's `place` is this
// setting's view, one to one where it can say it: {mode: "runner"} is {kind: "none"}, and {mode: "sandbox", box: X} is
// {kind: "sandbox", provider: X}. Writing either sets both. A desktop, phone, browser or embedded computer leaves the run's folder
// on the runner, so its place reads runner.
import { type CallerImage, checkVolumes, configurationOf, imageSpecIssues, isImageSpec, PROVIDERS, serves, WORK } from "@parcha/agentrun-computer";
import { needsIssues } from "./computer-needs.js";
import { recorderMissing } from "./computer-record.js";
import type { InputIssue } from "./errors.js";
import { MAX_ASKED_NAME } from "./volume-owner.js";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The kinds of computer an agent can be given. */
export const COMPUTER_KINDS = ["none", "sandbox", "desktop", "phone", "browser", "embedded"] as const;
export type ComputerKind = (typeof COMPUTER_KINDS)[number];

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
  | { readonly kind: "sandbox"; readonly provider: string; readonly image?: CallerImage; readonly gpu?: GpuSetting; readonly cpus?: number; readonly memory_mb?: number; readonly persistent?: boolean; readonly needs?: readonly string[]; readonly volumes?: Readonly<Record<string, string>>; readonly keep_minutes?: number }
  | { readonly kind: "desktop"; readonly provider: string; readonly image?: string; readonly cpus?: number; readonly memory_mb?: number; readonly persistent?: boolean; readonly surface?: ComputerSurface; readonly exec?: boolean; readonly record?: boolean; readonly keep_minutes?: number }
  | { readonly kind: "phone"; readonly provider: string; readonly image?: string; readonly persistent?: boolean; readonly surface?: ComputerSurface; readonly exec?: boolean; readonly record?: boolean; readonly keep_minutes?: number }
  | { readonly kind: "browser"; readonly provider: string; readonly image?: string; readonly persistent?: boolean; readonly record?: boolean }
  | { readonly kind: "embedded"; readonly provider: string; readonly image?: string; readonly persistent?: false };

/** A GPU type's name as a setting keeps it: the vendor's own ("T4", "A100-80GB", "RTX-PRO-6000"); store/agent-body.ts
 *  keeps the same. */
const GPU_TYPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The most minutes a computer is kept after a turn (`keep_minutes`): as long as a waiting run's is (computer-kept.ts
 *  KEEP_MS). Its own number here, as that module loads the computer code, which loads this file. */
export const MAX_KEEP_MINUTES = 10;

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
  // Whole minutes the computer is kept after a turn's end or a person's stop, for the run's next message, as a waiting
  // run's is (workspace/computer-kept.ts), and at most as long. Absent: it goes at the turn's end.
  keep_minutes: {
    kinds: ["sandbox", "desktop", "phone"],
    check: (value, field) => (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_KEEP_MINUTES ? [] : [{ field, reason: "wrong_type", message: `${field} is a whole number of minutes from 1 to ${MAX_KEEP_MINUTES}: how long the computer is kept after a turn for the run's next message; absent, it goes at the turn's end` }]),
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
    return { available: false, why: kind === "none" ? "with no computer, there is no screen to record" : `${kind === "embedded" ? "an embedded computer" : `a ${kind}`} has no screen to record (${recorders.slice(0, -1).join(", ")} or ${recorders.at(-1)} does)` };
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
  // Its own form and fix, so explain() suggests no setting of another kind ({"kind":"none"} drops the computer). The
  // provider is a placeholder: which providers a server offers is the server's, not this shape check's.
  if (typeof value.provider !== "string" || value.provider === "") return bad("missing", `a ${kind} computer names its provider (Settings → Computers lists them): ${JSON.stringify({ kind, provider: "<provider id>" })}`, `Add ${field}.provider, a ${kind} provider's id.`);
  if (kind === "embedded" && value.persistent === true) return bad("not_allowed", "an embedded computer is held for one run at a time");
  if (isImageSpec(value.image) && kind !== "sandbox") return bad("not_allowed", `only a sandbox computer starts from an image built from a spec, not a ${kind} one`, `Give ${field}.image an image's name.`);
  const issues = Object.entries(OPTIONAL).flatMap(([key, { check }]) => (value[key] === undefined ? [] : check(value[key], `${field}.${key}`)));
  if (issues.length > 0 || value.persistent !== true) return issues;
  if (value.keep_minutes !== undefined) return [{ field: `${field}.keep_minutes`, reason: "not_allowed", message: "an agent's own computer is kept between its runs anyway", fix: `Remove ${field}.keep_minutes, or ${field}.persistent.` }];
  if (isImageSpec(value.image)) return [{ field: `${field}.persistent`, reason: "not_allowed", message: "an agent's own computer, kept between its runs, starts from its provider's images, not one built from a spec", fix: `Remove ${field}.persistent, or give ${field}.image an image the provider offers.` }];
  return persistenceIssues(kind, value.provider, typeof value.image === "string" ? value.image : undefined, `${field}.persistent`);
}

/**
 * Whether this server keeps an agent's own computer of `kind` on a configuration: the configuration declares persistence,
 * and the kind is not a sandbox. A sandbox's shell works in the run's folder, mounted for that run alone, and an agent's
 * own computer outlives the run: a kept sandbox would have no folder of the run it serves, so none is kept until a sandbox
 * can take each run's folder in turn. GET /computers' `persistent` (computers.ts) and the save's check read this one rule.
 */
export const keptHere = (kind: Exclude<ComputerKind, "none">, configuration: { readonly persistence?: unknown }): boolean =>
  configuration.persistence !== undefined && kind !== "sandbox";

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
  if (!configuration) return [];
  // A sandbox whose provider keeps one is still not kept here (keptHere).
  if (configuration.persistence !== undefined && !keptHere(kind, configuration)) {
    return [{
      field,
      reason: "not_allowed",
      message: `${entry.label}'s ${kind} is not kept for an agent here yet: each run's folder is mounted on a sandbox for that run alone`,
      fix: `Remove ${field}: the run gets its own ${kind}, parked while it waits.`,
    }];
  }
  if (keptHere(kind, configuration)) return [];
  return [{
    field,
    reason: "not_allowed",
    message: `${entry.label}'s ${image === undefined ? "default" : JSON.stringify(image)} ${kind} keeps no computer for an agent between runs: it declares no persistence`,
    fix: `Remove ${field}, or pick a computer that keeps one (GET /v2/computers shows which do).`,
  }];
}

/** The setting and its place a definition says, from `computer` or `place` (both: they must agree), or undefined when
 *  it says neither. Each is checked already (computerIssues, placeIssues). */
/** What settingOfDefinition reads of a definition or a stored revision body. */
export type Definition = { computer?: unknown; place?: unknown };
export function settingOfDefinition(definition: Definition): { computer: ComputerSetting; place: PlaceView } | undefined {
  if (isObject(definition.computer)) {
    const computer = definition.computer as ComputerSetting;
    return { computer, place: placeOfComputer(computer) };
  }
  if (isObject(definition.place)) {
    const place = definition.place as PlaceView;
    return { computer: computerOfPlace(place), place };
  }
  return undefined;
}

/** Why `computer` and `place`, both given, are not one setting, at `field`; none when they agree. */
export function settingConflict(computer: unknown, place: unknown, field: string): InputIssue[] {
  if (!isObject(computer) || !isObject(place) || computerIssues(computer, `${field}.computer`).length) return [];
  // A place says a kind and a provider only: a computer's image or GPUs are not ones it can contradict.
  const said = computerOfPlace(place as PlaceView);
  const { kind, provider } = computer as { kind: ComputerSetting["kind"]; provider?: string };
  // The board runs the guest. Its run folder stays on the runner, as the revision read reports.
  if (kind === "embedded" && place.mode === "runner" && Object.keys(place).length === 1) return [];
  if (sameComputer((kind === "none" ? { kind } : { kind, provider }) as ComputerSetting, said)) return [];
  return [{ field: `${field}.place`, reason: "invalid", message: "computer and place say two settings: give one (place is computer's v2 view)", fix: `Remove ${field}.place, or make it ${JSON.stringify(placeOfComputer(computer as ComputerSetting))}.` }];
}
