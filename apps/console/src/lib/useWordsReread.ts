import { useEffect, useRef } from "react";
import type { Run } from "./v2";

/** For the first 10 minutes a run without its words is read again as its server asks, then once a minute. */
export const WORDS = { forMs: 600_000, laterMs: 60_000 };

/** Reads a run again while its server can't show its words yet (`text_not_ready`), so what the page leaves out (an answer,
 *  a call to allow) shows by itself once they can be shown. `back`: called once, when they are. One timer at a time; none
 *  while the page is hidden, and one read when it is shown again. */
export function useWordsReread(run: Pick<Run, "run_id" | "text_not_ready"> | null | undefined, reread: () => unknown, back?: () => unknown, waits = WORDS): void {
  const every = run?.text_not_ready?.retry_after_ms;
  const id = run?.run_id;
  const read = useRef(reread);
  read.current = reread;
  const onBack = useRef(back);
  onBack.current = back;
  const lacked = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (id === undefined) return;
    if (every === undefined) {
      if (lacked.current === id) onBack.current?.();
      lacked.current = undefined;
      return;
    }
    lacked.current = id;
    const since = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let parked = false;
    const arm = () => { timer = setTimeout(due, Date.now() - since < waits.forMs ? Math.max(1_000, every) : waits.laterMs); };
    const due = () => {
      if (document.visibilityState === "hidden") { parked = true; return; }
      read.current();
      arm();
    };
    const shown = () => { if (parked && document.visibilityState !== "hidden") { parked = false; due(); } };
    document.addEventListener("visibilitychange", shown);
    arm();
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", shown); };
  }, [id, every]); // eslint-disable-line react-hooks/exhaustive-deps
}
