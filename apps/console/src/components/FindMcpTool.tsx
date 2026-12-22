import { Plus } from "lucide-react";
import { useState } from "react";
import { ListFilter } from "@/components/ListFilter";
import { mcpCards } from "@/components/McpToolPicker";
import { Button, Chip } from "@/components/ui";
import { Dialog } from "@/components/ui/dialog";
import { grantProblem, type McpServer, mcpGrant } from "@/lib/mcp";
import { SERVER_DENY } from "@/lib/toolSettings";

/** A workflow step's way to a saved MCP server's tool: a button that opens a searchable list of every server's, where a
 *  press picks one and closes it. One the step names already, or no agent here may use, can't be pressed and says why. */
export function FindMcpTool({ servers, named, onPick, onRetry }: { servers: McpServer[] | null | "failed"; named: readonly string[]; onPick: (tool: string) => void; onRetry: () => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const cards = mcpCards(servers, [], query).servers;
  const total = Array.isArray(servers) ? servers.reduce((n, s) => n + s.tools.length, 0) : 0;
  const kept = cards.reduce((n, card) => n + card.kept.length, 0);
  const close = () => { setOpen(false); setQuery(""); };
  return (
    <>
      <Button type="button" size="xs" onClick={() => setOpen(true)}><Plus aria-hidden />Find an app's tool</Button>
      <Dialog open={open} onClose={close} size="lg" title="Find an app's tool" description="Every tool of the MCP servers saved in Settings.">
        {servers === "failed"
          ? <p role="alert" className="text-warning-text">The MCP servers could not be read. <Button size="xs" onClick={onRetry}>Retry</Button></p>
          : !servers ? <p role="status" className="text-muted-foreground">Reading the MCP servers…</p>
          : !servers.length ? <p className="text-muted-foreground">No MCP server is saved: add one in <a href="#/settings/mcp" className="underline underline-offset-2">Settings → MCP servers</a>.</p>
          : <div className="space-y-4">
            <ListFilter value={query} onChange={setQuery} label="Search tools" placeholder="Search by app, name or what it does" shown={kept} total={total} />
            {kept === 0 && <p className="text-muted-foreground">No tool matches.</p>}
            {cards.filter((card) => card.kept.length).map(({ s, kept: tools }) => (
              <section key={s.name} aria-label={s.name}>
                <h3 className="caps mb-2 text-label font-semibold text-muted-foreground">{s.name}</h3>
                <ul className="divide-y border">
                  {tools.map((tool) => {
                    const name = mcpGrant(s.name, tool.name);
                    const why = named.includes(name) ? "This step uses it already." : tool.permission === "deny" ? SERVER_DENY : grantProblem(tool, "");
                    return (
                      <li key={tool.name}>
                        <button type="button" data-tool={name} disabled={!!why} onClick={() => { onPick(name); close(); }} className="block w-full px-3 py-2.5 text-left hover:bg-muted/40 disabled:cursor-not-allowed disabled:opacity-60">
                          <span className="flex flex-wrap items-center gap-2 text-body">{tool.title ?? tool.name}{tool.effect && tool.effect !== "read" && <Chip tone="warning">Can make changes</Chip>}</span>
                          {tool.description && <span className="mt-0.5 line-clamp-2 block text-small text-muted-foreground">{tool.description}</span>}
                          {why && <span className="mt-0.5 block text-small text-warning-text">{why}</span>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>}
      </Dialog>
    </>
  );
}
