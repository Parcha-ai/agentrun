// acp-no-load: a server's reads of its runs are the same without the state it keeps to go on from (state-reads-harness.mjs).
import { acpNoLoadSubject, closeOpenSessions } from "./conformance-acp.mjs";
import { readsWithoutState } from "./state-reads-harness.mjs";

readsWithoutState(acpNoLoadSubject, closeOpenSessions);
