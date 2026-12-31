// The extra read between selection and claim, or before the live-runner check.
// Assert it separately so the old transaction digests still check every other call.
import { readableJson } from "../dist/store/sqlite/run-launch.js";

export function diskRead(dialect, ...ids) {
  const field = (value, ...path) => dialect.jsonText(readableJson(dialect, value), path);
  return [`SELECT r.id, r.disk, r.state, ${field("l.body", "archil_disk", "disk_id")} AS named,
      ${field("p.value", "diskId")} AS pinned, ${field("a.value", "diskId")} AS own,
      CASE WHEN ${field("l.body", "pane")} IS NOT NULL THEN ${field("w.value", "diskId")} END AS pane,
      k.value AS record, ${field("k.value", "disk")} AS kept,
      EXISTS (SELECT 1 FROM computer_intervals i WHERE i.run_id = r.id AND i.ended_at IS NULL) AS up
     FROM runs r LEFT JOIN run_launch l ON l.run_id = r.id
     LEFT JOIN settings p ON p.key = 'archil.run.' || r.id
     LEFT JOIN settings a ON a.key = 'archil.agent.' || r.agent_id
     LEFT JOIN settings w ON w.key = 'archil.workspace-disk' || COALESCE('.' || r.workspace, '')
     LEFT JOIN settings k ON k.key = 'computer_kept:' || r.id
     WHERE r.id IN (${ids.map(() => "?").join(", ")})`, ...ids];
}
