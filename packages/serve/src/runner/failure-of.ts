// The class of a failure the runner or a run's loop caught (failure-cause.ts FailureCause), read off the error's type, or
// a harness's setup error's code: never off its words.

import { SignInHandedTo, SignInMissing, StoreBusy, StoreClosed, StoreConstraint, StoreDeadline, StoreLaunchMissing, StoreWorkerLost } from "../store/store.js";
import { LaunchUnreadable, UnknownHarness } from "./dispatch.js";
import { ClaimRefused, PaneUnprepared, PaneUnstarted, PlatformEnded, RunProcessDied, RunProcessGone } from "./loop-contract.js";
import { ChannelClosed, ChannelRefused, FrameTooLarge, TurnTooLarge } from "./run-channel.js";
import { ReadsBusy } from "./big-reads.js";
import type { FailureCause } from "./failure-cause.js";
import { HarnessUnavailable } from "../provider.js";

/** The setup errors a harness package throws when it is not installed or not its pinned build: their `code`s end so
 *  (CLAUDE_AGENT_NOT_INSTALLED, CODEX_PIN_MISMATCH, HARNESS_NOT_INSTALLED, ...). */
const INSTALL_CODE = /^[A-Z_]+_(NOT_INSTALLED|PIN_MISMATCH)$/;

/** The class of the failure `error` is: by its type, or a harness's setup error by its code; `otherwise` (internal)
 *  for an error of no class of its own. */
export function failureOf(error: unknown, otherwise: FailureCause = "internal"): FailureCause {
  // A run's process that died past its resumes, or ended before its loop did (run-child-host.ts): child_exit once it
  // exited, protocol when it broke its channel.
  if (error instanceof RunProcessDied) return "child_exit";
  if (error instanceof RunProcessGone) return error.died ? "child_exit" : "protocol";
  // One made again across the channel keeps its own fields only (run-channel.ts): read, never trusted to be set.
  if (error instanceof ClaimRefused) return error.failure === "harness_signin" ? "harness_signin" : "refused";
  if (error instanceof SignInMissing || error instanceof SignInHandedTo) return "harness_signin";
  if (error instanceof UnknownHarness) return "refused";
  if (error instanceof PlatformEnded || error instanceof ReadsBusy) return "platform";
  if (error instanceof StoreBusy || error instanceof StoreClosed || error instanceof StoreConstraint || error instanceof StoreDeadline || error instanceof StoreWorkerLost) return "platform";
  if (error instanceof LaunchUnreadable || error instanceof StoreLaunchMissing) return "setup";
  if (error instanceof FrameTooLarge || error instanceof TurnTooLarge || error instanceof ChannelClosed || error instanceof ChannelRefused) return "protocol";
  // A harness this server cannot run here because installing it (or installing its pinned build) is the fix.
  if (error instanceof HarnessUnavailable && error.fix !== undefined) return "harness_install";
  // A pane's CLI not put in place before its session: what the step threw, when it is of a class of its own (an install
  // error's code), else the harness not available here.
  if (error instanceof PaneUnprepared) return failureOf(error.cause, "harness_install");
  // A pane's CLI whose start failed before its session (its jail's probe): what the start threw, when it is of a class of
  // its own, else what the run needs before its harness starts.
  if (error instanceof PaneUnstarted) return failureOf(error.cause, "setup");
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && INSTALL_CODE.test(code)) return "harness_install";
  return otherwise;
}
