import { browserFailure, type BrowserFailure } from "./failures.js";

export type RepeatGuard = {
  check(tool: string, args: unknown): BrowserFailure | null;
  note(tool: string, args: unknown, failure: BrowserFailure | null): void;
  /** An effectful call the page never answered may have acted: the identical call (the same tool and effect key) is
   *  refused, as after an interruption, until the next look. In memory only, like the strikes: the failure that held
   *  it tells the model to look first, so a restart that forgets the hold loses nothing it was not told. */
  hold(tool: string, effect: string): void;
  held(tool: string, effect: string): boolean;
  /** A snapshot or browser_read: every held call may run again. */
  looked(): void;
  /** The page moved to another URL: a read that failed on the old page is a new call on this one, so the strikes of
   *  the tools that only read the page are cleared, and a back's with them. Any other action's strikes stand. */
  moved(): void;
};

/** The tools that only read the page: their result depends on the page they read. */
const PAGE_READS: ReadonlySet<string> = new Set(["snapshot", "screenshot", "browser_read"]);

/** A run of back alone: whether there is an earlier page depends on the page it is asked on. */
const isBack = (args: unknown): boolean => {
  const actions = (args as { actions?: unknown } | null | undefined)?.actions;
  return Array.isArray(actions) && actions.length > 0 && actions.every((action) => (action as { op?: unknown } | null)?.op === "back");
};

/** `actionsOnly`: the browser runs no code (`DriverFactory.actionsOnly`), so the refusal names none. `redact` runs over the whole error before the cuts below, so no fragment of a registered value reaches the refusal. */
export function createRepeatGuard(redact: (text: string) => string = (text) => text, actionsOnly = false): RepeatGuard {
  const strikes = new Map<string, { error: string; count: number; ofPage: boolean }>();
  const holds = new Set<string>();
  const keyOf = (tool: string, args: unknown) => `${tool}:${JSON.stringify(args ?? {})}`;
  return {
    check(tool, args) {
      const prior = strikes.get(keyOf(tool, args));
      if (!prior || prior.count < 2) return null;
      return browserFailure("refused", `Refused: ${tool} with these exact arguments already failed ${prior.count} times with the same error ("${prior.error.slice(0, 200)}"). Change approach: snapshot again and use current IDs, change the ${actionsOnly ? "actions" : "code"} or the URL, browser_relaunch({verified:true}) if the site blocks you, or fall back to web_fetch.`);
    },
    hold(tool, effect) { holds.add(`${tool}:${effect}`); },
    held(tool, effect) { return holds.has(`${tool}:${effect}`); },
    looked() { holds.clear(); },
    moved() { for (const [key, strike] of [...strikes]) if (strike.ofPage) strikes.delete(key); },
    note(tool, args, failure) {
      // A run that may have acted may have added to the tab's history, at an address that looks the same once scrubbed.
      if (tool === "run" && (!failure || (failure.effect !== "none" && !isBack(args)))) {
        for (const [key, strike] of [...strikes]) if (strike.ofPage && key.startsWith("run:")) strikes.delete(key);
      }
      if (failure?.code === "aborted") return;
      const key = keyOf(tool, args);
      if (!failure) { strikes.delete(key); return; }
      const error = `${failure.code}:${redact(failure.detail || failure.message).slice(0, 300)}`;
      const prior = strikes.get(key);
      strikes.set(key, { error, count: prior && prior.error === error ? prior.count + 1 : 1, ofPage: PAGE_READS.has(tool) || isBack(args) });
    },
  };
}
