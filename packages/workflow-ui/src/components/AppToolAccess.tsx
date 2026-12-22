import { useId } from "react";
import { format, useLabels, type WorkflowLabels } from "../labels";
import { mcpCallTool } from "../lib/mcpTool";
import { Chip } from "../ui/chip";
import { Switch } from "../ui/switch";

/** An app's tool a workflow's steps use, as the host knows it. `name`: as the steps name it (`mcp:<server>/<tool>`).
 *  `title` and `app`: what a person reads in its place. `writes`: a call may change something in the app. `allowed`: it
 *  runs without asking. `refused`: why it can't be allowed here. */
export type AppTool = { name: string; title?: string; app?: string; writes?: boolean; allowed: boolean; refused?: string };

/** The app tools a workflow's steps use, each with a switch that lets it run without asking: no step can wait for an
 *  approval, so one not allowed keeps a run from starting. Draws nothing for a workflow that uses none. */
export function AppToolAccess({ tools, onAllow, disabled, labels }: { tools: readonly AppTool[]; onAllow: (name: string, allowed: boolean) => void; disabled?: boolean; labels?: WorkflowLabels }) {
  const words = useLabels(labels);
  const heading = useId();
  if (!tools.length) return null;
  return (
    <section aria-labelledby={heading} className="border bg-card">
      <div className="space-y-1 border-b px-4 py-3">
        <h2 id={heading} className="caps text-small font-semibold">{words.appTools}</h2>
        <p className="text-small text-muted-foreground">{words.appToolsHelp}</p>
      </div>
      <ul className="divide-y">
        {tools.map((tool) => {
          const named = mcpCallTool(tool.name);
          const title = tool.title ?? named?.tool ?? tool.name;
          return (
            <li key={tool.name} data-app-tool={tool.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2 text-body"><span className="break-words">{title}</span>{tool.writes && <Chip tone="warning">{words.toolWrites}</Chip>}</p>
                <p className="text-small text-muted-foreground">{tool.app ?? named?.server}</p>
                {tool.refused && <p className="text-small text-warning-text">{tool.refused}</p>}
              </div>
              <span className="text-small text-muted-foreground">{tool.allowed ? words.toolAllowed : words.toolNotAllowed}</span>
              <Switch checked={tool.allowed} disabled={disabled || (!!tool.refused && !tool.allowed)} label={format(words.allowTool, { tool: title })} onChange={(on) => onAllow(tool.name, on)} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
