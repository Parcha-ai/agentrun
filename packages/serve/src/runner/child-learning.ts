// The `learning` a learning child's grade reads (its agree_on: runner/adapter-run-spec.ts graderRouteOf,
// run-child-host.ts): the loop numbers the run that started it asked to learn with, else its revision's definition's
// (learning-setting.ts runLearningOf). A check's replay run carries its run's learning start in its own launch
// (runner/promotion.ts); an audit's shadow runs with learning off, so its launch's `audit.settings` carries its served
// run's (runner/audit.ts startAudit). Read from the child's own launch alone: a run's process may read no other run's.
import { runLearningOf } from "../learning-setting.js";
import type { RunLaunch } from "../run-launch.js";

/** The `learning` run `launch`'s grade compares on: its own launch's settings, else (a shadow) its served run's as its
 *  audit carries them, else `body`'s (its revision's definition). */
export function childLearningOf(launch: RunLaunch, body: unknown): unknown {
  const settings = launch.learning?.settings ?? launch.audit?.settings;
  return runLearningOf(settings ? { learning: { settings } } : undefined, body);
}
