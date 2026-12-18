/** The most one run call waits, in one wait action and across all of them: some clients cut a call that says nothing for
 *  60 seconds. */
export const MAX_WAIT_S = 30;
export const SCROLL_TO = ["down", "up", "top", "bottom"] as const;

/** The actions only an actions-only driver takes (`DriverFactory.actionsOnly`): any other is never offered them. */
export type MoveAction =
  | { op: "scroll"; to: (typeof SCROLL_TO)[number]; id?: string }
  | { op: "wait"; seconds: number }
  | { op: "back" };

/** What failed, in a failure of a run on a browser that takes actions only. */
export const ACTION = "Your browser action";
/** A run with no actions, or with code beside them, on a browser that takes actions only. */
export const RUN_NEEDS_ACTIONS = 'run takes actions alone, for example {"actions":[{"op":"goto","url":"https://example.com"}]}';
