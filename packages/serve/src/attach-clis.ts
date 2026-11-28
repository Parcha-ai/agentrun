// EXPERIMENTAL (agent-attach.ts): the CLIs a held run's live session attaches, and the server's switch for the experiment.
import type { AttachCli } from "./store/store.js";

export type { AttachCli };

/** The server's switch for the experiment, read by the server (the launch's hold_tui and the attach route) and the runner. */
export const CODEX_TUI_FLAG = "AGENTRUN_EXPERIMENTAL_CODEX_TUI";

/** The CLIs a run may attach (hold_tui). */
export const ATTACH_CLIS: readonly AttachCli[] = ["codex"];
