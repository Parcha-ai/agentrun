import type { UnheldSession } from "./workspace/resolve-computer.js";

/** The remaining local exposure and the handle that gives back its ledger hold. */
export type Hold = { usd: number; drop(): Promise<void> | void };
type Stretch = { hold: Hold; from: number; to: number };
type Reserve = { kind: "reserved" | "refused" | "delayed-release"; cid: number; reserve: Hold; at: number; call: string | null };
type Owed = UnheldSession & { at: string };
type Receipt = { kind: "owed"; data: Owed; replay: boolean };
type Unheld = Receipt | { kind: "writing"; token: symbol; before?: Receipt } | { kind: "recorded" };
type Tracked = { open?: Reserve & { order: number }; active: Set<Stretch>; carried: Stretch[]; carryOrder: number };
type Move =
  | { kind: "reserve"; open: Reserve; replacing?: Readonly<Reserve> }
  | { kind: "reserve-status"; hold: Hold; status: "reserved" | "refused" }
  | { kind: "close"; usd?: number }
  | { kind: "active" | "inactive" | "carry"; stretch: Stretch }
  | { kind: "charge-time"; through: number }
  | { kind: "drop-carried" }
  | { release: "owed"; data: Owed; replay: boolean }
  | { release: "seen" | "reset-owed" }
  | { release: "begin" | "commit" | "rollback"; token: symbol };

export function browserCostState(price: (seconds: number) => number) {
  // The receipt's key is a ledger tag. It can spell the same string as a tracked tag.
  const tracked = new Map<string, Tracked>();
  const unheld = new Map<string, Unheld>();
  let order = 0;
  const trim = (stretch: Stretch, through: number) => {
    if (stretch.from >= through) return;
    stretch.from = Math.min(through, stretch.to);
    stretch.hold.usd = price((stretch.to - stretch.from) / 1000);
  };
  function move(tag: string, event: Move): boolean {
    if ("release" in event) {
      const state = unheld.get(tag);
      switch (event.release) {
        case "seen": unheld.set(tag, { kind: "recorded" }); return true;
        case "owed":
          if (state && (state.kind !== "owed" || (state.replay && !event.replay))) return false;
          unheld.set(tag, { kind: "owed", data: event.data, replay: event.replay });
          return true;
        case "reset-owed": return state?.kind === "owed" && state.replay && unheld.delete(tag);
        case "begin":
          if (state && state.kind !== "owed") return false;
          unheld.set(tag, { kind: "writing", token: event.token, before: state });
          return true;
        case "commit": case "rollback":
          if (state?.kind !== "writing" || state.token !== event.token) return false;
          if (event.release === "commit") unheld.set(tag, { kind: "recorded" });
          else if (state.before) unheld.set(tag, state.before);
          else unheld.delete(tag);
          return true;
      }
    }
    const state: Tracked = tracked.get(tag) ?? { active: new Set(), carried: [], carryOrder: 0 };
    switch (event.kind) {
      case "reserve":
        if (event.replacing && state.open !== event.replacing) return false;
        if (event.replacing && state.open) Object.assign(state.open, event.open);
        else state.open = { ...event.open, order: state.open?.order ?? ++order };
        break;
      case "reserve-status":
        if (!state.open || state.open.reserve !== event.hold) return false;
        state.open.kind = event.status;
        break;
      case "close":
        if (!state.open) return false;
        if (event.usd !== undefined) state.open.reserve.usd = Math.max(0, state.open.reserve.usd - event.usd);
        state.open.reserve.drop();
        state.open = undefined;
        break;
      case "active": state.active.add(event.stretch); break;
      case "inactive": if (!state.active.delete(event.stretch)) return false; break;
      case "carry":
        if (state.carried.length === 0) state.carryOrder = ++order;
        state.carried.push(event.stretch);
        break;
      case "charge-time":
        for (const stretch of state.active) trim(stretch, event.through);
        state.carried = state.carried.filter((stretch) => {
          if (stretch.to <= event.through) { stretch.hold.drop(); return false; }
          if (stretch.from < event.through) trim(stretch, event.through);
          return true;
        });
        break;
      case "drop-carried":
        for (const { hold } of state.carried) hold.drop();
        state.carried = [];
        break;
    }
    if (state.open || state.active.size || state.carried.length) tracked.set(tag, state);
    else tracked.delete(tag);
    return true;
  }
  return {
    move,
    open: (tag: string): Readonly<Reserve> | undefined => tracked.get(tag)?.open,
    active: (tag: string): ReadonlySet<Readonly<Stretch>> | undefined => tracked.get(tag)?.active,
    carried: (tag: string): readonly Readonly<Stretch>[] | undefined => tracked.get(tag)?.carried,
    opens: () => [...tracked].flatMap(([tag, s]) => s.open ? [{ tag, ...s.open }] : []).sort((a, b) => a.order - b.order),
    carryTags: () => [...tracked].filter(([, s]) => s.carried.length > 0).sort(([, a], [, b]) => a.carryOrder - b.carryOrder).map(([tag]) => tag),
    chargeable: (tag: string) => { const state = unheld.get(tag); return !state || state.kind === "owed"; },
    owed: () => [...unheld.values()].flatMap((s) => s.kind === "owed" && s.replay ? [s.data] : []),
  };
}
