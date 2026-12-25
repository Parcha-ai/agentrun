// claude-agent: a server's reads of its runs are the same without the state it keeps to go on from (state-reads-harness.mjs).
import { claudeAgentSubject, closeOpenSessions } from "./conformance-claude-agent.mjs";
import { readsWithoutState } from "./state-reads-harness.mjs";

readsWithoutState(claudeAgentSubject, closeOpenSessions);
