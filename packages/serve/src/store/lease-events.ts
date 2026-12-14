// Decisions over a trusted store observation. The caller supplies time and fresh claim,
// provider and demand evidence. Only a write proposal needs a revision comparison.
import type { LeaseStore } from "./computer-leases.js";

type Match = Parameters<LeaseStore["moveComputerLease"]>[1];
type Claim = { role: "claim"; id: string; run: string; start: number; epoch: number };
type Actor = Claim | { role: "janitor" | "purge"; id: string };
type Pin = { runner: string; incarnation: string; provider: string; kind: string; folder: string };
type State = "held" | "kept" | "left" | "taking" | "ending" | "ended" | "unheld" | "releasing" | "deleting" | "owed" | "revoking" | "retired";
type Receipt = { revision: number; result: "ok" | "failed" | "unknown"; revoked?: boolean; reason?: string };
type Facts = {
  actor?: Actor; generation?: string; disk?: string; pin?: Pin; receipt?: Receipt;
  ref?: string; detach?: "detached" | "uncertain"; reason?: string;
  epoch?: number; leftAt?: number;
};
type Lease = { state: State; record: Facts; deadlineMs: number | null };
type Observation = Match & ((Lease & { revision: number }) | { revision: null });
// Run ids can be reused after purge. Epochs only order debt within one incarnation.
type Mount = { start: number; disk: string };
export const mountResource = ({ start, disk }: Mount): string => JSON.stringify([start, disk]);

type Event =
  | { type: "register"; generation: string; confirmed: boolean; fresh?: boolean; disk?: string }
  | { type: "park"; eligible: boolean; pin?: Pin; until: number }
  | { type: "leave"; eligible: boolean; pin: Pin }
  | { type: "take"; pin?: Pin; local: boolean }
  | { type: "end"; cause: "terminal" | "due" | "older" | "discovered" | "retry"; generation: string; eligible: boolean; until: number; disk?: string }
  | { type: "acquire"; available: boolean; reconciled?: boolean }
  | { type: "confirm"; ref: string }
  | { type: "release" }
  | { type: "delete"; ref: string; wanted: boolean; checked: boolean }
  | (Mount & { type: "owe"; epoch: number })
  | { type: "revoke"; until: number; checked: boolean }
  | (Mount & { type: "expire"; epoch: number; proven: boolean })
  | ({ type: "ack"; key: Match["key"] } & Receipt);

type Refusal = "wrong_actor" | "invalid_transition" | "stale_claim" | "wrong_generation" | "affinity_mismatch"
  | "protected" | "wanted" | "stale_intent" | "unconfirmed" | "wrong_key";
type Decision = { kind: Refusal | "unchanged" } | { kind: "write"; next: Lease & Pick<Match, "key"> };

const RELEASE_GRACE_MS = 900_000;

function sameActor(a: Actor, b?: Actor): boolean {
  return a.role === b?.role && a.id === b.id && (a.role !== "claim" ||
    (b.role === "claim" && a.run === b.run && a.start === b.start && a.epoch === b.epoch));
}

function matches(pin: Pin, other?: Pin): boolean {
  return pin.runner === other?.runner && pin.incarnation === other.incarnation &&
    pin.provider === other.provider && pin.kind === other.kind && pin.folder === other.folder;
}

/** The key and the revision returned by the intent write identify one attempt. Never
 *  substitute the latest revision for the one returned before the provider call. */
