// Which tab of a session's one browser is whose, when a run's sub-agents browse beside its lead
// (BrowserExtensionOptions.caller). A sub-agent has the tabs opened for it and the ones its own pages open; every other tab
// is the lead's, as all of them are in a run without sub-agents. A driver is given its caller's view (CallerTabs) and takes
// no tab outside it: with several callers, another tab is somebody else's page.

/** A tab as the browser lists it. */
export type TabInfo = { targetId: string; openerId?: string };

/** What a session's record keeps of one sub-agent. `tabs`: the ones it owns, `tab`: the one it drives. `lastUrl`: the last
 *  page it was on, absent until its first call on this session is answered. `closed`: its tabs were closed when it ended. */
export type CallerPage = { tabs: string[]; tab?: string; lastUrl?: string | null; closed?: true };

/** One caller's view of the tabs, for its driver. */
export type CallerTabs = {
  /** A sub-agent's: its driver opens a tab of its own, and takes only one that is its own. */
  readonly sub: boolean;
  /** The tab it drove last. */
  current(): string | undefined;
  /** Of the browser's tabs, the ones that are this caller's: asked once the list was read, so a tab another caller opened
   *  meanwhile is known as that caller's. */
  own<T extends TabInfo>(listed: readonly T[]): Promise<T[]>;
  /** A tab opened for this caller. */
  open(create: () => Promise<string>): Promise<string>;
  /** The caller's driver is on this tab now. */
  drives(targetId: string): void;
};

/** A session's tabs by owner. */
export class TabOwners {
  private readonly owners = new Map<string, string>();
  private readonly driven = new Map<string, string>();
  private readonly opening = new Set<Promise<unknown>>();
  /** What the record does not say yet. */
  dirty = false;
  /** The sub-agent whose hand-over holds the session: the live view shows its tab. */
  asker: string | undefined;
  /** Told when a tab changes hands, so a live view looks again. */
  changed: (() => void) | undefined;

  constructor(saved: Readonly<Record<string, CallerPage>> = {}) {
    for (const [caller, page] of Object.entries(saved)) {
      for (const targetId of page.tabs) this.owners.set(targetId, caller);
      if (page.tab !== undefined) this.driven.set(caller, page.tab);
    }
  }

  /** The owner of a tab: the sub-agent it was opened for, or whose tab opened it; undefined: the lead. */
  ownerOf(tab: TabInfo): string | undefined {
    const known = this.owners.get(tab.targetId);
    if (known !== undefined) return known;
    const opener = tab.openerId === undefined ? undefined : this.owners.get(tab.openerId);
    if (opener !== undefined) this.claim(tab.targetId, opener);
    return opener;
  }

  /** Whether the live view shows this tab: the asking sub-agent's while its hand-over holds the session, else the lead's. */
  shows = (tab: TabInfo): boolean => this.ownerOf(tab) === this.asker;

  /** The tabs of `listed` that are `caller`'s, a tab opened by a tab opened by one of its own included. */
  own<T extends TabInfo>(caller: string | undefined, listed: readonly T[]): T[] {
    for (let claimed = true; claimed; ) {
      claimed = false;
      for (const tab of listed) if (!this.owners.has(tab.targetId) && this.ownerOf(tab) !== undefined) claimed = true;
    }
    return listed.filter((tab) => this.owners.get(tab.targetId) === caller);
  }

  /** Every sub-agent's tabs of `listed`. */
  owned<T extends TabInfo>(listed: readonly T[]): T[] {
    this.own(undefined, listed);
    return listed.filter((tab) => this.owners.has(tab.targetId));
  }

  for(caller: string | undefined): CallerTabs {
    return {
      sub: caller !== undefined,
      current: () => (caller === undefined ? undefined : this.driven.get(caller)),
      own: async (listed) => {
        await Promise.allSettled([...this.opening]);
        return this.own(caller, listed);
      },
      open: (create) => {
        const made = create().then((targetId) => {
          if (caller !== undefined) this.claim(targetId, caller);
          return targetId;
        });
        this.opening.add(made);
        return made.finally(() => this.opening.delete(made));
      },
      drives: (targetId) => {
        if (caller === undefined || this.driven.get(caller) === targetId) return;
        this.claim(targetId, caller);
        this.driven.set(caller, targetId);
        this.dirty = true;
      },
    };
  }

  /** `caller`'s tabs are gone. */
  forget(caller: string): void {
    for (const [targetId, owner] of this.owners) if (owner === caller) this.owners.delete(targetId);
    this.driven.delete(caller);
    this.dirty = true;
    this.changed?.();
  }

  /** What the record keeps of each sub-agent's tabs. */
  saved(): Record<string, Pick<CallerPage, "tabs" | "tab">> {
    const out: Record<string, Pick<CallerPage, "tabs" | "tab">> = {};
    for (const [targetId, caller] of this.owners) (out[caller] ??= { tabs: [] }).tabs.push(targetId);
    for (const [caller, tab] of this.driven) (out[caller] ??= { tabs: [] }).tab = tab;
    return out;
  }

  private claim(targetId: string, caller: string): void {
    if (this.owners.get(targetId) === caller) return;
    this.owners.set(targetId, caller);
    this.dirty = true;
    this.changed?.();
  }
}
