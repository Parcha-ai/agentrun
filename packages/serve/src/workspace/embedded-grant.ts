import { createHash } from "node:crypto";
import { embeddedHelloProblem, helloProblem, type HelloResult } from "@parcha/agentrun-computer";
import type { PairedComputerRow } from "../store/index.js";
import { WORKSPACE } from "../workspace-scope.js";
import { pairedOf } from "./attached-computers.js";

export interface EmbeddedGrant {
  readonly workspace: string;
  readonly computer: string;
  /** Absent only on the original single grant. Its pairing hash and operator-pairing rules are unchanged. */
  readonly profile?: "board.v1" | "thermometer.v1";
}
export type EmbeddedGrants = readonly EmbeddedGrant[];

function grantOf(value: unknown, plural: boolean): EmbeddedGrant | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== (plural ? 3 : 2) ||
      !Object.hasOwn(value, "workspace") || !Object.hasOwn(value, "computer")) return;
  const { workspace, computer, profile } = value as Record<string, unknown>;
  if (typeof workspace !== "string" || !WORKSPACE.test(workspace)) return;
  if (typeof computer !== "string" || !/^cmp-[abcdefghijkmnpqrstuvwxyz23456789]{16}$/.test(computer)) return;
  if (!plural) return { workspace, computer };
  if (Object.hasOwn(value, "profile") && (profile === "board.v1" || profile === "thermometer.v1")) return { workspace, computer, profile };
}

export function embeddedGrantFrom(text: string | undefined): EmbeddedGrant | undefined {
  if (!text || text.length > 1024 || text.indexOf(",") !== text.lastIndexOf(",")) return;
  try { return grantOf(JSON.parse(text), false); } catch { return; }
}

/** The installation and runner read the same operator-only setting. Never accept a partial list. */
export function embeddedGrantsFrom(env: NodeJS.ProcessEnv): EmbeddedGrants | undefined {
  const single = env.AGENTRUN_EMBEDDED_GRANT;
  const list = env.AGENTRUN_EMBEDDED_GRANTS;
  if (list === undefined) {
    const grant = embeddedGrantFrom(single);
    return grant ? [grant] : undefined;
  }
  if (single !== undefined || list.length > 16 * 1024) return;
  try {
    const values: unknown = JSON.parse(list);
    if (!Array.isArray(values) || !values.length || values.length > 16) return;
    // No accepted string contains a comma. Each three-field object and each array separator
    // must be accounted for, including duplicate properties JSON.parse would collapse.
    if (list.split(",").length !== 3 * values.length) return;
    const grants: EmbeddedGrant[] = [];
    for (const value of values) {
      const grant = grantOf(value, true);
      if (!grant || grants.some((other) => other.computer === grant.computer)) return;
      grants.push(grant);
    }
    return grants;
  } catch { return; }
}

const RESERVED = "embedded-";
export const reservedPairing = (row: PairedComputerRow): boolean => row.pairingId.startsWith(RESERVED);

export function embeddedPairingId(grant: EmbeddedGrant): string {
  const fields = [grant.workspace, grant.computer];
  if (grant.profile) fields.push(grant.profile);
  return RESERVED + createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

/** Reassigning an id to another workspace or profile cannot carry over a retirement. */
export function retiredReservation(grant: EmbeddedGrant, row: PairedComputerRow): boolean {
  return row.revokedAt !== null && row.pairingId === embeddedPairingId(grant);
}

/** Profiles are selected by the reservation. A driver's labels cannot choose a profile. */
export function matchesProfile(hello: HelloResult, profile: EmbeddedGrant["profile"]): boolean {
  if (hello.kind !== "embedded" || hello.protocol !== "0.3" ||
      !Array.isArray(hello.groups) || hello.groups.length !== 1) return false;
  const board = hello.os === "esp-idf" && hello.arch === "xtensa";
  if (profile === "thermometer.v1") {
    const bridge = ["linux", "macos", "windows"].includes(hello.os) && ["x64", "arm64", "arm", "ia32"].includes(hello.arch);
    return (board || bridge) && Object.keys(hello).length === 8 && hello.version === "0.3.0" && hello.groups[0] === "events" &&
      hello.device?.maker === "Lab" && hello.device.model === "Thermometer" && Object.keys(hello.device).length === 2 &&
      hello.features?.["events.temperature_f"] === true && Object.keys(hello.features).length === 1;
  }
  return board && hello.groups[0] === "wasm" && hello.device?.maker === "M5Stack" &&
    hello.device.model === "StackChan K151" && hello.features?.["wasm.named"] === true && hello.features["wasm.mic_event"] === true;
}

/** Only an active pairing in its original reservation. Legacy operator pairings still require a Wasm driver. */
export function grantedDevice(grants: EmbeddedGrants | undefined, row: PairedComputerRow | undefined): EmbeddedGrant | undefined {
  if (!row || row.revokedAt !== null) return;
  const grant = grants?.find((item) => item.computer === row.id);
  if (!grant) return;
  const { hello } = pairedOf(row);
  if (grant.profile || reservedPairing(row)) {
    return row.pairingId === embeddedPairingId(grant) && matchesProfile(hello, grant.profile) ? grant : undefined;
  }
  if (hello.kind === "embedded" && typeof hello.protocol === "string" && Array.isArray(hello.groups) &&
      hello.groups[0] === "wasm" && !helloProblem(hello.protocol, "server") && !embeddedHelloProblem(hello)) return grant;
}

/** Assignment is a separate permission. Event-only devices never enter computer resolution. */
export function grantsEmbedded(grants: EmbeddedGrants | undefined, workspace: string | null | undefined, setting: { kind: string; provider: string }): boolean {
  return setting.kind === "embedded" && !!grants?.some((grant) =>
    grant.workspace === workspace && setting.provider === grant.computer && grant.profile !== "thermometer.v1");
}