export function decideLease(row: Observation, actor: Actor, event: Event, now: number): Decision {
  const { key } = row;
  const lease = row.revision === null ? undefined : row;
  const state = lease?.state;
  const data = lease?.record ?? {};
  const mine = sameActor(actor, data.actor);
  const due = lease?.deadlineMs != null && now >= lease.deadlineMs;
  const write = (state: State, record: Facts, deadlineMs: number | null = null): Decision =>
    ({ kind: "write", next: { key, state, record, deadlineMs } });
  const refuse = (kind: Refusal | "unchanged"): Decision => ({ kind });
  const busy = () => refuse(mine ? "unchanged" : "protected");
  if (actor.role === "claim" && key.subject !== "agent" && actor.run !== key.ownerId) return refuse("wrong_actor");

  if (event.type === "ack") return acknowledge(event);
  switch (key.subject) {
    case "run": return run();
    case "agent": return agent();
    case "mount": return mount();
  }

  function acknowledge(event: Extract<Event, { type: "ack" }>): Decision {
    const { key: target, type, ...receipt } = event;
    if (target.serverId !== key.serverId || target.subject !== key.subject ||
        target.ownerId !== key.ownerId || target.resourceId !== key.resourceId) return refuse("wrong_key");
    const last = data.receipt;
    if (last && mine && last.revision === receipt.revision && last.result === receipt.result &&
        last.revoked === receipt.revoked && last.reason === receipt.reason) return refuse("unchanged");
    if (receipt.revision !== row.revision || last) return refuse("stale_intent");
    if (!mine) return refuse("wrong_actor");
    const ok = receipt.result === "ok";
    if (receipt.result === "unknown" && state !== "releasing") return refuse("unconfirmed");
    switch (state) {
      case "taking": return write(ok ? "held" : "ending", { ...data, receipt });
      case "ending":
        if (!ok || (data.disk && !receipt.revoked)) return refuse("unconfirmed");
        return write("ended", { ...data, receipt });
      case "releasing": return write("unheld", { ...data, detach: ok ? "detached" : "uncertain", receipt });
      case "deleting": return ok ? write("unheld", { actor, receipt }) : write("deleting", { ...data, reason: receipt.reason, receipt });
      case "revoking": return write(ok ? "retired" : "owed", { ...data, receipt });
      default: return refuse("invalid_transition");
    }
  }

  function run(): Decision {
    const { generation, disk, pin } = data;
    const previous = data.actor;
    if (event.type === "end") {
      if (actor.role === "purge" || (actor.role === "claim") !== (event.cause === "terminal")) return refuse("wrong_actor");
      if (state === "ended" || (state === undefined) !== (event.cause === "discovered")) return refuse("invalid_transition");
      if (state && generation !== event.generation) return refuse("wrong_generation");
      if (actor.role === "claim" && previous?.role === "claim" &&
          (actor.start !== previous.start || actor.epoch < previous.epoch)) return refuse("stale_claim");
      if (state === "ending" && !due && !data.receipt) return busy();
      if ((event.cause === "retry") !== (state === "ending")) return refuse("invalid_transition");
      if ((event.cause === "due" && !due) || (event.cause === "older" && state === "taking")) return refuse("protected");
      if (!event.eligible || event.until <= now) return refuse("protected");
      return write("ending", { actor, generation: event.generation, disk: state ? disk : event.disk }, event.until);
    }
    if (actor.role !== "claim") return refuse("wrong_actor");
    if (event.type === "register" && (!state || state === "ended")) {
      if (!event.confirmed) return refuse("unconfirmed");
      if (state && (!event.fresh || generation === event.generation)) return refuse("wrong_generation");
      return write("held", { actor, generation: event.generation, disk: event.disk });
    }
    if (event.type === "leave" && state === "left" && mine && pin && matches(pin, event.pin)) return refuse("unchanged");
    if ((event.type === "park" || event.type === "leave") && state === "held") {
      if (!mine) return refuse("wrong_actor");
      if (!event.eligible || (event.type === "park" && event.until <= now)) return refuse("protected");
      const next = { actor, generation, disk, pin: event.pin };
      return event.type === "leave" ? write("left", next, now + 60_000) : write("kept", next, event.until);
    }
    if (event.type === "take" && state === "taking") return busy();
    if (event.type === "take" && (state === "left" || state === "kept")) {
      if (previous?.role !== "claim" || actor.start !== previous.start || actor.epoch <= previous.epoch) return refuse("stale_claim");
      if (due) return refuse("protected");
      if ((pin && !matches(pin, event.pin)) || (state === "left" && (!pin || !event.local))) return refuse("affinity_mismatch");
      return write("taking", { ...data, actor }, lease?.deadlineMs);
    }
    return refuse("invalid_transition");
  }

  function agent(): Decision {
    const { ref, actor: previous } = data;
    if (event.type === "delete") {
      if (actor.role === "claim") return refuse("wrong_actor");
      if (state && state !== "unheld" && state !== "deleting") return refuse("protected");
      if (state && ref !== event.ref) return refuse("wrong_generation");
      if (state === "deleting" && !due && !data.receipt) return busy();
      if (!event.checked) return refuse("unconfirmed");
      if (event.wanted) return refuse("wanted");
      return write("deleting", { actor, ref: event.ref }, now + RELEASE_GRACE_MS);
    }
    if (actor.role !== "claim") return refuse("wrong_actor");
    if (event.type === "acquire") {
      if (state === "held" && mine) return refuse("unchanged");
      if (previous?.role === "claim" && previous.run === actor.run &&
          previous.start === actor.start && actor.epoch < previous.epoch) return refuse("stale_claim");
      if ((state === "releasing" || state === "deleting") && !due && !data.receipt) return refuse("protected");
      if (!event.available || (state === "deleting" && !event.reconciled)) return refuse("protected");
      return write("held", { actor, ref });
    }
    if (event.type === "release" && state === "releasing") return busy();
    if (state === "held" && (event.type === "confirm" || event.type === "release")) {
      if (!mine) return refuse("wrong_actor");
      if (event.type === "release") return write("releasing", { actor, ref }, now + RELEASE_GRACE_MS);
      if (ref) return refuse(ref === event.ref ? "unchanged" : "wrong_generation");
      return write("held", { actor, ref: event.ref });
    }
    return refuse("invalid_transition");
  }

  function mount(): Decision {
    if ((event.type === "owe" || event.type === "expire") && key.resourceId !== mountResource(event)) return refuse("wrong_key");
    if (event.type === "owe") {
      if (actor.role === "claim" && actor.start !== event.start) return refuse("wrong_generation");
      if (actor.role === "purge" || (actor.role === "claim" && actor.epoch !== event.epoch)) return refuse("wrong_actor");
      if (data.epoch !== undefined && event.epoch <= data.epoch) return refuse("unchanged");
      return write("owed", { epoch: event.epoch, leftAt: now });
    }
    if (actor.role !== "janitor") return refuse("wrong_actor");
    if (state === "owed" || state === "revoking") {
      const debt = { epoch: data.epoch, leftAt: data.leftAt };
      if (event.type === "expire") {
        if (event.epoch !== data.epoch) return refuse("stale_claim");
        // Neither the time the debt was recorded nor an attempt timeout proves credential expiry.
        return event.proven ? write("retired", debt) : refuse("unconfirmed");
      }
      if (event.type === "revoke") {
        if (state === "revoking" && !due) return busy();
        if (!event.checked || event.until <= now) return refuse("protected");
        return write("revoking", { ...debt, actor }, event.until);
      }
    }
    return refuse("invalid_transition");
  }
}
