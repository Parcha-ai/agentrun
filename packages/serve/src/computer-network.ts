// Discovery and the runner select the same network. This is a projection of the server's setting,
// never an input to a held start. The provider can narrow it, or manage its own open network.
import type { ComputerSpec } from "@parcha/agentrun-computer";
import { networkConflict, vendorNetworkOnly } from "./workspace/resolve-computer.js";

/** A refused network must stop a claim even when a failed attachment would normally start a replacement. */
export class NetworkRefused extends Error {
  readonly code = "computer_unavailable";
}

type Allow = "none" | readonly string[];
export type NetworkPolicy =
  | { mode: "unknown" }
  | { mode: "allow"; managed_by: "server"; hosts: string[] }
  | { mode: "none"; managed_by: "server" }
  | { mode: "open"; managed_by: "server" | "vendor" };

/** Undefined when the provider cannot enforce the requested restriction. */
export function claimNetwork(kind: string, forms: readonly string[] | undefined, allow: Allow, explicit: boolean): ComputerSpec["network"] | undefined {
  if (networkConflict(forms, allow, explicit)) return undefined;
  if (vendorNetworkOnly(forms)) return "open";
  if (allow === "none") return "none";
  if (!explicit && forms?.includes("open") && (kind === "desktop" || (kind === "browser" && forms.includes("allow")))) return "open";
  return forms?.includes("none") && !forms.includes("allow") ? "none" : { allow: [...allow] };
}

export function networkPolicy(kind: string, entry: { network?: readonly string[] } | undefined, allow: Allow | undefined, explicit: boolean): NetworkPolicy {
  if (!entry) return { mode: "unknown" };
  const forms = entry.network;
  if (allow === undefined) return { mode: "unknown" };
  const network = claimNetwork(kind, forms, allow, explicit);
  if (network === undefined) return { mode: "unknown" };
  const mode = typeof network === "object" ? "allow" : network;
  return savedNetwork(vendorNetworkOnly(forms) ? "vendor" : mode, allow);
}

/** Only the disposition needs a new field. The launch already stores the original box_allow list. */
export type HeldNetwork = "allow" | "none" | "open" | "vendor";
export function savedNetwork(mode: HeldNetwork | undefined, allow: Allow | undefined): NetworkPolicy {
  if (mode === "vendor") return { mode: "open", managed_by: "vendor" };
  if (mode === "none" || mode === "open") return { mode, managed_by: "server" };
  if (mode === "allow" && allow !== undefined && allow !== "none") return { mode, managed_by: "server", hosts: [...allow].sort() };
  return { mode: "unknown" };
}
