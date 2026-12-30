import { Ban, CircleAlert, CircleArrowUp, CirclePause, Eye, Loader, MessageCircleQuestion, Moon } from "lucide-react";
import { Chip } from "@/components/ui/chip";
import { listedWords, NO_MESSAGES, type RunCause, runState } from "@/lib/runState";
import type { Run } from "@/lib/v2";

const ICON: Record<RunCause, typeof Moon> = { queued: Loader, starting: Loader, working: Loader, between: Moon, ended: Moon, stopped: Moon, goes_on: Moon, failed: CircleAlert, broke_off: CircleAlert, login: CircleAlert, not_woken: CircleAlert, team_waits: CircleAlert, escalated: CircleArrowUp, review: Eye, cancelled: Ban, asks: MessageCircleQuestion, paused: CirclePause };

/** How a run stands as a chip: the word for it (lib/runState's CAUSE_WORDS), with an icon for what it came to and, on
 *  hover, why it stands so. */
export function StatusBadge({ run }: { run: Pick<Run, "status" | "state" | "kind"> & Partial<Pick<Run, "error" | "review" | "computer" | "pending" | "wake" | "wake_missed" | "archived_at" | "team">> }) {
  const view = runState(run.status, run.state, run.kind, NO_MESSAGES, true, run.error, run.review, run.computer, run.pending, run);
  const Icon = ICON[view.cause];
  return (
    <Chip tone={view.tone} title={listedWords({ pending: undefined, ...run }) ?? undefined}>
      {/* A live run's icon turns while it works; one that rests between turns has nothing running, so its icon stands still. */}
      <Icon className={view.live && view.cause !== "between" ? "size-3 animate-spin [animation-duration:2s]" : "size-3"} aria-hidden />
      {view.label}
    </Chip>
  );
}
