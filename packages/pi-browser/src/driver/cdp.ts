// The driver of every browser computer (AgentRun's browser kind: Browserbase's, Kernel's, or the `local-chrome` provider's
// Chrome on this machine), over its CDP URL: raw CDP, with no Stagehand and nothing loaded into the browser. snapshot is
// Chrome's accessibility tree with "frame-node" ids, and run takes actions alone (an op, a snapshot id, a value), each
// carried out with CDP input events and answered with one line of what changed; run code is refused in words, since the
// model's code would run in the host's process. The snapshot and the actions by id are Browser Use Pi's
// (vendor/browser-use-pi, MIT); scroll, wait and back are cdp-moves.ts's.
//
// The commands it sends: Target (to find, open or follow its tab), Page (enable, navigate, navigation history,
// navigateToHistoryEntry, stopLoading, frame tree, screenshot, layout, dialogs), Runtime (enable, evaluate and
// callFunctionOn of this package's own functions, releaseObject), Accessibility (the trees), DOM (resolveNode,
// scrollIntoViewIfNeeded, focus, getNodeForLocation, getBoxModel), Input (mouse and key events, insertText) and
// Network.enable (to wait for a page to settle). Where callers share the browser, also Browser.getWindowForTarget (a new
// window's size). A host that fences the DevTools socket allows these.
import type { CallerTabs } from "../core/caller-tabs.js";
import type { DriverFactory } from "../core/custody.js";
import { refusedError } from "../core/custody.js";
import { openDial } from "../core/dial.js";
import type { Located, Target } from "../core/clip.js";
import type { ScreenshotOptions } from "../core/images.js";
import { RUN_NEEDS_ACTIONS } from "../core/moves.js";
import type { PageAction, PageDriver } from "../core/tools.js";
import { AxHelpers, UnknownIdError } from "../vendor/browser-use-pi/ax.js";
import { CDP, CDPConnectionClosedError } from "../vendor/browser-use-pi/cdp.js";
import { Page } from "../vendor/browser-use-pi/page.js";
import { back, movesRefusal, scroll, throwIfStopped, wait } from "./cdp-moves.js";
import { NAVIGATED_SNAPSHOT_ERROR, NO_HYDRATED_SNAPSHOT_ERROR, STALE_SNAPSHOT_ID_ERROR } from "../core/failures.js";

/** The package's stale-snapshot words, as the Stagehand driver says them: plain errors, so a failure reads them as a stale snapshot. */
const stale = (message: string) => new Error(message);
const staleSnapshotIdError = (id: string) => STALE_SNAPSHOT_ID_ERROR.replace("${id}", id);

/** What `run` with code is told on this browser. */
export const CDP_CODE_REFUSED =
  'This browser takes actions, not code. Open a page with {"actions":[{"op":"goto","url":"https://example.com"}]}, act on an element by its snapshot id with {"actions":[{"op":"click","id":"0-42"}]}, and read the page with browser_read.';

/** Every op the driver takes. */
const OPS = ["goto", "click", "hover", "fill", "type", "press", "select", "scroll", "wait", "back"] as const;

/** The snapshot id an action names, if any: a scroll may name none, and a blank one counts as none. */
const idOf = (action: PageAction): string | undefined =>
  action.op === "goto" || action.op === "wait" || action.op === "back" ? undefined : action.op === "scroll" ? action.id || undefined : String(action.id);

/** How long one CDP command may take before the action is said to be unanswered. */
const COMMAND_MS = 30_000;

/**
 * One element's box once it is scrolled into view, in CSS pixels from the top page's viewport corner, or how many a
 * selector matches. An element in a same-origin iframe (an id from the snapshot) gets each enclosing frame's
 * content-box offset added, and the viewport is the top page's, as the screenshot's clip is. `page` is the top document's
 * whole size and its device pixels per CSS pixel, by which a full page over the size budget is captured as tiles (this
 * driver captures a pageClip beyond the viewport: images.ts captureParams).
 */
