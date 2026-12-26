// acp: a server's reads of its runs are the same without the state it keeps to go on from (state-reads-harness.mjs).
import { acpSubject, closeOpenSessions } from "./conformance-acp.mjs";
import { readsWithoutState } from "./state-reads-harness.mjs";

readsWithoutState(acpSubject, closeOpenSessions);
