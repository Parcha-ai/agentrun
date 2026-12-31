// Which tab of a session's one browser is whose, when a run's sub-agents browse beside its lead
// (BrowserExtensionOptions.caller). A sub-agent has the tabs opened for it, the ones its own pages open, and one that comes
// with no opener named while its action runs; every other tab is the lead's, as all of them are in a run without sub-agents.
// A driver is given its caller's view (CallerTabs) and takes no tab outside it: another tab is somebody else's page.

export type TabInfo = { targetId: string; openerId?: string; url?: string };

/** What a live view may show of the browser's tabs: `of`, the ones; `held`: a hand-over holds the session, so the view
 *  keeps to the tab it has among them. */
export type TabView = { of: ReadonlySet<string>; held: boolean };

/** Whether a tab has no page: the blank one a browser opens with. */
export const blankTabUrl = (url: string | undefined): boolean => url === undefined || url === "" || url === "about:blank" || url.startsWith("chrome://newtab") || url.startsWith("chrome://new-tab-page");

/** What a session's record keeps of one sub-agent. `tabs`: the ones it owns, `tab`: the one it drives. `lastUrl`: the last
 *  page it was on, absent until its first call on this session is answered. `closed`: its tabs were closed when it ended. */
export type CallerPage = { tabs: string[]; tab?: string; lastUrl?: string | null; closed?: true };

export type CallerTabs = {
  /** A sub-agent's: its driver opens a tab of its own, and takes only one that is its own. */
  readonly sub: boolean;
  current(): string | undefined;
  /** Of the browser's tabs, the ones that are this caller's: asked once the list was read, so a tab another caller opened
   *  meanwhile is known as that caller's. */
  own<T extends TabInfo>(listed: readonly T[]): Promise<T[]>;
  open(create: () => Promise<string>): Promise<string>;
  drives(targetId: string): void;
  /** Its driver begins a page action while the browser has `listed`. A sub-agent's: a tab that comes meanwhile with no
   *  opener named (rel=noopener) is its own. Answers the action's end. */
  acting(listed: readonly TabInfo[]): () => void;
};

export class TabOwners {
  private readonly owners = new Map<string, string>();
  private readonly driven = new Map<string, string>();
  private readonly opening = new Set<Promise<unknown>>();
  /** The sub-agent whose page action runs, and the tabs there were when it began. */
  private action: { caller: string; before: ReadonlySet<string> } | undefined;
  /** The tabs drivers opened for the lead: the lead's, whenever they come. */
  private readonly leads = new Set<string>();
  /** What the record does not say yet. */
  dirty = false;
  /** The hand-over holding the session, and the sub-agent that asked for it (`by` undefined: the lead). */
  handover: { by: string | undefined } | undefined;
  leadUsed = false;
  /** A sub-agent has had a tab in this session. */
  private shared = false;
  /** Told when a tab changes hands, so a live view looks again. */
  changed: (() => void) | undefined;

  constructor(saved: Readonly<Record<string, CallerPage>> = {}) {
    for (const [caller, page] of Object.entries(saved)) {
      this.shared = true;
      for (const targetId of page.tabs) this.owners.set(targetId, caller);
      if (page.tab !== undefined) this.driven.set(caller, page.tab);
    }
  }

  /** The owner of a tab: the sub-agent it was opened for, or whose tab opened it, or during whose action it came with no
   *  opener named; undefined: the lead. */
  ownerOf(tab: TabInfo): string | undefined {
    const known = this.owners.get(tab.targetId);
    if (known !== undefined) return known;
    if (tab.openerId === undefined) {
      const by = this.action;
      if (!by || this.opening.size || by.before.has(tab.targetId) || this.leads.has(tab.targetId)) return undefined;
      this.claim(tab.targetId, by.caller);
      return by.caller;
    }
    const opener = this.owners.get(tab.openerId);
    if (opener !== undefined) this.claim(tab.targetId, opener);
    return opener;
  }

  /** What the live view may show. While a hand-over holds the session: the tabs of who asked. Else the lead's, once the lead
   *  has opened a page or one of its tabs has one; before that the sub-agents', while there are any. Undefined, so any tab,
   *  where no sub-agent has had one. */
  view = (tabs: readonly TabInfo[]): TabView | undefined => {
    if (!this.shared) return undefined;
    const lead = this.own(undefined, tabs);
    const ids = (some: readonly TabInfo[]) => new Set(some.map((tab) => tab.targetId));
    if (this.handover) return { of: ids(this.own(this.handover.by, tabs)), held: true };
    const subs = this.owned(tabs);
    const leads = this.leadUsed || subs.length === 0 || lead.some((tab) => !blankTabUrl(tab.url));
    return { of: ids(leads ? lead : subs), held: false };
  };

  leadOpened(): void {
    if (this.leadUsed) return;
    this.leadUsed = true;
    this.changed?.();
  }

  handedOver(handover: { by: string | undefined } | undefined): void {
    this.handover = handover;
    this.changed?.();
  }

  /** The tabs of `listed` that are `caller`'s, a tab opened by a tab opened by one of its own included. */
  own<T extends TabInfo>(caller: string | undefined, listed: readonly T[]): T[] {
    for (let claimed = true; claimed; ) {
      claimed = false;
      for (const tab of listed) if (!this.owners.has(tab.targetId) && this.ownerOf(tab) !== undefined) claimed = true;
    }
    return listed.filter((tab) => this.owners.get(tab.targetId) === caller);
  }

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
          else this.leads.add(targetId);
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
      acting: (listed) => {
        if (caller === undefined) return () => {};
        const action = { caller, before: new Set(listed.map((tab) => tab.targetId)) };
        this.action = action;
        return () => { if (this.action === action) this.action = undefined; };
      },
    };
  }

  forget(caller: string): void {
    for (const [targetId, owner] of this.owners) if (owner === caller) this.owners.delete(targetId);
    this.driven.delete(caller);
    this.dirty = true;
    this.changed?.();
  }

  saved(): Record<string, Pick<CallerPage, "tabs" | "tab">> {
    const out: Record<string, Pick<CallerPage, "tabs" | "tab">> = {};
    for (const [targetId, caller] of this.owners) (out[caller] ??= { tabs: [] }).tabs.push(targetId);
    for (const [caller, tab] of this.driven) (out[caller] ??= { tabs: [] }).tab = tab;
    return out;
  }

  private claim(targetId: string, caller: string): void {
    this.shared = true;
    if (this.owners.get(targetId) === caller) return;
    this.owners.set(targetId, caller);
    this.dirty = true;
    this.changed?.();
  }
}