const LOCATE_JS = `function(selector){
  let top = (this && this.ownerDocument ? this.ownerDocument : document).defaultView;
  while (top.frameElement) top = top.parent;
  const viewport = { width: top.innerWidth, height: top.innerHeight };
  const root = top.document.documentElement, body = top.document.body;
  const page = { width: Math.max(root ? root.scrollWidth : 0, body ? body.scrollWidth : 0), height: Math.max(root ? root.scrollHeight : 0, body ? body.scrollHeight : 0), scale: top.devicePixelRatio || 1 };
  const found = selector === null ? null : selector === undefined ? this : document.querySelectorAll(selector);
  if (found === null) return { viewport, page };
  const list = found instanceof NodeList ? [...found] : [found.nodeType === 1 ? found : found.parentElement];
  if (list.length !== 1 || !list[0]) return { viewport, page, matches: list.filter(Boolean).length };
  list[0].scrollIntoView({ block: 'center', inline: 'center' });
  const r = list[0].getBoundingClientRect();
  let x = r.x, y = r.y;
  for (let w = list[0].ownerDocument.defaultView; w && w.frameElement; w = w.parent) {
    const f = w.frameElement, fr = f.getBoundingClientRect(), cs = getComputedStyle(f);
    x += fr.x + f.clientLeft + parseFloat(cs.paddingLeft);
    y += fr.y + f.clientTop + parseFloat(cs.paddingTop);
  }
  return { viewport, page, matches: 1, box: { x, y, width: r.width, height: r.height } };
}`;

type Tab = { targetId: string; url: string; openerId?: string };

/** The browser's tabs, in the browser's order (DevTools' own pages left out). */
async function tabsOf(cdp: CDP): Promise<Tab[]> {
  const { targetInfos } = await cdp.send<{ targetInfos: Array<Tab & { type: string }> }>("Target.getTargets");
  return targetInfos.filter((t) => t.type === "page" && !t.url.startsWith("devtools://"));
}

/** A blank tab opened for the driver, when it has none. `beside`: a tab of another caller's browser; the new one then has a
 *  window of its own, so it is drawn and takes input beside that tab, not behind it, and the window has that one's size, so
 *  its page is the size the provider opened the browser with. */
