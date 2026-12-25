// pi: a server's reads of its runs are the same without the state it keeps to go on from (state-reads-harness.mjs).
import { piAdapterSubject, closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { readsWithoutState } from "./state-reads-harness.mjs";

readsWithoutState(piAdapterSubject, closeOpenSessions, { keeps: false });
