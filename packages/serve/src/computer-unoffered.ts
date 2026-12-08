// A computer this server can't offer: its provider's machines dial in to the server, and the server can't take their
// dial (the computer package's ComputerError.serverLacks: a runner in a process of its own that relays no machine's
// socket, or a server with no public https address). Nothing was made or billed, and no retry here changes it: the fix
// is the server's setup, the operator's to make.
//
// The run ends as the error computer_unavailable, not retryable (store-view.ts errorOfRow), in words the run's reader
// can take as they are: that this computer isn't available on this server. The fix names the server's environment
// (AGENTRUN_PUBLIC_URL), so it is said only where every reader is the server's owner: a server that serves its owner
// alone (serves-others.ts). Anywhere else it goes to the runner's log with the run's id, and the run says the fact.
import { COMPUTER_UNAVAILABLE_CODE } from "./computer-lost.js";
import { asOwnWords } from "./workspace/provider-error-words.js";

/** A create refused since this server can't take its machines' dial: `fix`, the computer package's words naming what the
 *  server needs. Marked as serve's own words, so a site that says a provider's failure passes it as it is. */
export class ServerCantDial extends Error {
  override name = "ServerCantDial";
  constructor(readonly fix: string) {
    super(fix);
    asOwnWords(this);
  }
}

const END = `${COMPUTER_UNAVAILABLE_CODE}: `;
const UNOFFERED = " computers aren't available on this server";

/** The run's end once `label`'s `kind` computer can't be offered here: the fact, and `fix` where the reader is the
 *  server's owner. */
export const unofferedEnd = (label: string, kind: string, fix?: string): string =>
  `${END}${label} ${kind}${UNOFFERED}${fix ? `: ${fix.replace(/[.!?\s]+$/, "")}` : ""}.`;

/** The message of a run's end in unofferedEnd's words: what follows its code; undefined for any other summary. */
export const unofferedEndMessage = (summary: string | null | undefined): string | undefined => {
  if (typeof summary !== "string" || !summary.startsWith(END) || !summary.endsWith(".")) return undefined;
  const message = summary.slice(END.length);
  const at = message.indexOf(UNOFFERED);
  // The label and kind come before it, each one word or more, and the fact ends the sentence or a colon follows it.
  if (at <= 0) return undefined;
  const after = message.slice(at + UNOFFERED.length);
  return after === "." || after.startsWith(": ") ? message : undefined;
};
