import { Ban, Check, CircleAlert, CircleArrowUp, CircleDashed, CirclePause, Eye, Loader, MessageCircleQuestion, Moon, Pause } from "lucide-react";
import { Chip } from "@/components/ui/chip";
import { NO_MESSAGES, runState } from "@/lib/runState";
import type { Run } from "@/lib/v2";
import { type Wake, wakeOf } from "@/lib/wake";

const ICON = { Queued: Loader, Starting: Loader, Working: Loader, "Between turns": CircleDashed, Completed: Check, Sleeping: Moon, Failed: CircleAlert, Escalated: CircleArrowUp, "Needs review": Eye, Cancelled: Ban, "Input required": MessageCircleQuestion, Stopped: Pause, Paused: CirclePause };

/** The run's status as a chip: the label the console gives serve's status and state (and its error's code, for a run
 *  that ended escalated, its review, for one that waits for a person, and its computer, for one whose desktop or phone
 *  is starting), and Sleeping for a completed run that will wake. */
export function StatusBadge({ run }: { run: Pick<Run, "status" | "state" | "kind"> & Partial<Pick<Run, "error" | "review" | "computer">> & { wake?: Wake | null } }) {
  const view = runState(run.status, run.state, run.kind, NO_MESSAGES, true, run.error, run.review, run.computer, !!wakeOf(run));
  const Icon = ICON[view.label as keyof typeof ICON];
  return (
    <Chip tone={view.tone}>
      {/* A live run's icon turns while it works; one between turns has nothing running, so its icon stands still. */}
      <Icon className={view.live && view.label !== "Between turns" ? "size-3 animate-spin [animation-duration:2s]" : "size-3"} aria-hidden />
      {view.label}
    </Chip>
  );
}
