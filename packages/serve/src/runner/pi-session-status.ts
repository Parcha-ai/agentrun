/** The status a pi pane's session switch is said on (pi-pane-extension.ts SESSION_STATUS): a TUI draws the session anew
 *  on it, and the runner reads the session file pi is on then (pi-attach.ts). Here alone, so the runner reads it without
 *  loading pi. */
export const SESSION_STATUS = "agentrun.session";
