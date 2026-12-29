// codex: a server's reads of its runs are the same without the state it keeps to go on from (state-reads-harness.mjs).
import { codexSubject, closeOpenSessions } from "./conformance-codex.mjs";
import { readsWithoutState } from "./state-reads-harness.mjs";

readsWithoutState(codexSubject, closeOpenSessions);