async function blankTab(cdp: CDP, beside?: string): Promise<string> {
  let window = {};
  if (beside !== undefined) {
    // A browser that does not say its window's size gives the new window its own.
    const bounds = await cdp.send<{ bounds?: { width?: number; height?: number } }>("Browser.getWindowForTarget", { targetId: beside }).then((found) => found?.bounds, () => undefined);
    window = { newWindow: true, ...(bounds?.width && bounds.height ? { width: bounds.width, height: bounds.height } : {}) };
  }
  return (await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", ...window })).targetId;
}

const reach = async (cdp: CDP, callers: CallerTabs | undefined) => {
  const listed = await tabsOf(cdp);
  const own = callers ? await callers.own(listed) : listed;
  const open = () => {
    if (!callers) return blankTab(cdp);
    const beside = callers.sub || own.length < listed.length ? listed.at(-1)?.targetId : undefined;
    return callers.open(() => blankTab(cdp, beside));
  };
  return { listed, own, open };
};

/** Closes the tabs `pick` chooses; a blank one is opened first when they are all there is, since a browser with no tab may
 *  end. */
const closeTabs: NonNullable<DriverFactory["tabs"]>["close"] = async (target, pick) => {
  const cdp = await CDP.open(openDial(target), COMMAND_MS);
  try {
    const listed = await tabsOf(cdp);
    const picked = pick(listed);
    if (picked.length && picked.length === listed.length) await blankTab(cdp);
    for (const { targetId } of picked) {
      await cdp.send("Target.closeTarget", { targetId }).catch(async (error: unknown) => {
        // One that closed meanwhile is closed.
        if ((await tabsOf(cdp)).some((t) => t.targetId === targetId)) throw error;
      });
    }
  } finally {
    cdp.close();
  }
};

/** The raw-CDP driver's own type: a page driver whose `run` also takes scroll, wait and back. */
export type CdpPageDriver = PageDriver & { run(input: Omit<Parameters<PageDriver["run"]>[0], "actions"> & { actions?: PageAction[] }): Promise<unknown> };

/** The raw-CDP page driver: snapshot ids and actions only, as its factory says of itself (`actionsOnly`). */
export function cdpDriver(): DriverFactory<CdpPageDriver> {
  const open: DriverFactory<CdpPageDriver> = async (target, signal, options) => {
    signal?.throwIfAborted();
    const cdp = await CDP.open(openDial(target), COMMAND_MS);
    let page: Page;
    /** Every tab the driver has seen, so one that appears later is known as new. */
    const seen = new Set<string>();
    /** The tab that opened each tab the driver followed, to go back to when that one closes, and its address then. */
    const openers = new Map<string, { targetId: string; url: string | undefined }>();
    /** Whether the last run moved to another tab (movedTab). */
    let movedTab = false;
    const callers = options?.tabs;
    try {
      const { listed, own, open: openTab } = await reach(cdp, callers);
      for (const t of listed) seen.add(t.targetId);
      // The lead takes the browser's first tab of its own, a sub-agent the one it was on; a blank one is opened for a
      // caller that has none.
      const kept = callers?.sub ? (own.find((t) => t.targetId === callers.current()) ?? own.at(-1)) : own[0];
      page = await Page.attach(cdp, kept?.targetId ?? (await openTab()));
      seen.add(page.targetId);
      callers?.drives(page.targetId);
    } catch (error) {
      cdp.close();
      throw error;
    }
    const ax = new AxHelpers(() => page, () => cdp);
    const addressOf = async (targetId: string) => (await cdp.send<{ targetInfo: { url: string } }>("Target.getTargetInfo", { targetId })).targetInfo.url;

    /**
     * Drives the tab the driven tab opened (a popup, or a link that opens a new tab), or, when the driven tab has closed,
     * the tab that opened it (else the last of the caller's own, else a blank one). The old tab's snapshot ids are dropped, so an
     * action by id fails as a stale snapshot until the next snapshot. Answers the line that says so, or nothing when
     * the driven tab stays.
     */
    const follow = async (): Promise<string | undefined> => {
      const { listed: tabs, own, open: openTab } = await reach(cdp, callers);
      const opened = tabs.filter((t) => !seen.has(t.targetId) && t.openerId === page.targetId).at(-1);
      for (const t of tabs) seen.add(t.targetId);
      let next = opened?.targetId;
      if (!next && !tabs.some((t) => t.targetId === page.targetId)) {
        const opener = openers.get(page.targetId)?.targetId;
        next = own.find((t) => t.targetId === opener)?.targetId ?? own.at(-1)?.targetId ?? (await openTab());
        seen.add(next);
      }
      if (!next) return undefined;
      const old = page;
      page = await Page.attach(cdp, next);
      callers?.drives(next);
      if (opened) openers.set(next, { targetId: old.targetId, url: tabs.find((t) => t.targetId === old.targetId)?.url });
      ax.forget();
      await cdp.send("Target.detachFromTarget", { sessionId: old.sessionId }).catch(() => undefined);
      // Followed from here on, so what the page asks for as it loads is seen.
      if (opened) await ax.settle({ capMs: 0 }).catch(() => undefined);
      // A new tab has no address, and shows nothing, until its server answers: waited for, at most 3 s.
      for (const end = performance.now() + 3000; opened && !(await addressOf(next)) && performance.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 50));
      await ax.settle({ capMs: 3000 }).catch(() => undefined);
      const now = opened ? "the page opened a new tab; now driving it" : "the tab closed; now driving another";
      return `[tab] ${now}: ${(await addressOf(next)) || "its page has not loaded yet"}.`;
    };

    /** The address of the tab that opened the driven one: as it is now, or as it was when the driver left it. */
    const openerUrl = async (): Promise<string | undefined> => {
      const tabs = await tabsOf(cdp);
      const followed = openers.get(page.targetId);
      const opener = followed?.targetId ?? tabs.find((t) => t.targetId === page.targetId)?.openerId;
      return tabs.find((t) => t.targetId === opener)?.url ?? followed?.url;
    };

    /** The actions are ones the driver takes, and the latest snapshot's ids hold: there is one, the page still shows its
     *  document, and every id is in it. Actions that name no id need no snapshot. */
    const check = async (actions: PageAction[], checked = false) => {
      const unknown = actions.find((a) => !OPS.includes(a.op));
      if (unknown) throw refusedError(`run takes the ops ${OPS.slice(0, -1).join(", ")} and ${OPS.at(-1)}, not ${JSON.stringify(unknown.op)}`);
      const refusal = movesRefusal(actions);
      if (refusal) throw refusedError(refusal);
      if (actions.every((a) => idOf(a) === undefined)) return;
      if (!ax.hydrated || !ax.taken) throw stale(NO_HYDRATED_SNAPSHOT_ERROR);
      if (!checked) {
        // A probe the page can't answer is a navigated page; a dropped connection is said as one, not as a stale snapshot.
        const now = await ax.probe().catch((error: unknown) => {
          if (error instanceof CDPConnectionClosedError) throw error;
          return undefined;
        });
        if (!now || now.doc !== ax.taken.doc) throw stale(NAVIGATED_SNAPSHOT_ERROR);
      }
      for (const action of actions) {
        if (action.op === "goto" || action.op === "back") break; // what follows is on another page: its ids are checked when it runs
        const id = idOf(action);
        if (id === undefined) continue;
        try {
          ax.nodeOf(id);
        } catch {
          throw stale(staleSnapshotIdError(id));
        }
      }
    };

    /** An action that puts the agent's input into the page, told to the host's send watch (DriverOptions.input) for as long
     *  as it runs. */
    const asInput = async (act: () => Promise<string>): Promise<string> => {
      const end = options?.input?.();
      try {
        return await act();
      } finally {
        end?.();
      }
    };

    const runOne = async (action: PageAction, signal: AbortSignal | undefined): Promise<string> => {
      const driven = { cdp, page, ax, signal };
      switch (action.op) {
        case "goto": {
          const before = await ax.probe().catch(() => undefined);
          await page.goto(action.url);
          // The page's ids were the old document's: the next action by id fails as a stale snapshot.
          ax.forget();
          const settled = await ax.settle({ capMs: 3000 });
          return `[ok] goto ${action.url} -> ${await ax.change(before, settled.probe)}`;
        }
        case "click":
          return asInput(() => ax.click(action.id));
        case "hover":
          return ax.hover(action.id);
        case "fill":
          return asInput(() => ax.fill(action.id, action.value));
        case "type":
          return asInput(() => ax.type(action.id, action.text, action.delay));
        case "press":
          return asInput(() => ax.press(action.id, action.key));
        case "select":
          return asInput(() => ax.select(action.id, action.values));
        case "scroll":
          return scroll(driven, action, action.id ? ax.nodeOf(action.id) : undefined);
        case "wait":
          return wait(driven, action.seconds);
        case "back":
          return back(driven, openerUrl);
      }
    };

    return {
      // A snapshot is of the tab the agent is on now: a tab the page opened since, or the one left when it closed.
      snapshot: async (options = {}) => {
        const moved = await follow();
        const shot = await ax.snapshot(options.includeIframes === undefined ? {} : { includeIframes: options.includeIframes });
        return moved ? `${moved}\n${shot}` : shot;
      },

      run: async ({ code, actions, checked, rest: after = 0, signal: stop }: Parameters<CdpPageDriver["run"]>[0]) => {
        movedTab = false;
        if (code !== undefined) throw refusedError(CDP_CODE_REFUSED);
        if (!actions?.length) throw refusedError(RUN_NEEDS_ACTIONS);
        await check(actions, checked === true);
        const lines: string[] = [];
        // A tab the browser names no opener for, come while a sub-agent's actions run, is that sub-agent's.
        const acted = callers?.sub ? callers.acting(await tabsOf(cdp)) : undefined;
        try {
          for (const [i, action] of actions.entries()) {
            try {
              throwIfStopped(stop);
              lines.push(await runOne(action, stop));
            } catch (error) {
              // An id after a goto in the same run names nothing of the new page: a stale snapshot.
              if (error instanceof UnknownIdError) throw stale(staleSnapshotIdError(error.id));
              if (!lines.length) throw error;
              // What ran is said with what failed: the actions before it took effect.
              throw new Error(`${lines.join("\n")}\n${error instanceof Error ? error.message : String(error)}`, { cause: error });
            }
            // An action that opened a tab (or closed this one) moves the driver there; the rest name the old tab's ids.
            // The action already took effect, so a failure to look is not its failure.
            const moved = await follow().catch(() => undefined);
            if (moved) {
              movedTab = true;
              lines.push(`${moved} Take a snapshot before acting by id.`);
              // This run's actions after this one, and the batch's that the guard would send after them.
              const rest = actions.length - i - 1 + after;
              if (rest) lines.push(`[stopped] ${rest} more action${rest === 1 ? "" : "s"} not run: they name the old tab's snapshot ids.`);
              break;
            }
          }
        } finally {
          if (acted) {
            // Claimed before the action ends: after it, such a tab is the lead's.
            await tabsOf(cdp).then((listed) => callers!.own(listed)).catch(() => undefined);
            acted();
          }
        }
        return lines.join("\n");
      },

      movedTab: () => movedTab,

      checkActions: (actions) => check(actions),

      url: () => addressOf(page.targetId),

      forgetSnapshots: () => ax.forget(),

      locate: async (place?: Target): Promise<Located> => {
        if (place?.id !== undefined) {
          let node: number;
          try {
            node = ax.nodeOf(place.id);
          } catch {
            throw stale(ax.hydrated ? staleSnapshotIdError(place.id) : NO_HYDRATED_SNAPSHOT_ERROR);
          }
          const { object } = await page.cdp<{ object: { objectId?: string } }>("DOM.resolveNode", { backendNodeId: node });
          if (!object.objectId) return { viewport: await page.evaluate(() => ({ width: innerWidth, height: innerHeight })), matches: 0 };
          try {
            const answer = await page.cdp("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: LOCATE_JS, arguments: [{ value: undefined }], returnByValue: true });
            return answer.result.value as Located;
          } finally {
            await page.cdp("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {});
          }
        }
        const selector = place?.selector ?? null;
        return page.evaluate(`(${LOCATE_JS}).call(document, ${JSON.stringify(selector)})`) as Promise<Located>;
      },

      screenshot: async (options: ScreenshotOptions) => {
        const data = await page.screenshot(options);
        return { data, mimeType: options.type === "jpeg" ? "image/jpeg" : "image/png" };
      },

      // One evaluate reads all four, so they are one document's.
      page: () =>
        page.evaluate(() => ({
          url: location.href,
          title: document.title,
          text: document.body ? document.body.innerText : "",
          html: document.documentElement ? document.documentElement.outerHTML : "",
          contentType: document.contentType,
        })),

      // The browser keeps running: custody releases it through the provider.
      close: async () => {
        await cdp.send("Target.detachFromTarget", { sessionId: page.sessionId }).catch(() => undefined);
        cdp.close();
      },
    };
  };
  return Object.assign(open, { actionsOnly: true as const, tabs: { close: closeTabs } });
}
