// opencode: a server's reads of its runs are the same without the state it keeps to go on from (state-reads-harness.mjs).
import { openCodeSubject, closeOpenSessions } from "./conformance-opencode.mjs";
import { readsWithoutState } from "./state-reads-harness.mjs";

readsWithoutState(openCodeSubject, closeOpenSessions);
